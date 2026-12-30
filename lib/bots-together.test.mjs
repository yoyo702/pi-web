import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// Bots across agents and projects: real Pi sessions with a local fake model, the Claude and Codex chat
// runtimes with the fake programs of their own tests, and real services started from real worktrees.
const home = realpathSync(mkdtempSync(join(tmpdir(), "tianforge-bots-together-")));
const agent = join(home, "agent"), api = join(home, "api"), web = join(home, "web");
for (const folder of [agent, api, web, join(home, "claude"), join(home, "codex")]) mkdirSync(folder);
Object.assign(process.env, { PI_CODING_AGENT_DIR: agent, TIANFORGE_BOTS_DIR: join(home, "bots"), PI_WEB_ALLOWED_ROOTS_FILE: join(home, "roots.json"), CLAUDE_CONFIG_DIR: join(home, "claude"), CODEX_HOME: join(home, "codex") });
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const freePort = () => new Promise((resolve) => { const probe = createServer().listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => resolve(port)); }); });

/** What the fake model answers, by the first matching rule; each request is kept. `last` skips the hidden note. */
let rules = [];
const requests = [];
const model = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const request = JSON.parse(body);
  const texts = request.messages.map((message) => ({ role: message.role, text: typeof message.content === "string" ? message.content : (message.content ?? []).map((part) => part.text ?? "").join("") }));
  const tools = (request.tools ?? []).map((tool) => tool.function.name);
  const seen = { tools, bot: tools.includes("bot_work"), last: texts.findLast((item) => !item.text.startsWith("<bot-state>")) };
  requests.push(seen);
  const rule = rules.find((item) => item.when(seen))?.answer ?? "OK";
  const answer = await (typeof rule === "function" ? rule(seen) : rule);
  const calls = Array.isArray(answer) ? answer : null;
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const delta = calls ? { role: "assistant", tool_calls: calls.map(([name, input], index) => ({ index, id: `call-${requests.length}-${index}`, type: "function", function: { name, arguments: JSON.stringify(input) } })) } : { role: "assistant", content: answer };
  res.end(`data: ${JSON.stringify({ id: "x", model: "fake", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: calls ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
});
await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake" }));
writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: `http://127.0.0.1:${model.address().port}/v1`, api: "openai-completions", apiKey: "test", models: [{ id: "fake", name: "fake", contextWindow: 200000, maxTokens: 4096 }] } } }));

const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const rpc = await jiti.import("./rpc-manager.ts");
const store = await jiti.import("./bot-store.ts");
const { GET, PATCH } = await jiti.import("../app/api/bots/route.ts");
const require = createRequire(import.meta.url);
const notifications = require("../server/notifications.cjs");
const claude = require("../server/agents/claude-chat-runtime.cjs"), codex = require("../server/agents/codex-app-server.cjs"), catalog = require("../server/agents/codex-catalog.cjs");
test.after(async () => {
  globalThis.__tianforgeBots?.close();
  claude.shutdownRuntimes(); codex.shutdownRuntimes(); catalog.configure(null);
  for (const id of [...(globalThis.__piSessions?.keys() ?? [])]) await rpc.stopRpcSession(id);
  model.closeAllConnections(); model.close();
  rmSync(home, { recursive: true, force: true });
});

const patch = async (body) => {
  const response = await PATCH(new Request("http://localhost/api/bots", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
  return { status: response.status, body: await response.json() };
};
async function until(check, label) {
  for (let i = 0; i < 2000; i++) { const value = await check(); if (value) return value; await new Promise((resolve) => setTimeout(resolve, 10)); }
  assert.fail(`timed out: ${label}\n${JSON.stringify(requests.slice(-4).map((item) => item.last), null, 1)}`);
}
async function newBot(name, bot) {
  const { status, body } = await patch({ action: "create", bot: { name, ...bot } });
  assert.equal(status, 200, JSON.stringify(body));
  const { session } = await rpc.startRpcSession(`new-${name}`, "", store.botWorkspace(body.id));
  return { id: body.id, chat: session, works: () => store.readWorks(body.id), ask: (message) => session.send({ type: "prompt", message }) };
}
const view = async (id) => (await (await GET(new Request("http://localhost/api/bots"))).json()).bots.find((bot) => bot.id === id);
const grant = (projectRoot, access, more = {}) => ({ projectRoot, label: projectRoot.split("/").at(-1), access, worktree: true, ...more });
const user = (text) => (seen) => seen.bot && seen.last.role === "user" && seen.last.text.includes(text);
const tool = (text) => (seen) => seen.bot && seen.last.role === "tool" && seen.last.text.includes(text);
const worker = (text) => (seen) => !seen.bot && seen.last.role === "user" && seen.last.text.includes(text);

function configureCliFixtures() {
  const fixture = (name) => fileURLToPath(new URL(`../server/agents/fixtures/${name}`, import.meta.url));
  const state = join(home, "codex-state.json"), claudeLog = join(home, "claude.log"), codexLog = join(home, "codex.log");
  writeFileSync(state, JSON.stringify({ threads: [] }));
  claude.configure({ command: process.execPath, args: [fixture("fake-claude.cjs")], env: { ...process.env, FAKE_CLAUDE_LOG: claudeLog } });
  const fakeCodex = { command: process.execPath, args: [fixture("fake-codex-app-server.cjs")], env: { ...process.env, FAKE_CODEX_STATE: state, FAKE_CODEX_LOG: codexLog } };
  codex.configure(fakeCodex); catalog.configure(fakeCodex);
  return { claudeLog, codexLog };
}

test("Claude and Codex work through their chat runtimes, and the Bot sees every session of its projects", async () => {
  const { claudeLog, codexLog } = configureCliFixtures();
  // The project is known by a link, as /tmp is on a Mac; its sessions record the real folder.
  const link = join(home, "web-link");
  symlinkSync(web, link);
  const { id: botId, chat, works, ask } = await newBot("Engines", { grants: [grant(link, "write", { label: "web", worktree: false })], workers: [{ name: "Code", use: "Changes", engine: "claude", model: { provider: "", modelId: "opus" } }, { name: "Review", use: "Reviews", engine: "codex", model: { provider: "", modelId: "codex-large" } }, { name: "Docs", engine: "claude", model: { provider: "", modelId: "haiku" } }] });
  const start = (title, task, access, more = {}) => [["bot_start_work", { project: "web", title, task, access, ...more }]];
  rules = [
    { when: user("Use Claude"), answer: start("By Claude", "please write it", "write") },
    { when: user("Read only"), answer: start("Look", "try to write anyway", "read") },
    { when: user("Use Codex"), answer: start("By Codex", "please approve", "write", { worker: "Review" }) },
    { when: user("Write docs"), answer: start("By haiku", "please write it", "write", { worker: "Docs" }) },
    { when: user("Unknown kind"), answer: start("No", "x", "read", { worker: "Paint" }) },
    { when: user("Codex instead"), answer: start("Asked for Codex", "say hello", "read", { agent: "codex" }) },
    { when: user("Which sessions"), answer: [["bot_sessions", {}]] },
  ];
  const settled = (title) => until(() => works().find((work) => work.title === title && work.status === "done" && !work.reportPending), title);
  await ask("Use Claude");
  const byClaude = await settled("By Claude");
  assert.equal(byClaude.result, "Wrote it.");
  const { argv } = JSON.parse(readFileSync(claudeLog, "utf8").split("\n")[0]);
  assert.equal(argv[argv.indexOf("--model") + 1], "opus");
  assert.equal(argv[argv.indexOf("--permission-mode") + 1], "acceptEdits", "commands still ask unless the user chose otherwise");
  assert.equal(notifications.list().filter((entry) => entry.targetId === byClaude.sessionId && entry.event === "completed").length, 0);

  await ask("Read only");
  await settled("Look");
  assert.match(readFileSync(claudeLog, "utf8"), /这个活是只读的/, "a read-only session is refused what would change something");

  await ask("Use Codex");
  const waiting = await until(() => works().find((work) => work.title === "By Codex" && work.status === "waiting_user"), "Codex asks the user");
  assert.match(readFileSync(codexLog, "utf8"), /"approvalPolicy":"on-request"/);
  assert.match(readFileSync(codexLog, "utf8"), /"model":"codex-large"/);
  codex.respond(codex.start({ threadId: waiting.sessionId, cwd: web }), "900", { decision: "accept" });
  const byCodex = await settled("By Codex");

  assert.deepEqual([byClaude.worker, byCodex.worker], ["Code", "Review"]);

  // Each kind of work has its own agent and model; an agent the user names takes the model chosen for it elsewhere.
  await until(() => chat.wakeState() === "idle", "chat idle");
  await ask("Write docs");
  const docs = await settled("By haiku");
  assert.deepEqual([docs.engine, docs.worker, docs.model.modelId], ["claude", "Docs", "haiku"]);
  assert.ok(readFileSync(claudeLog, "utf8").split("\n").filter(Boolean).some((line) => { const args = JSON.parse(line).argv ?? []; return args[args.indexOf("--model") + 1] === "haiku"; }));
  await until(() => chat.wakeState() === "idle", "chat idle");
  await ask("Unknown kind");
  await until(() => requests.some(tool("可选：Code、Review、Docs")), "the choices are named");
  await until(() => chat.wakeState() === "idle", "chat idle");
  await ask("Codex instead");
  const named = await until(() => works().find((work) => work.title === "Asked for Codex"), "work for Codex");
  assert.deepEqual([named.engine, named.model.modelId], ["codex", "codex-large"]);
  await until(() => works().find((work) => work.id === named.id).status === "running" && works().find((work) => work.id === named.id).sessionId, "it runs");
  assert.equal((await patch({ action: "stop-work", id: botId, workId: named.id })).status, 200);
  await until(() => chat.wakeState() === "idle" && !works().some((work) => work.reportPending), "chat idle");
  await ask("Which sessions");
  const { sessions } = JSON.parse((await until(() => requests.find(tool('"sessions"')), "session list")).last.text);
  assert.ok(sessions.some((session) => session.engine === "claude" && session.id === byClaude.sessionId && session.startedBy.startsWith("bot") && session.title === "[Engines] By Claude"), JSON.stringify(sessions));
  assert.equal(new Set(sessions.map((session) => session.id)).size, sessions.length);
  assert.ok(sessions.some((session) => session.engine === "codex" && session.id === byCodex.sessionId && session.title === "[Engines] By Codex"), JSON.stringify(sessions));
});

test("changes are tested together before they are merged, and what fails goes back to its work", async () => {
  const port = await freePort(), url = `http://127.0.0.1:${port}/order`;
  const service = (fields) => `require("node:http").createServer((q, r) => { console.log("GET", q.url); r.end(JSON.stringify(${fields})); }).listen(${port}, "127.0.0.1");\n`;
  git(api, "init", "-q", "-b", "main"); git(api, "config", "user.email", "test@example.com"); git(api, "config", "user.name", "Test");
  writeFileSync(join(api, "server.cjs"), service("{ id: 1 }")); git(api, "add", "."); git(api, "commit", "-qm", "server");
  const { id, chat, works, ask } = await newBot("Integrator", { grants: [grant(api, "write", { checks: ["node --check server.cjs"] })] });
  const work = () => works().find((item) => item.title === "Refund"), results = [];
  rules = [
    // The work writes the wrong field name first, and the agreed one once it is told.
    { when: worker("The field must be refund"), answer: [["write", { path: "server.cjs", content: service("{ id: 1, refund: 5 }") }]] },
    { when: worker("Add refund to the order"), answer: [["write", { path: "server.cjs", content: service("{ id: 1, refunded: 5 }") }]] },
    // The Bot proposes the service, hands out, tests from the work's folder, sends back, tests again.
    { when: user("Ship refunds"), answer: [["bot_setup_project", { project: "api", services: [{ name: "server", command: "node server.cjs", url }] }]] },
    { when: tool('"saved"'), answer: [["bot_start_work", { project: "api", title: "Refund", task: "Add refund to the order", access: "write" }]] },
    { when: user("【Bot 回报】"), answer: () => [["bot_services", { action: "start", project: "api", name: "server", work: work().id }]] },
    { when: tool('"state":"ready"'), answer: [["bash", { command: `curl -s ${url}` }]] },
    { when: tool('{"id":1'), answer: async (seen) => { results.push(JSON.parse(seen.last.text.trim())); return [["bot_services", { action: "stop", id: (await view(id)).services[0].id }]]; } },
    { when: tool('"stopped"'), answer: () => results.at(-1).refund === 5 ? "Tested together, ready to merge." : [["bot_send_work", { id: work().id, message: `The field must be refund, got ${JSON.stringify(results.at(-1))}` }]] },
  ];
  await ask("Ship refunds");
  const [dialog] = await until(() => chat.getPendingUiRequests().length && chat.getPendingUiRequests(), "commands to confirm");
  assert.match(dialog.message, /node server\.cjs/);
  assert.equal(store.getBot(id).grants[0].services, undefined, "nothing is saved before the user agrees");
  await chat.send({ type: "extension_ui_response", id: dialog.id, confirmed: true });
  await until(() => results.length === 2 && chat.wakeState() === "idle" && !work().reportPending, "tested twice");
  assert.deepEqual(results, [{ id: 1, refunded: 5 }, { id: 1, refund: 5 }]);
  assert.equal(readFileSync(join(api, "server.cjs"), "utf8"), service("{ id: 1 }"), "nothing reached the user's folder yet");
  assert.deepEqual(work().checks.map((check) => check.ok), [true]);
  assert.equal((await view(id)).services.length, 0);
  const workIdForReview = work().id;
  assert.equal((await patch({action:"merge-work",id,workId:workIdForReview})).status,409);
  const reviewed = await (await GET(new Request("http://localhost/api/bots?id="+id+"&work="+workIdForReview+"&review=1"))).json();
  assert.equal((await patch({action:"merge-work",id,workId:workIdForReview,version:reviewed.version})).status,200);
  assert.equal(readFileSync(join(api, "server.cjs"), "utf8"), service("{ id: 1, refund: 5 }"));
});

for (const engine of ["pi", "claude", "codex"]) {
  test(`${engine}: an idle worker resumes in the original chat and can be stopped there`, async () => {
    const { openWorker, sessionState } = await jiti.import("./bot-engines.ts");
    if (engine !== "pi") configureCliFixtures();
    const cwd = join(home, engine + "-work");
    mkdirSync(cwd);
    const setup = { engine, cwd, title: "Two turns", access: "write", approvals: "ask" };
    const first = await openWorker(setup, null);
    const ends = [];
    const off = first.watch((event) => { if (event.type === "end") ends.push(event.status); });
    await first.send(engine === "codex" ? "approve" : "first");
    if (engine === "codex") {
      await until(() => sessionState(engine, first.id) === "waiting", "Codex approval");
      await first.answer("900", true);
    }
    await until(() => ends.length, "first turn");
    assert.deepEqual(ends, ["done"]);
    assert.equal(sessionState(engine, first.id), "idle");
    off();

    let release;
    const hold = new Promise((resolve) => { release = resolve; });
    rules = [{ when: worker("long second turn"), answer: hold }];
    const [resumed, other] = await Promise.all([openWorker(setup, first.id), openWorker(setup, first.id)]);
    assert.equal(resumed, other);
    assert.equal(resumed.id, first.id);
    const unwatch = resumed.watch((event) => { if (event.type === "end") ends.push(event.status); });
    try {
      await resumed.send("long second turn");
      await until(() => resumed.busy() && sessionState(engine, first.id) === "running", "live turn");
      if (engine === "pi") await until(() => requests.some(worker("long second turn")), "model received prompt");
      await resumed.stop();
      await until(() => ends.length === 2, "worker stopped");
      assert.deepEqual(ends, ["done", "stopped"]);
      assert.equal(sessionState(engine, first.id), "idle");
    } finally {
      release("late answer");
      rules = [];
      unwatch();
    }
  });
}
