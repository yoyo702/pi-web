import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { fileURLToPath } from "node:url";
const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const { readMachine, projectTasks } = await jiti.import("./hub-read-client.ts");

function serve(t, messages) {
  t.mock.method(globalThis, "fetch", async url => {
    if (url.endsWith("/sessions")) return new Response(null, { status: 503 });
    return Response.json({ messages });
  });
}

test("Pi activity survives a missing catalog without replaying a previous result or reply hint", async t => {
  serve(t, [
    { type: "running", runningSessionIds: ["job", "unknown"] },
    { type: "notifications", notifications: [
      { kind: "pi", targetId: "job", cwd: "/demo/wt", projectRoot: "/demo", title: "Build", event: "completed",
        replyPending: true, detail: "Previous question", createdAt: Date.now() - 60000 },
    ] },
  ]);
  const inbox = await readMachine({ type: "tasks" }, t.signal, "node");
  assert.equal(inbox.truncated, true);
  assert.deepEqual(inbox.rows.map(row => [row.id, row.state, row.snippet, row.updatedAt]), [["job", "working", undefined, 0]]);
  const preview = await projectTasks("node", "/demo", t.signal);
  assert.equal(preview.rows[0].state, "working");
  assert.equal(preview.rows[0].cwd, "/demo/wt");
  assert.equal(preview.truncated, true);
  assert.deepEqual((await projectTasks("node", "/other", t.signal)).rows, []);
});

test("waiting tasks take priority before the per-machine Inbox limit", async t => {
  serve(t, [
    { type: "codex_runtimes", runtimes: Array.from({ length: 100 }, (_, i) => ({ threadId: "t" + i, state: "running", cwd: "/demo" })) },
    { type: "claude_runtimes", runtimes: [{ sessionId: "waiting", cwd: "/demo", state: "approval", title: "Please approve" }] },
  ]);
  const inbox = await readMachine({ type: "tasks" }, t.signal, "node");
  assert.equal(inbox.rows.length, 100);
  assert.equal(inbox.truncated, true);
  assert.equal(inbox.rows[0].id, "waiting");
});

test("timeline scopes repeated outcomes and excludes expired or waiting notifications", async t => {
  const note = { kind: "codex", event: "completed", title: "Run", targetId: "chat", cwd: "/demo", createdAt: Date.now(), elapsedMs: 500, editFiles: ["test.ts"] };
  serve(t, [{ type: "notifications", notifications: [
    { ...note, id: "one" }, { ...note, id: "two", event: "failed" }, { ...note, id: "expired", createdAt: 1 },
    { ...note, id: "waiting", event: "approval" }, { ...note, id: "other", cwd: "/other" },
  ] }]);
  const result = await projectTasks("node", "/demo", t.signal);
  assert.deepEqual(result.history.map(row => row.eventId), ["one", "two"]);
  assert.equal(result.history[0].elapsedMs, 500);
  assert.deepEqual(result.history[0].editFiles, ["test.ts"]);
});

test("deleted and archived chats stay out of task lists, pending replies, previews and history", async t => {
  const notes = ["deleted", "archived", "kept", "hidden-project"].map(id => ({
    id, kind: "pi", targetId: id, title: id, cwd: "/demo", event: "completed", createdAt: Date.now(),
    replyPending: id === "archived", projectRoot: id === "hidden-project" ? "/hidden" : "/demo",
  }));
  let restored = false;
  t.mock.method(globalThis, "fetch", async url => {
    if (url.endsWith("/archive/projects")) return Response.json({ projects: [{ path: "/hidden" }] });
    if (url.endsWith("/sessions")) return Response.json({ sessions: notes.slice(1).map(n => ({
      id: n.id, name: n.title, cwd: n.cwd, archived: n.id === "archived" && !restored,
    })) });
    return Response.json({ messages: [{ type: "notifications", notifications: notes }] });
  });
  for (const result of [await readMachine({ type: "tasks" }, t.signal, "node"), await projectTasks("node", "/demo", t.signal)]) {
    assert.deepEqual(result.rows.map(n => n.id), ["kept"]);
    assert.deepEqual(result.history.map(n => n.id), ["kept"]);
  }
  restored = true;
  const result = await readMachine({ type: "tasks" }, t.signal, "node");
  assert.equal(result.rows[0].id, "archived");
  assert.equal(result.rows[0].state, "approval");
});

