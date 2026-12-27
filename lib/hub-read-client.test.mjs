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
