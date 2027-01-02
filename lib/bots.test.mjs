import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// A Bot end to end through real SDK sessions and the API route; only the model is a local fake.
const home = realpathSync(mkdtempSync(join(tmpdir(), "tianforge-bots-real-")));
const agent = join(home, "agent"), api = join(home, "api"), web = join(home, "web"), other = join(home, "other");
for (const folder of [agent, api, web, other]) mkdirSync(folder);
Object.assign(process.env, { PI_CODING_AGENT_DIR: agent, TIANFORGE_BOTS_DIR: join(home, "bots"), PI_WEB_ALLOWED_ROOTS_FILE: join(home, "roots.json") });
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
git(api, "init", "-q", "-b", "main"); git(api, "config", "user.email", "test@example.com"); git(api, "config", "user.name", "Test");
writeFileSync(join(api, "port.txt"), "8080\n"); git(api, "add", "."); git(api, "commit", "-qm", "first");
writeFileSync(join(web, "page.txt"), "hello\n");

/** What the fake model answers, by the first matching rule; each request is kept. `last` skips the hidden note. */
let rules = [];
const requests = [];
const server = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const request = JSON.parse(body);
  const texts = request.messages.map((message) => ({ role: message.role, text: typeof message.content === "string" ? message.content : (message.content ?? []).map((part) => part.text ?? "").join("") }));
  const seen = { model: request.model, tools: (request.tools ?? []).map((tool) => tool.function.name), texts, last: texts.findLast((item) => !item.text.startsWith("<bot-state>")), all: texts.map((item) => item.text).join("\n") };
  requests.push(seen);
  const response = rules.find((rule) => rule.when(seen))?.answer ?? "OK";
  const answer = await (typeof response === "function" ? response(seen) : response);
  const calls = Array.isArray(answer) ? answer : null;
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const delta = calls ? { role: "assistant", tool_calls: calls.map(([name, input], index) => ({ index, id: `call-${requests.length}-${index}`, type: "function", function: { name, arguments: JSON.stringify(input) } })) } : { role: "assistant", content: answer };
  res.end(`data: ${JSON.stringify({ id: "x", model: "fake", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: calls ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake" }));
writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "test", models: ["fake", "deep"].map((id) => ({ id, name: id, contextWindow: 200000, maxTokens: 4096 })) } } }));

const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const rpc = await jiti.import("./rpc-manager.ts");
const store = await jiti.import("./bot-store.ts");
const { GET, PATCH } = await jiti.import("../app/api/bots/route.ts");
const notifications = createRequire(import.meta.url)("../server/notifications.cjs");
test.after(async () => {
  globalThis.__tianforgeBots?.close();
  for (const id of [...(globalThis.__piSessions?.keys() ?? [])]) await rpc.stopRpcSession(id);
  server.closeAllConnections(); server.close();
  rmSync(home, { recursive: true, force: true });
});

const patch = async (body, headers = {}) => {
  const response = await PATCH(new Request("http://localhost/api/bots", { method: "PATCH", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) }));
  return { status: response.status, body: await response.json() };
};
async function until(check, label) {
  for (let i = 0; i < 1500; i++) { const value = await check(); if (value) return value; await new Promise((resolve) => setTimeout(resolve, 10)); }
  assert.fail(`timed out: ${label}\n${JSON.stringify(requests.slice(-3).map((item) => item.last))}`);
}
const is = (text) => (seen) => seen.last.text.includes(text);
const afterTool = (tool, marker) => (seen) => seen.last.role === "tool" && seen.tools.includes(tool) && seen.all.includes(marker);
const grant = (projectRoot, access) => ({ projectRoot, label: projectRoot.split("/").at(-1), access, worktree: true });
async function newBot(name, grants) {
  const { status, body } = await patch({ action: "create", bot: { name, role: `ROLE OF ${name}`, grants } });
  assert.equal(status, 200, JSON.stringify(body));
  const { session } = await rpc.startRpcSession(`new-${name}`, "", store.botWorkspace(body.id));
  return { id: body.id, chat: session, works: () => store.readWorks(body.id) };
}

test("a failed task can leave Tasks without losing the report, pending changes or a later run", async () => {
  const { archivedFailure } = await jiti.import("./bot-types.ts");
  const { id, chat, works } = await newBot("Failure history", [grant(api, "read")]);
  const workId = "w-00000001", current = () => works().find(item => item.id === workId);
  store.addWork({ id: workId, botId: id, chatId: chat.sessionId, title: "Review", prompt: "Read the port",
    engine: "pi", projectRoot: api, projectLabel: "api", access: "read", cwd: null, sessionId: null,
    createdAt: 1, startedAt: 2, endedAt: 3, status: "failed", error: "401 Unauthorized" });
  const action = async (action, endedAt = 3) => (await patch({ id, workId, endedAt, action })).status;
  assert.equal(await action("archive-work", 2), 409);
  assert.equal(await action("archive-work"), 200);
  assert.equal(archivedFailure(current()), true);
  assert.equal(current().status, "failed");
  assert.equal(current().error, "401 Unauthorized");
  assert.equal(await action("restore-work"), 200);
  assert.equal(archivedFailure(current()), false);
  store.patchWork(id, workId, { worktree: { path: api, branch: "bot/demo", base: "main" } });
  assert.equal(await action("archive-work"), 409);
  store.patchWork(id, workId, { worktree: undefined, status: "interrupted" });
  assert.equal(await action("archive-work"), 200);
  store.patchWork(id, workId, { status: "running", endedAt: null });
  assert.equal(archivedFailure(current()), false);
  assert.equal(await action("archive-work"), 409);
  store.patchWork(id, workId, { status: "failed", endedAt: 4, once: true });
  assert.equal(archivedFailure(current()), false);
  assert.equal(await action("redo-work", 4), 400);
  assert.equal(archivedFailure(current()), false);
  store.patchWork(id, workId, { once: undefined });
  assert.equal(await action("redo-work", 4), 200);
  assert.equal(archivedFailure(current()), true);
  const retry = await until(() => works().find(w => w.retryOf === workId && w.status === "done"), "retry");
  assert.equal(retry.access, "read");
  assert.equal(retry.prompt, current().prompt);
  assert.equal(current().error, "401 Unauthorized");
});

test("a Bot hands work to two projects and is woken with both outcomes; the user merges the change", async () => {
  const port = await new Promise(resolve => {
    const probe = createServer().listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
  });
  const preview = { name: "Preview", url: "http://127.0.0.1:" + port,
    command: `node -e 'require("node:http").createServer((q,r)=>r.end(require("node:fs").readFileSync("port.txt"))).listen(${port},"127.0.0.1")'` };
  const { id, chat, works } = await newBot("Planner", [{ ...grant(api, "write"), services: [preview] }, grant(web, "read")]);
  let release; const gate = new Promise((resolve) => { release = resolve; });
  rules = [
    { when: is("【Bot 回报】"), answer: "Both are finished." },
    { when: is("Change the port"), answer: [["bash", { command: "echo 9090 > port.txt" }]] },
    { when: (seen) => seen.last.role === "tool" && seen.all.includes("Change the port to 9090 now"), answer: "Port changed, REPORT-API" },
    { when: is("Look at the page"), answer: gate.then(() => "Nothing to change, REPORT-WEB") },
    { when: (seen) => seen.last.role === "user" && seen.all.includes("Move the port"), answer: [
      ["bot_start_work", { project: "api", title: "Port", task: "Change the port to 9090 now", access: "write" }],
      ["bot_start_work", { project: web, title: "Page", task: "Look at the page", access: "read" }]] },
    { when: afterTool("bot_start_work", "Move the port"), answer: "Handed out." },
  ];
  await chat.send({ type: "prompt", message: "Move the port" });
  await until(() => works().length === 2 && works().some((work) => work.status === "done"), "first work done");
  release();
  await until(() => works().every((work) => work.status === "done" && !work.reportPending), "both reported");

  const first = requests.find((seen) => seen.last.role === "user" && seen.all.includes("Move the port"));
  assert.match(first.all, /ROLE OF Planner/); assert.match(first.all, /<bot-state>/); assert.match(first.all, /可读写，改动在独立工作树/);
  assert.match(first.texts[0].text, /常驻的 Bot/);
  const reader = requests.find(is("Look at the page")), writer = requests.find(is("Change the port"));
  assert.equal(reader.tools.includes("bash") || reader.tools.includes("write") || reader.tools.includes("bot_start_work"), false);
  assert.ok(reader.tools.includes("read")); assert.ok(writer.tools.includes("bash")); assert.equal(writer.tools.includes("bot_start_work"), false);
  assert.doesNotMatch(writer.all, /ROLE OF Planner/);
  const reports = requests.filter(is("【Bot 回报】")).map((seen) => seen.last.text).join("\n");
  assert.match(reports, /REPORT-API/); assert.match(reports, /REPORT-WEB/);

  // Work sessions stay quiet; the Bot's last word is the one notification.
  const heard = () => notifications.list().filter((entry) => entry.targetId === chat.sessionId).length;
  await until(() => heard() === 2, "one notification for the user's own turn, one for the end");
  const workers = new Set(works().map((work) => work.sessionId));
  assert.equal(notifications.list().filter((entry) => workers.has(entry.targetId)).length, 0);

  const change = works().find((work) => work.title === "Port");
  assert.deepEqual(change.change, { files: 1, added: 1, removed: 1 });
  assert.equal(readFileSync(join(api, "port.txt"), "utf8"), "8080\n");
  const started = await patch({ action: "start-service", id, projectRoot: api, name: preview.name, workId: change.id });
  const service = started.body.bots.find(b => b.id === id).services.find(s => s.workId === change.id);
  assert.equal(service.state, "ready");
  assert.equal(await (await fetch(service.url)).text(), "9090\n");
  assert.equal(readFileSync(join(api, "port.txt"), "utf8"), "8080\n");
  assert.equal((await patch({ action: "stop-service", id, serviceId: service.id })).status, 200);
  const workIdForReview = change.id;
  assert.equal((await patch({action:"merge-work",id,workId:workIdForReview})).status,409);
  const reviewed = await (await GET(new Request("http://localhost/api/bots?id="+id+"&work="+workIdForReview+"&diff=1"))).json();
  assert.match(reviewed.patch, /\+9090/);
  assert.match(reviewed.result, /REPORT-API/);
  assert.equal((await patch({action:"merge-work",id,workId:workIdForReview,version:reviewed.version})).status,200);
  assert.equal(readFileSync(join(api, "port.txt"), "utf8"), "9090\n");
  assert.equal(existsSync(change.worktree.path), false);
});

test("a project outside the grants asks the user, and the Bot cannot write outside its folder", async () => {
  const { id, chat, works } = await newBot("Asker", []);
  rules = [
    { when: is("【Bot 回报】"), answer: "Done." },
    { when: is("Read other"), answer: "Seen." },
    { when: (seen) => seen.last.role === "user" && seen.all.includes("Check other"), answer: [["write", { path: join(other, "x.txt"), content: "no" }], ["write", { path: "notes.md", content: "mine" }], ["bot_start_work", { project: other, title: "Other", task: "Read other", access: "read" }]] },
    { when: () => true, answer: "OK" },
  ];
  await chat.send({ type: "prompt", message: "Check other" });
  const [dialog] = await until(() => chat.getPendingUiRequests().length && chat.getPendingUiRequests(), "dialog");
  assert.match(dialog.title, new RegExp(`read project ${other}`));
  assert.ok(notifications.list().some((entry) => entry.event === "approval" && entry.targetId === chat.sessionId && entry.detail.includes(other)));
  await chat.send({ type: "extension_ui_response", id: dialog.id, value: "always" });
  await until(() => works()[0]?.status === "done" && !works()[0].reportPending, "work done");
  assert.deepEqual(store.getBot(id).grants, [grant(other, "read")]);
  assert.equal(existsSync(join(other, "x.txt")), false);
  assert.equal(readFileSync(join(store.botWorkspace(id), "notes.md"), "utf8"), "mine");
});

test("after the user's Stop the Bot is not woken until they write again", async () => {
  const { id, chat, works } = await newBot("Stopper", [grant(web, "read")]);
  let release; const gate = new Promise((resolve) => { release = resolve; });
  rules = [
    { when: is("【Bot 回报】"), answer: "Heard." },
    { when: is("Slow look"), answer: gate.then(() => "SLOW RESULT") },
    { when: (seen) => seen.last.role === "user" && seen.last.text.includes("Begin"), answer: [["bot_start_work", { project: "web", title: "Slow", task: "Slow look", access: "read" }]] },
    { when: () => true, answer: "OK" },
  ];
  const heard = () => requests.some((seen) => is("【Bot 回报】")(seen) && seen.last.text.includes("SLOW RESULT"));
  await chat.send({ type: "prompt", message: "Begin" });
  await until(() => works()[0]?.status === "running" && chat.wakeState() === "idle", "chat idle");
  await chat.send({ type: "abort" });
  release();
  await until(() => works()[0].status === "done", "work done");
  await new Promise((resolve) => setTimeout(resolve, 2000));
  assert.equal(heard(), false);
  const listed = (await (await GET(new Request("http://localhost/api/bots"))).json()).bots.find((bot) => bot.id === id);
  assert.deepEqual(listed.heldReports, { [chat.sessionId]: "stopped" });
  // Editing the Bot is no word to that chat.
  assert.equal((await patch({ action: "update", id, revision: listed.revision, bot: { description: "Edited" } })).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.equal(heard(), false);
  await chat.send({ type: "prompt", message: "Go on" });
  await until(heard, "report after the message");
  await until(() => !works()[0].reportPending, "acknowledged");
});

test("the API refuses other origins, stale edits and unknown Bots", async () => {
  assert.equal((await patch({ action: "create", bot: { name: "x" } }, { origin: "http://evil.example" })).status, 403);
  assert.equal((await patch({ action: "create", bot: { name: "x", grants: [grant("/does/not/exist", "read")] } })).status, 400);
  assert.equal((await patch({ action: "pause", id: "nobody" })).status, 404);
  const { body } = await patch({ action: "create", bot: { name: "Editor" } });
  assert.equal((await patch({ action: "update", id: body.id, revision: 7, bot: { name: "y" } })).status, 409);
  assert.equal((await patch({ action: "update", id: body.id, revision: 1, bot: { name: "y", role: "New role" } })).status, 200);
  assert.equal(store.readRole(body.id), "New role\n");
  assert.equal((await patch({ action: "delete", id: body.id })).status, 200);
});

test("a Bot's folder, its state and what is sent for it are told apart from projects and the user's messages", async () => {
  const { isBotWorkspace, botStatus, botMessage } = await jiti.import("./bot-types.ts");
  const { botReport } = await jiti.import("./bot-context.ts");
  const bot = store.createBot({ name: "发布 Lead" });
  assert.ok(isBotWorkspace(store.botWorkspace(bot.id)));
  for (const folder of ["/code/bots/shop/workspace", "/code/bots/shop-0a1b2c", "/code/shop-0a1b2c/workspace", "/code/bots/shop-0a1b2c/workspace/src"]) assert.ok(!isBotWorkspace(folder), folder);
  store.deleteBot(bot.id);

  const work = (status, more = {}) => ({ id: "w-0a1b2c3d", title: "Add refunds", projectLabel: "api", status, ...more });
  const at = (works, chats, more = {}) => { const { state, text } = botStatus({ paused: false, description: "", grants: [], works, ...more }, chats); return [state, text]; };
  const change = { worktree: { base: "main" }, change: { files: 1, added: 1, removed: 0 } };
  assert.deepEqual(at([]), ["idle", "No projects yet"]);
  assert.deepEqual(at([], undefined, { description: "Keeps both sides together" }), ["idle", "Keeps both sides together"]);
  assert.deepEqual(at([work("done")]), ["idle", "No projects yet"]);
  assert.deepEqual(at([work("done", change)]), ["completed", "1 to merge"]);
  assert.deepEqual(at([work("running"), work("waiting_user"), work("queued")]), ["approval", "1 needs you · 1 running · 1 queued"]);
  assert.deepEqual(at([], { working: 0, approval: 1, failed: 0 }), ["approval", "1 needs you"]);
  assert.deepEqual(at([work("running")], undefined, { paused: true }), ["working", "Paused · 1 running"]);

  const report = botReport([{ ...work("done"), engine: "pi", result: "## [x] not a heading" }, { ...work("failed"), engine: "pi", error: "no" }, { ...work("done"), engine: "pi", checks: [{ command: "npm test", ok: false, seconds: 1 }] }], []);
  assert.deepEqual(botMessage(report), { label: "Results", lines: ["Add refunds · api · 完成", "Add refunds · api · 失败", "Add refunds · api · 完成，但检查没过"] });
  assert.deepEqual(botMessage("【定时】Morning check\n\nLook"), { label: "Scheduled", lines: ["Morning check"] });
  assert.equal(botMessage("看下【定时】的设置"), null);
});

test("a Bot's new chats start with its main model, and its work agents with theirs", async () => {
  const { GET: models } = await jiti.import("../app/api/models/route.ts");
  const { POST: start } = await jiti.import("../app/api/agent/new/route.ts");
  const { id, chat, works } = await newBot("Models", [grant(web, "read")]);
  (await jiti.import("./file-access.ts")).allowFileRoot(web);
  const folder = store.botWorkspace(id), defaultOf = async (cwd) => (await (await models(new Request(`http://localhost/api/models?cwd=${encodeURIComponent(cwd)}`))).json()).defaultModel;
  assert.deepEqual(await defaultOf(folder), { provider: "fake", modelId: "fake" });
  assert.equal((await patch({ action: "update", id, revision: store.getBot(id).revision, bot: { agent: { engine: "pi", model: { provider: "fake", modelId: "deep" } }, workers: [{ name: "Code", engine: "pi" }, { name: "Review", use: "Reviews", engine: "pi", model: { provider: "fake", modelId: "deep" } }] } })).status, 200);
  assert.deepEqual(await defaultOf(folder), { provider: "fake", modelId: "deep" }, "also when the list is cached");
  assert.deepEqual(await defaultOf(web), { provider: "fake", modelId: "fake" });
  const modelOf = async (body) => {
    const response = await start(new Request("http://localhost/api/agent/new", { method: "POST", body: JSON.stringify({ type: "ensure_session", ...body }) })), { sessionId, error } = await response.json();
    assert.equal(response.status, 200, error);
    return rpc.getRpcSession(sessionId).inner.model.id;
  };
  assert.equal(await modelOf({ cwd: folder }), "deep");
  assert.equal(await modelOf({ cwd: folder, provider: "fake", modelId: "fake" }), "fake", "a model picked in the chat wins");
  assert.equal(await modelOf({ cwd: web }), "fake");

  const start_ = (more) => [["bot_start_work", { project: "web", title: "Look", task: "look around", access: "read", ...more }]];
  rules = [{ when: is("MODEL WORK"), answer: start_({}) }, { when: is("MODEL REVIEW"), answer: start_({ worker: "Review" }) }];
  await chat.send({ type: "prompt", message: "MODEL WORK" });
  const work = await until(() => works()[0]?.sessionId && works()[0], "work starts");
  assert.equal(work.model.modelId, "fake", "without a model of its own, Pi work uses that of the chat");
  await until(() => chat.wakeState() === "idle", "chat idle");
  await chat.send({ type: "prompt", message: "MODEL REVIEW" });
  const review = await until(() => works()[1]?.sessionId && works()[1], "review starts");
  assert.deepEqual([review.worker, review.model.modelId], ["Review", "deep"]);
  assert.equal(review.modelSource, "worker");
  assert.equal(work.modelSource, "chat");
  await until(() => works()[1]?.status === "done", "review completes");
  assert.equal(JSON.parse(readFileSync(join(agent, "settings.json"), "utf8")).defaultModel, "fake", "worker does not change the machine default");
  assert.ok(requests.some((item) => item.all.includes("- Review（Pi · fake/deep）：Reviews")), "the Bot is told its kinds of work");
});

