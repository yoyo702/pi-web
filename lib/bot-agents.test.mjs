import assert from "node:assert/strict";
import test from "node:test";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// Claude and Codex as a Bot's own agent, with the fake programs of their own tests: what they are started with,
// the MCP server they run for the Bot's tools, questions to the user, reports, and jobs from other chats.
// Work itself runs on Pi with a local fake model.
const home = realpathSync(mkdtempSync(join(tmpdir(), "tianforge-bot-agents-")));
const agent = join(home, "agent"), web = join(home, "web"), other = join(home, "other");
for (const folder of [agent, web, other, join(home, "claude"), join(home, "codex")]) mkdirSync(folder);
Object.assign(process.env, { PI_CODING_AGENT_DIR: agent, TIANFORGE_BOTS_DIR: join(home, "bots"), PI_WEB_ALLOWED_ROOTS_FILE: join(home, "roots.json"), CLAUDE_CONFIG_DIR: join(home, "claude"), CODEX_HOME: join(home, "codex") });
const model = createServer((req, res) => {
  req.resume().on("end", () => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ id: "x", model: "fake", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "Looked around." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
});
await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake" }));
writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: `http://127.0.0.1:${model.address().port}/v1`, api: "openai-completions", apiKey: "test", models: [{ id: "fake", name: "fake", contextWindow: 200000, maxTokens: 4096 }] } } }));

const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const rpc = await jiti.import("./rpc-manager.ts");
const store = await jiti.import("./bot-store.ts");
const { GET, PATCH } = await jiti.import("../app/api/bots/route.ts");
const { GET: listChats } = await jiti.import("../app/api/bots/chats/route.ts");
const require = createRequire(import.meta.url);
const notifications = require("../server/notifications.cjs"), toolsApi = require("../server/bot-tools-api.cjs");
const claude = require("../server/agents/claude-chat-runtime.cjs"), codex = require("../server/agents/codex-app-server.cjs"), catalog = require("../server/agents/codex-catalog.cjs");
// Stands in for the custom server, which passes this path on before the sign-in.
const server = createServer((req, res) => void toolsApi.handle(req, res, { isLocalAddress: () => true }));
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
process.env.PI_WEB_INTERNAL_PORT = String(server.address().port);
const programs = [];
test.after(async () => {
  globalThis.__tianforgeBots?.close();
  for (const program of programs) program.kill();
  claude.shutdownRuntimes(); codex.shutdownRuntimes(); catalog.configure(null);
  for (const id of [...(globalThis.__piSessions?.keys() ?? [])]) await rpc.stopRpcSession(id);
  for (const item of [model, server]) { item.closeAllConnections(); item.close(); }
  rmSync(home, { recursive: true, force: true });
});