test("task catalogs are scoped by engine and cwd, with pagination and unavailable catalogs", async t => {
  const notes = ["codex", "claude"].flatMap(kind => ["same", "missing"].map(targetId => ({
    id: kind + targetId, targetId, kind, cwd: "/demo", title: targetId, createdAt: Date.now(), event: "failed",
  })));
  t.mock.method(globalThis, "fetch", async url => {
    if (url.includes("/codex/")) return Response.json(url.includes("cursor=")
      ? { sessions: [{ id: "same" }] } : { sessions: [], nextCursor: "more" });
    if (url.includes("/claude/")) return Response.json({ sessions: [] });
    if (url.endsWith("/archive/projects")) return new Response(null, { status: 503 });
    return Response.json({ messages: [{ type: "notifications", notifications: notes }] });
  });
  const result = await readMachine({ type: "tasks" }, t.signal, "node");
  assert.deepEqual(result.rows.map(n => [n.kind, n.id]), [["codex", "same"]]);
  assert.deepEqual(result.history.map(n => n.eventId), ["codexsame"]);
});

test("the inbox counts background work after the main turn ends",async t=>{
  serve(t,[
    {type:"claude_runtimes",runtimes:[{sessionId:"one",state:"running",cwd:"/demo",backgroundCount:2,mainEnded:true}]},
    {type:"codex_runtimes",runtimes:[{threadId:"two",state:"idle",cwd:"/demo",agents:[{status:"running"},{status:"completed"}]}]},
  ]);
  const {rows}=await readMachine({type:"tasks"},t.signal,"node");
  assert.match(rows.find(r=>r.id==="one").snippet,/Main turn finished · 2 running/);
  assert.match(rows.find(r=>r.id==="two").snippet,/Main turn finished · 1 running/);
});

test("Codex collection checks the workflow status and keeps truncation metadata", async t => {
  t.mock.method(globalThis, "fetch", async url => {
    assert.match(url, /workflowResult=1/);
    return Response.json({ workflowResult: { status: "completed", text: "tail", truncated: true } });
  });
  const request = { type: "preview", kind: "codex", id: "one", cwd: "/demo", workflowResult: "completed" };
  const result = await readMachine(request, t.signal, "node");
  assert.equal(result.truncated, true);
  assert.equal(result.messages[0].text, "tail");
  await assert.rejects(readMachine({ ...request, workflowResult: "failed" }, t.signal, "node"), /unavailable/);
});

test("Hub coalesces Bot deliveries into the source conversation without inheriting native controls", async t => {
  const { botHubRows } = await jiti.import("./bot-activity.ts");
  const row = { chatId: "source", engine: "codex", id: "q", question: "Approve edits", detail: "sensitive", createdAt: 100 };
  const botTasks = botHubRows([{ name: "Lead", workspace: "/demo", questions: [row, { ...row, id: "q2", question: "Review work" }], works: [] }]);
  assert.equal(botTasks.length, 1);
  assert.ok(!JSON.stringify(botTasks).includes("sensitive"));
  serve(t, [{ type: "bots", revision: "1", botTasks: [{ ...botTasks[0], stopToken: "never" }] }]);
  const result = await readMachine({ type: "tasks" }, t.signal, "node");
  assert.deepEqual(result.rows.map(r => [r.kind, r.id, r.state, r.title, r.snippet, r.stopToken]),
    [["codex", "source", "approval", "Lead · Approve edits", "Review work", undefined]]);
});

test("a Pi chat the user renamed shows its name now, not the one its notice kept", async t => {
  t.mock.method(globalThis, "fetch", async url => {
    if (url.endsWith("/sessions")) return Response.json({ sessions: [{ id: "renamed", path: "/p", cwd: "/demo", name: "Online issue", firstMessage: "Why did this player", created: "", modified: "", messageCount: 2 }] });
    if (url.includes("/archive/projects")) return Response.json({ projects: [] });
    return Response.json({ messages: [{ type: "notifications", notifications: [
      { id: "n1", kind: "pi", targetId: "renamed", title: "Why did this player", cwd: "/demo", event: "completed", createdAt: Date.now() },
      { id: "n2", kind: "codex", targetId: "thread", title: "Codex title", cwd: "/demo", event: "completed", createdAt: Date.now() },
    ] }] });
  });
  const result = await projectTasks("node", "/demo", t.signal);
  assert.deepEqual(result.history.map(row => row.title), ["Online issue", "Codex title"]);
});