test("Bots keep the order the user gave them, and their chats can be put away and found again", async () => {
  const { GET: chatsOf } = await jiti.import("../app/api/bots/chats/route.ts");
  // Listing chats asks Codex for its own; there is none here, and the installed one stays out of this.
  createRequire(import.meta.url)("../server/agents/codex-catalog.cjs").configure({ command: join(home, "no-codex"), args: [] });
  const { PATCH: change } = await jiti.import("../app/api/sessions/[id]/route.ts");
  const make = async (name) => (await patch({ action: "create", bot: { name } })).body.id;
  const ids = [await make("Order A"), await make("Order B"), await make("Order C")];
  const order = () => store.listBots().map((bot) => bot.id).filter((id) => ids.includes(id)).map((id) => "ABC"[ids.indexOf(id)]).join("");
  assert.equal(order(), "ABC", "by name at first");
  await patch({ action: "move", id: ids[2], targetId: ids[0], position: "before" });
  assert.equal(order(), "CAB");
  await patch({ action: "move", id: ids[0], targetId: ids[1], position: "after" });
  assert.equal(order(), "CBA");
  assert.equal((await patch({ action: "move", id: ids[0], targetId: "nobody", position: "after" })).status, 404);
  assert.equal((await patch({ action: "move", id: ids[0], targetId: ids[1] })).status, 400);
  const later = await make("Order 0");
  assert.equal(store.listBots().at(-1).id, later, "a new one comes last");

  const { id, chat } = await newBot("Archive", [grant(web, "read")]);
  rules = [];
  await chat.send({ type: "prompt", message: "HELLO THERE" });
  await until(() => chat.wakeState() === "idle", "chat idle");
  const list = async (archived = "") => (await (await chatsOf(new Request(`http://localhost/api/bots/chats?id=${id}${archived}`))).json()).chats.map((item) => item.id);
  const put = (archived) => change(new Request(`http://localhost/api/sessions/${chat.sessionId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ archived }) }), { params: Promise.resolve({ id: chat.sessionId }) });
  assert.deepEqual([await list(), await list("&archived=1")], [[chat.sessionId], []]);
  assert.equal((await put(true)).status, 200);
  assert.deepEqual([await list(), await list("&archived=1")], [[], [chat.sessionId]]);
  assert.equal((await put(false)).status, 200);
  assert.deepEqual([await list(), await list("&archived=1")], [[chat.sessionId], []]);
});

test("a time without an offset is meant in the schedule's zone", async () => {
  const { wallTime } = createRequire(import.meta.url)("../server/task-schedule-time.cjs");
  assert.equal(wallTime("2027-01-02T09:00:00", "America/New_York"), "2027-01-02T14:00:00.000Z");
  assert.equal(wallTime("2027-07-02 09:00", "Asia/Shanghai"), "2027-07-02T01:00:00.000Z");
  assert.throws(() => wallTime("tomorrow", "UTC"), /valid time/);
  const { botTools } = await jiti.import("./bot-tools.ts");
  const { body: { id } } = await patch({ action: "create", bot: { name: "Clock" } }), year = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  let shown;
  const tools = botTools({ botId: id, engine: "pi", cwd: "", chatId: () => "c", confirm: async (_question, detail) => { shown = detail; return true; }, choose: async () => undefined });
  await tools.find((tool) => tool.name === "bot_schedule").run({ action: "save", title: "Later", message: "x", kind: "once", at: `${year}T09:00:00`, timeZone: "America/New_York" });
  assert.equal(store.getBot(id).schedules[0].timing.at, wallTime(`${year}T09:00`, "America/New_York")); assert.match(shown, new RegExp(`^${year} 09:00 \\(America/New_York\\)`));
});

test("private Tasks preview is read only, continuation reuses its id, redo is linked and takeover closes Bot writes", async () => {
  const {botWork}=await jiti.import("./bots.ts");
  const {GET:list}=await jiti.import("../app/api/sessions/route.ts");
  const {POST:send}=await jiti.import("../app/api/agent/[id]/route.ts");
  const {GET:read}=await jiti.import("../app/api/sessions/[id]/route.ts");
  const {id,chat,works}=await newBot("Task actions",[grant(web,"read")]);
  rules=[];
  const original=botWork().start({botId:id,chatId:chat.sessionId,project:web,access:"read",title:"Read",prompt:"Look here"});
  const first=()=>works().find(w=>w.id===original.id);
  await until(()=>first().status==="done","original completion");
  const sessionId=first().sessionId;
  const action=(action,more={})=>patch({id,action,workId:original.id,endedAt:first().endedAt,...more});
  const visible=async()=> (await (await list(new Request("http://localhost/api/sessions"))).json()).sessions.some(s=>s.id===sessionId);
  const params={params:Promise.resolve({id:sessionId})};
  assert.equal((await action("visibility",{hide:true})).status,200);
  assert.equal(await visible(),false);
  assert.equal((await read(new Request("http://localhost/api/sessions/"+sessionId),params)).status,404);
  assert.equal((await send(new Request("http://localhost/api/agent/"+sessionId,{method:"POST",body:JSON.stringify({type:"prompt",message:"Should not run"})}),params)).status,404);
  const response=await GET(new Request("http://localhost/api/bots?id="+id+"&work="+original.id+"&read=1"));
  assert.equal((await response.json()).messages.at(-1).text,"OK");
  assert.equal((await action("visibility",{hide:false})).status,200);
  assert.equal(await visible(),true);
  const before=first().endedAt;
  assert.equal((await action("continue-work",{text:"Run a second turn"})).status,200);
  await until(()=>first().status==="done" && first().endedAt!==before,"continued in place");
  assert.equal(first().sessionId,sessionId);
  const after=first().endedAt;
  assert.equal((await action("redo-work")).status,200);
  const redo=await until(()=>works().find(w=>w.retryOf===original.id && w.status==="done"),"new work");
  assert.notEqual(redo.sessionId,sessionId);
  assert.equal(first().endedAt,after);
  assert.equal((await action("takeover")).status,200);
  assert.notEqual((await action("continue-work",{text:"no"})).status,200);
  assert.equal(first().reportPending,undefined);
});

test("acknowledging one failure persists separately from archive and cannot swallow another run", async () => {
  const bot = store.createBot({ name: "Unread" });
  const work = { botId: bot.id, chatId: "origin", id: "w-12345678", title: "Review", prompt: "Check", status: "failed", engine: "pi", endedAt: 1 };
  store.addWork(work);
  const read = endedAt => patch({ action: "read-failure", id: bot.id, workId: work.id, endedAt });
  assert.equal((await read(1)).status, 200);
  const [saved] = store.readWorks(bot.id);
  assert.equal(saved.seenFailureAt, 1);
  assert.equal(saved.archivedRun, undefined);
  store.patchWork(bot.id, work.id, { endedAt: 2 });
  assert.equal((await read(1)).status, 409);
  assert.equal(store.readWorks(bot.id)[0].seenFailureAt, 1);
  assert.equal((await read(2)).status, 200);
  store.deleteBot(bot.id);
});

test("a recovered remote interruption stays on hold at the report cap until the user continues",async()=>{
  const {heldReports,noteBotUserAction}=await jiti.import("./bots.ts");
  const {id,chat}=await newBot("Capped",[]);
  const session=chat.sessionId,bot=store.requireBot(id);
  store.updateBot(id,bot.revision,{pinned:true,group:"  Team  A  "});
  assert.equal(store.requireBot(id).group,"Team A");
  assert.equal(store.requireBot(id).pinned,true);
  assert.throws(()=>store.updateBot(id,bot.revision,{pinned:false}),e=>e.status===409);
  const entry={id:"w-72685647",botId:id,chatId:session,engine:"pi",status:"interrupted",reportPending:true,
    machine:{id:"test",name:"Testing"},title:"Offline",prompt:"Hello",createdAt:11,endedAt:20};
  store.addWork(entry);
  store.setRounds(id,session,bot.limits.maxRounds);
  assert.equal(heldReports(id)[session],"limit");
  assert.equal(store.readWorks(id)[0].reportPending,true);
  noteBotUserAction(session,store.botWorkspace(id),"prompt");
  assert.equal(store.roundsOf(id,session),0);
  assert.equal(heldReports(id)[session],undefined);
  store.patchWork(id,entry.id,{reportPending:undefined});
});

test("a Bot is pinned or archived like a chat, and talking to it brings it back out of the archive", async () => {
  const { noteBotUserAction } = await jiti.import("./bots.ts");
  const { id, chat } = await newBot("Archivable", []);
  store.updateBot(id, null, { pinned: true });
  store.updateBot(id, null, { archived: true });
  assert.deepEqual([store.requireBot(id).pinned, store.requireBot(id).archived], [false, true], "archiving unpins it");
  noteBotUserAction(chat.sessionId, store.botWorkspace(id), "abort");
  assert.equal(store.requireBot(id).archived, true, "a Stop is no talk");
  noteBotUserAction(chat.sessionId, store.botWorkspace(id), "prompt");
  assert.equal(store.requireBot(id).archived, false);
  store.updateBot(id, null, { archived: true });
  store.updateBot(id, null, { pinned: true });
  assert.deepEqual([store.requireBot(id).pinned, store.requireBot(id).archived], [true, false], "pinning takes it out");
  assert.throws(() => store.updateBot(id, null, { pinned: true, archived: true }), (error) => error.status === 400);
});

test("an overdue but active worker wakes its own main chat for inspection and a later retrospective", async () => {
  const {botWork}=await jiti.import("./bots.ts");
  const {memoryProposals}=await jiti.import("./bot-memory.ts");
  const {id,chat,works}=await newBot("Monitor",[grant(web,"read")]);
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  const marker = "Delayed sample";
  rules=[
    {when:is("请核查未交付的任务"),answer:()=>[["bot_work",{id:works()[0].id}]]},
    {when:is("复盘："),answer:()=>[
      ["bot_work",{id:works()[0].id,observedAt:works()[0].endedAt,note:"The targeted check passed. Run this check first."}],
      ["bot_memory",{action:"save",title:"Build guidance",body:"Run targeted checks first."}]]},
    {when:seen=>afterTool("bot_work",marker)(seen)&&seen.last.text.includes('"inspection"')&&!works()[0].assessment,
      answer:()=>[["bot_work",{id:works()[0].id,observedAt:works()[0].inspection.at,note:"Targeted check still needed."}],
        ["bot_send_work",{id:works()[0].id,message:"Run the targeted check."}]]},
    {when:afterTool("bot_work",marker),answer:"Verified progress."},
    {when:is("Run the targeted check."),answer:"The targeted check passed."},
    {when:is("Read delayed sample"),answer:gate.then(()=>"Verified and finished.")},
  ];
  try {
    const manager=botWork();
    const task=manager.start({botId:id,chatId:chat.sessionId,project:web,title:marker,prompt:"Read delayed sample",access:"read",expectedMinutes:3});
    await until(()=>works()[0]?.sessionId && requests.some(is("Read delayed sample")),"worker prompt");
    store.patchWork(id,task.id,{watchFrom:Date.now()-4*60_000});
    manager.tick();
    await until(()=>works()[0]?.inspection && !works()[0].reportPending,"owner inspected");
    assert.equal(works()[0].status,"running");
    assert.equal(store.roundsOf(id,chat.sessionId),1);
    assert.equal(works()[0].assessment?.text,"Targeted check still needed.");
    assert.equal(works()[0].inbox,undefined);
    assert.equal(works()[0].inspection.correctionRequested,true);
    assert.ok(requests.some(r=>r.last.role==="tool" && r.all.includes(marker) && r.last.text.includes(task.id)));
    release();
    await until(()=>works()[0].status==="done" && !works()[0].reportPending,"owner reviewed");
    assert.equal(works()[0].retrospective?.text,"The targeted check passed. Run this check first.");
    assert.equal(works()[0].result,"The targeted check passed.");
    assert.equal(memoryProposals(id).length,0);
    assert.equal(store.listMemories(id)[0].title,"Build guidance");
  } finally { release(); }
});

test("Pi tasks pin the configured default and never send a prompt to a fallback model", async () => {
  const { botWork } = await jiti.import("./bots.ts");
  const { id, chat, works } = await newBot("Pinned", [grant(web, "read"), grant(api, "write")]);
  const manager = botWork(), settings = join(agent, "settings.json");
  const original = readFileSync(settings);
  const launch = async (prompt, model) => {
    const w = manager.start({botId:id,chatId:chat.sessionId,project:web,title:prompt,prompt,model,access:"read"});
    return until(() => works().find(item => item.id === w.id && item.endedAt), prompt);
  };
  rules = [];
  try {
    writeFileSync(settings, JSON.stringify({defaultProvider:"fake",defaultModel:"deep"}));
    const task = await launch("CHECK PINNED DEFAULT");
    assert.equal(task.status, "done");
    assert.equal(task.model?.modelId,"deep");
    assert.equal(task.modelSource,"machine");
    assert.ok(requests.some(r => r.model === "deep" && r.last.text.includes("CHECK PINNED DEFAULT")));
    writeFileSync(settings, JSON.stringify({defaultProvider:"fake",defaultModel:"missing"}));
    const missing = await launch("NEVER SEND LOST DEFAULT");
    assert.equal(missing.status, "failed");
    assert.equal(missing.issue?.code, "modelUnavailable");
    assert.equal(missing.preflight, "failed");
    assert.equal(task.preflight, "passed");
    const branches = git(api, "branch", "--list");
    const worktrees = git(api, "worktree", "list");
    const pending = manager.start({ botId: id, chatId: chat.sessionId, project: api, access: "write", title: "Invalid model", prompt: "NEVER SEND WRITER",
      model: { provider: "missing", modelId: "deep" } });
    const blocked = await until(() => works().find(w => w.id === pending.id && w.endedAt), "writer denied before checkout");
    assert.equal(blocked.preflight, "failed");
    assert.equal(blocked.sessionId, null);
    assert.equal(blocked.worktree, undefined);
    assert.equal(git(api, "branch", "--list"), branches);
    assert.equal(git(api, "worktree", "list"), worktrees);
    assert.match(missing.error,/fake\/missing/);
    const absent = await launch("NEVER SEND LOST PROVIDER", {provider:"elsewhere",modelId:"deep"});
    assert.equal(absent.issue?.code, "modelUnavailable");
    assert.ok(!requests.some(r => !r.tools.includes("bot_work") && r.last.text.includes("NEVER SEND")));
    const fixed = await launch("CHECK FIXED WORKER",{provider:"fake",modelId:"deep"});
    assert.equal(fixed.status,"done");
    assert.equal(JSON.parse(readFileSync(settings,"utf8")).defaultModel,"missing");
  } finally { writeFileSync(settings, original); }
});

test("a pending delivery releases the main Pi turn for another worker's timeout and reports a later decision", async () => {
  const {botWork}=await jiti.import("./bots.ts");
  const {id,chat,works}=await newBot("Delivery queue",[grant(api,"write"),grant(web,"read")]);
  const manager=botWork(), chatId=chat.sessionId;
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  const marker="Probe delivery queue";
  rules=[
    {when:is("Prepare delivery sample"),answer:[["write",{path:"queue.txt",content:"sample"}]]},
    {when:is("Read until timeout"),answer:gate.then(()=>"Stopped")},
    {when:is("【Bot 回报】"),answer:"Report handled."},
  ];
  const writer=manager.start({botId:id,chatId,project:api,title:"Queue sample",prompt:"Prepare delivery sample",access:"write"});
  const work=()=>works().find(w=>w.id===writer.id);
  await until(()=>work()?.status==="done" && !work().reportPending,"writer finished");
  rules.unshift({when:is(marker),answer:[["bot_deliver_work",{id:writer.id,action:"merge",summary:"Adds a sample"}]]});
  await chat.send({type:"prompt",message:marker});
  const card=await until(()=>work().pendingDelivery,"saved card");
  await until(()=>requests.some(r=>r.last.role==="tool" && r.last.text.includes(card.id) && r.last.text.includes("pending_approval")),"tool returned");
  assert.equal(existsSync(join(api,"queue.txt")),false);
  try {
    const reader=manager.start({botId:id,chatId,project:web,title:"Timed reader",prompt:"Read until timeout",access:"read"});
    const read=()=>works().find(w=>w.id===reader.id);
    await until(()=>read()?.runAt && requests.some(is("Read until timeout")),"reader started");
    store.patchWork(id,reader.id,{runAt:Date.now()-24*60*60_000});
    manager.tick();
    await until(()=>read().status==="failed" && !read().reportPending,"timeout reported");
    assert.ok(requests.some(r=>r.last.role==="user" && r.last.text.includes(reader.id) && r.last.text.includes("上限")));
    assert.equal(work().pendingDelivery.id,card.id);
    const answer={action:"answer-question",id,questionId:card.id,option:"merge",version:card.delivery.version};
    assert.equal((await patch(answer)).status,200);
    await until(()=>work().delivery && !work().reportPending,"decision reported");
    assert.equal(readFileSync(join(api,"queue.txt"),"utf8"),"sample");
    assert.equal(requests.filter(r=>r.last.role==="user" && r.last.text.includes(writer.id) && r.last.text.includes("已合并到 main")).length,1);
    assert.equal((await patch(answer)).status,409);
  } finally {release();}
});