const fixture = (name) => fileURLToPath(new URL(`../server/agents/fixtures/${name}`, import.meta.url));
const codexState = join(home, "codex-state.json"), codexLog = join(home, "codex.log");
writeFileSync(codexState, JSON.stringify({ threads: [] }));
const fakeCodex = { command: process.execPath, args: [fixture("fake-codex-app-server.cjs")], env: { ...process.env, FAKE_CODEX_STATE: codexState, FAKE_CODEX_LOG: codexLog } };
// The list of sessions asks a Codex of its own.
codex.configure(fakeCodex); catalog.configure(fakeCodex);
const patch = async (body) => {
  const response = await PATCH(new Request("http://localhost/api/bots", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
  return { status: response.status, body: await response.json() };
};
const view = async (id) => (await (await GET(new Request("http://localhost/api/bots"))).json()).bots.find((bot) => bot.id === id);
async function until(check, label) {
  for (let i = 0; i < 2000; i++) { const value = await check(); if (value) return value; await new Promise((resolve) => setTimeout(resolve, 10)); }
  assert.fail(`timed out: ${label}`);
}
const lines = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const grant = (projectRoot) => ({ projectRoot, label: projectRoot.split("/").at(-1), access: "read", worktree: true });

/** Runs the MCP server as an agent would. */
function connect({ command, args, env }) {
  const program = spawn(command, args, { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "inherit"] });
  programs.push(program);
  const answers = new Map();
  createInterface({ input: program.stdout }).on("line", (line) => { const message = JSON.parse(line); answers.set(message.id, message); });
  let last = 0;
  const write = (message) => program.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  return { write, request(method, params) { const id = ++last; write({ id, method, params }); return { id, answer: until(() => answers.get(id), method) }; } };
}

test("a Bot on Claude gets its rules and tools, asks the user, is woken with the outcome, and hands a job's result back", async () => {
  const log = join(home, "claude.log");
  claude.configure({ command: process.execPath, args: [fixture("fake-claude.cjs")], env: { ...process.env, FAKE_CLAUDE_LOG: log } });
  const { body } = await patch({ action: "create", bot: { name: "On Claude", handle: "lead", role: "ROLE OF CLAUDE", grants: [grant(web)], agent: { engine: "claude", model: { provider: "", modelId: "opus" }, effort: "high" }, workers: [{ name: "Look", engine: "pi" }] } });
  const { id } = body, works = () => store.readWorks(id), said = () => lines(log).filter((entry) => entry.stdin?.type === "user").map((entry) => entry.stdin.message.content);
  assert.equal((await patch({ action: "create", bot: { name: "Second", handle: "lead" } })).status, 409, "a handle is unique");
  assert.deepEqual([(await patch({ action: "create", bot: { name: "管家" } })).status, (await patch({ action: "create", bot: { name: "秘书" } })).status], [200, 200]);
  assert.deepEqual(store.listBots().map((bot) => bot.handle).sort(), ["bot", "bot-2", "lead"]);

  // A job from another chat gets a chat of its own on the Bot's agent.
  assert.equal((await patch({ action: "handoff", id, text: "check the page", from: { engine: "pi", sessionId: "", cwd: web, title: "My chat" } })).status, 200);
  const { chatId, engine } = (await view(id)).handoffs[0];
  assert.equal(engine, "claude");
  const { argv } = await until(() => { try { return lines(log).find((entry) => entry.argv); } catch { return null; } }, "Claude starts"), value = (name) => argv[argv.indexOf(name) + 1];
  assert.deepEqual([value("--model"), value("--effort"), value("--allowedTools"), value("--add-dir")], ["opus", "high", "mcp__tianforge_bot", web]);
  const [promptFile, mcpFile] = [value("--append-system-prompt-file"), value("--mcp-config")];
  assert.match(readFileSync(promptFile, "utf8"), /ROLE OF CLAUDE[\s\S]*<bot-state>/);
  assert.equal(statSync(mcpFile).mode & 0o777, 0o600); assert.doesNotMatch(argv.join(" "), /TOKEN/, "the token is not on the command line");
  await until(() => said().length, "the job reaches Claude");
  assert.match(said()[0], /^【交办】check the page[\s\S]*「My chat」/);
  await until(async () => (await view(id)).handoffs[0].status === "done", "the job is handed back");
  assert.match((await view(id)).handoffs[0].result, /Echo: 【交办】check the page/);

  const mcp = connect(JSON.parse(readFileSync(mcpFile, "utf8")).mcpServers.tianforge_bot);
  assert.equal((await mcp.request("initialize", { protocolVersion: "2025-06-18" }).answer).result.serverInfo.name, "TianForge Bot");
  assert.ok((await mcp.request("tools/list").answer).result.tools.some((tool) => tool.name === "bot_start_work" && tool.inputSchema.required.includes("task")));
  store.updateBot(id, null, { disabledTools: ["bot_skill"] });
  assert.ok(!(await mcp.request("tools/list").answer).result.tools.some(t => t.name === "bot_skill"));
  assert.ok((await mcp.request("tools/call", {name:"bot_skill",arguments:{}}).answer).error);
  store.updateBot(id, null, { disabledTools: [] });
  const start = (project) => mcp.request("tools/call", { name: "bot_start_work", arguments: { project, title: "Look", task: "look", access: "read" } });

  // A folder that is not granted asks the user, in the page and on their devices.
  const refused = start(other);
  const [question] = await until(async () => { const { questions } = await view(id); return questions.length && questions; }, "a question");
  assert.deepEqual([question.chatId, question.engine, question.options], [chatId, "claude", ["once", "always", "deny"]]);
  assert.ok(notifications.list().some((entry) => entry.targetId === chatId && entry.event === "approval" && entry.kind === "claude"));
  assert.equal((await patch({ action: "answer-question", id, questionId: question.id, option: "maybe" })).status, 404);
  assert.equal((await patch({ action: "answer-question", id, questionId: question.id, option: "deny" })).status, 200);
  const { result } = await refused.answer;
  assert.equal(result.isError, true); assert.match(result.content[0].text, /没有同意/);
  // A call that is given up withdraws its question.
  const cancelled = start(other);
  await until(async () => (await view(id)).questions.length, "a second question");
  mcp.write({ method: "notifications/cancelled", params: { requestId: cancelled.id } });
  await until(async () => !(await view(id)).questions.length, "it is withdrawn");

  // Arguments that are not what the tool asks for reach nothing.
  const wrong = await mcp.request("tools/call", { name: "bot_start_work", arguments: { project: "web", title: "Look", task: "look", access: "Write" } }).answer;
  assert.equal(wrong.result.isError, true); assert.match(wrong.result.content[0].text, /access/); assert.equal(works().length, 0);
  assert.match((await mcp.request("tools/call", { name: "bot_state", arguments: {} }).answer).result.content[0].text, /ROLE OF CLAUDE/);

  store.saveMemory(id, { title: "Release label", body: "Maple-42" });
  store.saveMemory(id, { title: "Documentation", body: "Markdown" });
  const recall = await mcp.request("tools/call", { name: "bot_state", arguments: { query: "Which release label?" } }).answer;
  assert.match(recall.result.content[0].text, /Maple-42[\s\S]*Markdown/);

  // Its work reports to the same Claude chat.
  assert.equal(JSON.parse((await start("web").answer).result.content[0].text).work.project, "web");
  await until(() => works()[0].status === "done" && !works()[0].reportPending, "the report arrives");
  assert.deepEqual([works()[0].chatId, works()[0].chatEngine], [chatId, "claude"]);
  assert.match(said().find((text) => text.startsWith("【Bot 回报】")), /Looked around\./);

  const local = JSON.parse((await start(null).answer).result.content[0].text).work;
  assert.equal(local.project, null);
  await until(() => works().some((item) => item.id === local.id && item.status === "done" && !item.reportPending), "workspace report arrives");
  assert.equal(works().find((work) => work.id === local.id).cwd, store.botWorkspace(id));

  const { chats } = await (await listChats(new Request(`http://localhost/api/bots/chats?id=${id}`))).json();
  assert.ok(chats.some((chat) => chat.engine === "claude" && chat.id === chatId), JSON.stringify(chats));
  // Once the process is gone, so are its files and its token.
  await claude.stopAndWait(chatId);
  await until(() => !existsSync(mcpFile) && !existsSync(promptFile), "its files are removed");
  assert.match((await mcp.request("tools/list").answer).error.message, /Unknown Bot chat/);

  // A program that does not start has heard nothing; a chat that was deleted is not started again.
  const { cliWakeSession } = await jiti.import("./bot-chats.ts"), folder = store.botWorkspace(id);
  await assert.rejects(cliWakeSession("claude", "22222222-2222-4222-8222-222222222222", folder, true), (error) => error.status === 404);
  claude.configure({ command: join(home, "no-claude"), args: [], env: process.env });
  const woken = await cliWakeSession("claude", chatId, folder, true), events = [];
  woken.onEvent((event) => events.push(event.type));
  const closed = new Promise((resolve) => woken.onDestroy(resolve));
  await woken.send({ type: "prompt", message: "【Bot 回报】x" }).catch(() => undefined);
  await closed;
  assert.deepEqual(events.filter((type) => type === "message_end"), []);
  // Woken again it keeps the model the chat ran on.
  const again = join(home, "claude-again.log");
  claude.configure({ command: process.execPath, args: [fixture("fake-claude.cjs")], env: { ...process.env, FAKE_CLAUDE_LOG: again } });
  claude.stop?.(chatId);
  await (await cliWakeSession("claude", chatId, folder, true)).send({ type: "prompt", message: "【Bot 回报】y" });
  const { argv: second } = await until(() => { try { return lines(again).find((entry) => entry.argv); } catch { return null; } }, "Claude starts again");
  assert.equal(second[second.indexOf("--model") + 1], "opus");
  await assert.rejects(globalThis.__tianforgeBotAgents.call("wrong", "tools/list", {}, new AbortController().signal), (error) => error.status === 404);
});

test("a Bot on Codex gets the same tools without approvals, and Claude or Codex elsewhere get none", async () => {
  const log = codexLog, claudeLog = join(home, "claude-plain.log");
  const { body: { id } } = await patch({ action: "create", bot: { name: "On Codex", role: "ROLE OF CODEX", grants: [grant(web)], agent: { engine: "codex", model: null, effort: "high" } } });
  assert.equal((await patch({ action: "handoff", id, text: "look at it", from: { engine: "claude", sessionId: "", cwd: web, title: "" } })).status, 200);
  const sent = lines(log), { params } = sent.find((entry) => entry.method === "thread/start"), tools = params.config.mcp_servers.tianforge_bot;
  assert.match(params.developerInstructions, /ROLE OF CODEX/);
  assert.deepEqual([tools.tools.bot_start_work.approval_mode, tools.tool_timeout_sec], ["approve", 86_400]);
  assert.equal(sent.find((entry) => entry.method === "turn/start").params.effort, "high");
  const client = connect(tools);
  assert.ok((await client.request("tools/list").answer).result.tools.length > 5);
  store.updateBot(id, null, { disabledTools: ["bot_mcp"] });
  assert.ok(!(await client.request("tools/list").answer).result.tools.some(t => t.name === "bot_mcp"));
  assert.ok((await client.request("tools/call", {name:"bot_mcp",arguments:{}}).answer).error);
  store.updateBot(id, null, { disabledTools: [] });

  // A session that was loaded with another sandbox is told the one its work needs.
  const { openWorker } = await jiti.import("./bot-engines.ts"), loaded = await codex.create({ cwd: web });
  const reader = await openWorker({ engine: "codex", access: "read", title: "Look", cwd: web, approvals: "auto" }, loaded.threadId);
  await reader.send("look");
  await reader.steer("Check the build output");
  const correction = lines(log).findLast(entry => entry.method === "turn/steer");
  assert.equal(correction.params.input[0].text, "Check the build output");
  assert.ok(correction.params.expectedTurnId);
  assert.deepEqual(lines(log).findLast((entry) => entry.method === "turn/start").params.sandboxPolicy, { type: "readOnly" });
  codex.stop(loaded.threadId);

  const cwd = store.botWorkspace(id);
  const worker = await openWorker({ engine: "codex", access: "write", title: "Draft", cwd, approvals: "auto" }, null);
  assert.equal(lines(log).findLast((entry) => entry.method === "thread/start").params.developerInstructions, undefined);
  store.noteWorkSessions(store.getBot(id), [{ sessionId: worker.id, workspace: true }]);
  for (const engine of ["codex", "claude"]) {
    assert.equal(globalThis.__tianforgeBotAgents.launch(engine, { cwd, sessionId: worker.id }), null);
  }
  const runtime = codex.get(worker.id), events = [];
  const unsubscribe = worker.watch(event=>events.push(event));
  const spawn = () => codex.handleProtocolMessage(runtime,{method:"thread/started",params:{
    thread:{id:"child",parentThreadId:worker.id,source:{subAgent:{thread_spawn:{}}}}
  }});
  spawn();
  assert.equal(worker.busy(),true);
  assert.equal(worker.background(),1);
  codex.handleProtocolMessage(runtime,{method:"turn/completed",params:{threadId:"child",turn:{status:"completed"}}});
  assert.equal(worker.busy(),false);
  assert.deepEqual(events,[{type:"childrenIdle"}]);
  codex.handleProtocolMessage(runtime,{method:"turn/started",params:{threadId:"child",turn:{id:"child-2"}}});
  assert.equal(worker.busy(),true);
  await worker.stop();
  assert.equal(worker.busy(),false);
  assert.equal(codex.get(worker.id),null);
  unsubscribe();
  assert.equal(runtime.onWorkerChildrenChanged,undefined);

  // What a job hands back is the reply as it was written, in full.
  const { readLastReply } = await jiti.import("./bot-sessions.ts"), long = `First line\n\n${"x".repeat(5000)}`, talk = "44444444-4444-4444-8444-444444444444";
  const saved = JSON.parse(readFileSync(codexState, "utf8")), turn = (status, ...texts) => ({ id: status, status, items: texts.map((text) => ({ type: "agentMessage", text })) });
  const say = (...turns) => writeFileSync(codexState, JSON.stringify({ threads: [...saved.threads, { id: talk, cwd: web, name: null, preview: "", updatedAt: 1, archived: false, path: "/fake/x.jsonl", turns }] }));
  say(turn("completed", "Let me look", long));
  assert.equal(await readLastReply("codex", talk, web, 16_000), long);
  say(turn("completed", long), turn("interrupted", "Let me look"));
  assert.equal(await readLastReply("codex", talk, web, 16_000), null);

  const plain = await codex.create({ cwd: web });
  assert.equal(lines(log).filter((entry) => entry.method === "thread/start").at(-1).params.config, undefined);
  codex.stop(plain.threadId);
  claude.configure({ command: process.execPath, args: [fixture("fake-claude.cjs")], env: { ...process.env, FAKE_CLAUDE_LOG: claudeLog } });
  await claude.send(claude.open("11111111-1111-4111-8111-111111111111", web), { text: "hi" });
  assert.ok(!(await until(() => { try { return lines(claudeLog)[0]; } catch { return null; } }, "Claude starts")).argv.includes("--mcp-config"));
});

test("a job whose chat was cut short by a restart ends as failed, unless its work still wakes it", async () => {
  const { recoverHandoffs, failHandoffs } = await jiti.import("./bot-chats.ts");
  const { id } = store.createBot({ name: "Restarted" });
  const job = (name, chatId) => ({ id: name, botId: id, from: { engine: "pi", sessionId: "", cwd: web, title: "" }, text: "x", chatId, engine: "pi", status: "running", createdAt: 1, endedAt: null });
  for (const item of [job("h-1", null), job("h-2", "cut"), job("h-3", "waits")]) store.saveHandoff(item);
  store.addWork({ id: "w-1", botId: id, chatId: "waits", status: "done", reportPending: true, engine: "pi" });
  recoverHandoffs();
  const states = () => Object.fromEntries(store.readHandoffs(id).map((item) => [item.id, item.status]));
  assert.deepEqual(states(), { "h-1": "failed", "h-2": "failed", "h-3": "running" });
  failHandoffs("waits", "Its chat was deleted");
  assert.equal(states()["h-3"], "failed");
  store.deleteBot(id);
});

test("a deleted Bot leaves no question behind, and notices follow what the user wants to hear", async () => {
  const { body: { id } } = await patch({ action: "create", bot: { name: "Gone" } }), agents = globalThis.__tianforgeBotAgents;
  const state = { sessionId: "33333333-3333-4333-8333-333333333333", cwd: store.botWorkspace(id) }, launched = agents.launch("claude", state);
  const token = launched.mcp.env.TIANFORGE_BOT_TOOLS_TOKEN;
  const asked = agents.call(token, "tools/call", { name: "bot_start_work", arguments: { project: other, title: "Look", task: "look", access: "read" } }, new AbortController().signal);
  await until(async () => (await view(id)).questions.length, "a question");
  assert.equal(agents.quietAsk(state, "Bash"), false);
  await patch({ action: "update", id, revision: store.getBot(id).revision, bot: { notify: { waiting: false, done: true } } });
  assert.equal(agents.quietAsk(state, "Bash"), true);
  store.addWork({ id: "w-2", botId: id, chatId: "c", sessionId: "work", status: "running", access: "read", engine: "claude" });
  assert.equal(agents.quietAsk({ sessionId: "work", cwd: web, quiet: true }, "Write"), true, "refused by the server itself");
  assert.equal(agents.quietAsk({ sessionId: "someone else's", cwd: web }, "Write"), false);
  store.patchWork(id, "w-2", { status: "done" });
  assert.equal((await patch({ action: "delete", id })).status, 200);
  assert.equal((await asked).isError, true);
  launched.done();
});

test("CLI sessions stage private skill packages, only the selected source survives and revocation clears the live roots", async () => {
  const { id } = store.createBot({name:"Native",skills:["release-check"]});
  const cwd = store.botWorkspace(id);
  const pkg = join(cwd,".pi","skills","release-check");
  mkdirSync(join(pkg,"references"),{recursive:true});
  writeFileSync(join(pkg,"SKILL.md"),"---\nname: release-check\ndescription: Review release\n---\nRead references/rules.md");
  writeFileSync(join(pkg,"references","rules.md"),"release marker");
  const start = lines(codexLog).length;
  const thread = await codex.create({cwd});
  const {liveSkillStatus} = await jiti.import("./bot-session-skills.ts");
  const {loadBotSkills} = await jiti.import("./bot-skill-catalog.ts");
  const status = async () => liveSkillStatus(id,(await loadBotSkills(id)).fingerprint);
  assert.deepEqual(await status(),[{engine:"codex",role:"chat",state:"loaded",count:1}]);
  const log = lines(codexLog).slice(start);
  assert.deepEqual(log.slice(0,4).map(e=>e.method),["initialize","skills/extraRoots/set","skills/list","thread/start"]);
  const [root] = log[1].params.extraRoots;
  assert.equal(readFileSync(join(root,"release-check","references","rules.md"),"utf8"),"release marker");
  const file = join(home,"claude-skills.log");
  claude.configure({command:process.execPath,args:[fixture("fake-claude.cjs")],env:{...process.env,FAKE_CLAUDE_LOG:file}});
  const state = claude.open("33333333-3333-4333-8333-333333333333",cwd);
  await claude.send(state,{text:"test"});
  await until(()=>existsSync(file) && !state.running,"Claude receives skill");
  const {argv} = lines(file).find(e=>e.argv);
  assert.ok(argv.includes("--plugin-dir"));
  const plugin = argv[argv.indexOf("--plugin-dir")+1];
  assert.equal(readFileSync(join(plugin,"skills","release-check","references","rules.md"),"utf8"),"release marker");
  store.updateBot(id,null,{skills:[]});
  assert.ok((await status()).every(item=>item.state==="reload"));
  await claude.send(state,{text:"after removal"});
  await until(()=>lines(file).filter(e=>e.argv).length===2 && !state.running,"Claude reload");
  assert.ok(!lines(file).filter(e=>e.argv)[1].argv.includes("--plugin-dir"));
  assert.ok(!existsSync(plugin));
  await codex.prompt(thread,"after removal");
  assert.deepEqual(lines(codexLog).filter(e=>e.method==="skills/extraRoots/set").at(-1).params.extraRoots,[]);
  assert.ok(!existsSync(root));
  assert.deepEqual((await status()).map(item=>item.state),["empty","empty"]);
  codex.stop(thread.threadId);
  store.updateBot(id,null,{skills:["release-check"]});
  const resumeAt = lines(codexLog).length;
  const resumed = codex.start({threadId:thread.threadId,cwd});
  await resumed.ready;
  assert.deepEqual(lines(codexLog).slice(resumeAt, resumeAt+4).map(e=>e.method),["initialize","skills/extraRoots/set","skills/list","thread/resume"]);
  assert.notEqual(resumed.skillStage.skills,root);
  codex.stop(thread.threadId);
  await claude.stopAndWait(state.sessionId);
});

test("all engines release the tool on a durable card, with no blocking question or implicit approval", async () => {
  const { botQuestions } = await jiti.import("./bot-agents.ts");
  const { botTools } = await jiti.import("./bot-tools.ts");
  const root = join(home,"deliver");
  mkdirSync(root);
  const git = (...args) => execFileSync("git",args,{cwd:root,encoding:"utf8"}).trim();
  git("init","-q","-b","main");
  git("-c","user.name=Test","-c","user.email=test@example.com","commit","-qm","initial","--allow-empty");
  const baseSha = git("rev-parse","HEAD");
  for (const engine of ["pi", "claude", "codex"]) {
    const {id} = store.createBot({name:"Delivery " + engine, grants:[{projectRoot:root,label:"project",access:"write",worktree:true}]});
    const caller = {botId:id,engine,chatId:()=>"source-"+engine,cwd:store.botWorkspace(id)};
    const path = join(home,"checkout-"+engine), branch="bot/"+engine;
    git("worktree","add","-q","-b",branch,path);
    writeFileSync(join(path,"change.txt"),"contents");
    store.addWork({botId:id,id:"work-"+engine,engine,chatId:caller.chatId(),title:"Change",prompt:"Edit",projectRoot:root,
      access:"write",createdAt:1,status:"done",endedAt:2,worktree:{path,repoRoot:root,branch,base:"main",baseSha}});
    const tool=botTools(caller).find(t=>t.name==="bot_deliver_work");
    const request={id:"work-"+engine,action:"merge",summary:"Adds refunds",verify:"Try a refund"};
    const result=await tool.run(request);
    assert.equal(result.status,"pending_approval");
    assert.equal((await tool.run(request)).requestId,result.requestId);
    assert.deepEqual(botQuestions(id),[]);
    const [question]=(await view(id)).questions;
    assert.equal(question.id,result.requestId);
    assert.equal(question.engine,engine);
    assert.equal(question.delivery.summary,request.summary);
    assert.equal(question.chatId,caller.chatId());
    const decide=(option,version)=>patch({action:"answer-question",id,questionId:question.id,option,version});
    for(const version of [undefined,"stale"]) assert.equal((await decide("merge",version)).status,409);
    assert.equal((await decide("discard",question.delivery.version)).status,409);
    assert.equal((await view(id)).questions.length,1);
    assert.equal((await decide("reject")).status,200);
    assert.equal((await decide("merge",question.delivery.version)).status,409);
    assert.equal(git("rev-parse","HEAD"),baseSha);
    assert.ok(existsSync(path));
    assert.deepEqual((await view(id)).questions,[]);
  }
});

test("Pi, Claude and Codex delivery tools return the local commit without asking on authorized work", async () => {
  const {botTools} = await jiti.import("./bot-tools.ts");
  const {controlStamp} = await jiti.import("./bot-types.ts");
  const {snapshot} = await jiti.import("./bot-git-snapshot.ts");
  const root = join(home, "auto-merge");
  mkdirSync(root);
  const git = (...args) => execFileSync("git",args,{cwd:root,encoding:"utf8"}).trim();
  git("init","-q","-b","main");
  git("config","user.name","Test");
  git("config","user.email","test@example.com");
  git("commit","-qm","initial","--allow-empty");
  for (const engine of ["pi","claude","codex"]) {
    const checks = ["test -f change.txt"];
    const {id} = store.createBot({name:"Automatic "+engine,grants:[{projectRoot:root,label:"app",access:"write",worktree:true,autoMerge:"checks",checks}]});
    const caller = {botId:id,engine,chatId:()=>"caller-"+engine,cwd:store.botWorkspace(id)};
    const workId = "auto-"+engine, path = join(home,workId), branch = "bot/"+workId;
    git("worktree","add","-q","-b",branch,path);
    writeFileSync(join(path,"change.txt"),engine);
    const work = {botId:id,id:workId,engine,chatEngine:engine,chatId:caller.chatId(),title:"Edit",prompt:"Edit",projectRoot:root,
      mergeAuthorization:{chatId:caller.chatId(),engine,revision:store.requireBot(id).grants[0].autoMergeRevision},
      cwd:path,sessionId:"writer-"+engine,access:"write",autoMerge:"checks",createdAt:1,status:"done",endedAt:2,
      worktree:{path,repoRoot:root,branch,base:"main",baseSha:git("rev-parse","HEAD")}};
    store.addWork({...work,checksAtState:(await snapshot(work)).state,checks:[{command:checks[0],ok:true,seconds:1}]});
    const stamp = controlStamp(work);
    assert.equal((await patch({action:"hold-merge",id,workId,stamp:"old"})).status,409);
    assert.equal((await patch({action:"hold-merge",id,workId,stamp})).status,200);
    assert.equal(store.readWorks(id)[0].mergeHeld,true);
    assert.equal((await patch({action:"resume-merge",id,workId,stamp})).status,200);
    const tool = botTools(caller).find(t=>t.name==="bot_deliver_work");
    const result = await tool.run({id:workId,action:"merge"});
    assert.equal(result.status,"merged");
    assert.equal(result.pushed,false);
    assert.equal(result.commit,git("rev-parse","HEAD"));
    assert.equal(git("show","HEAD:change.txt"),engine);
    assert.deepEqual((await view(id)).questions,[]);
  }
});
