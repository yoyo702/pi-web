import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// Bots with Pi in its own process, as the server runs it: the real SDK there, a model of this file, and the one
// Bot service here.
const home = realpathSync(mkdtempSync(join(tmpdir(), "tianforge-bots-process-"))), agentDir = join(home, "agent");
mkdirSync(agentDir);
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_WEB_ALLOWED_ROOTS_FILE = join(home, "allowed-roots.json");

/** What the model does next, by the conversation so far: a reply, tool calls, or null to never answer. */
let model = () => "ok";
const requests = [];
const textOf = (content) => typeof content === "string" ? content : (content ?? []).map((block) => block.text ?? "").join("");
const web = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const { messages, tools = [] } = JSON.parse(body);
  const chat = { messages: messages.map((message) => ({ role: message.role, text: textOf(message.content) })), tools: tools.map((tool) => tool.function.name) };
  requests.push(chat);
  const next = model(chat);
  if (next === null) return;
  const calls = Array.isArray(next) ? next.map(([name, input], index) => ({ index, id: `call-${requests.length}-${index}`, type: "function", function: { name, arguments: JSON.stringify(input) } })) : undefined;
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const send = (choice) => res.write(`data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, ...choice }] })}\n\n`);
  send({ delta: calls ? { role: "assistant", tool_calls: calls } : { role: "assistant", content: next }, finish_reason: null });
  send({ delta: {}, finish_reason: calls ? "tool_calls" : "stop" });
  res.end("data: [DONE]\n\n");
});
await new Promise((resolve) => web.listen(0, "127.0.0.1", resolve));
const saveModel = (contextWindow) => writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: `http://127.0.0.1:${web.address().port}/v1`, api: "openai-completions", apiKey: "none", models: [{ id: "fake", name: "Fake", contextWindow, maxTokens: 1000 }] } } }));
saveModel(100_000);
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake" }));

const host = createRequire(import.meta.url)("../server/pi-runtime-host.cjs").createHost();
globalThis.__piRuntimeHost = host;
const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const rpc = await jiti.import("./rpc-manager.ts");
const store = await jiti.import("./bot-store.ts");
const { startBots } = await jiti.import("./bots.ts");
startBots();
test.after(async () => {
  await globalThis.__tianforgeBots.close();
  await host.shutdown();
  web.closeAllConnections(); web.close();
  rmSync(home, { recursive: true, force: true });
});

async function until(check, label) {
  for (let i = 0; i < 1500; i++) { const value = check(); if (value) return value; await new Promise((resolve) => setTimeout(resolve, 10)); }
  assert.fail(`timed out: ${label}`);
}
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
let serial = 0;
function project() {
  const path = join(home, `project-${++serial}`);
  mkdirSync(path);
  git(path, "init", "-q", "-b", "main");
  git(path, "config", "user.email", "test@example.com"); git(path, "config", "user.name", "Test");
  writeFileSync(join(path, "a.txt"), "one\n"); git(path, "add", "."); git(path, "commit", "-qm", "first");
  return path;
}
async function chatOf(bot) {
  const { session } = await rpc.startRpcSession(`new-${++serial}`, "", store.ensureWorkspace(bot.id));
  return session;
}
const isBot = (chat) => chat.tools.includes("bot_start_work");
const last = (chat) => chat.messages.at(-1);
/** The report it is to answer; the note about the Bot's state comes after it. */
const report = (chat) => chat.messages.slice(chat.messages.findLastIndex(({ role }) => role === "assistant") + 1).find(({ text }) => text.startsWith("【Bot 回报】"))?.text;

test("a Bot's chat in Pi's process hands work out through the one Bot service, asks its user and hears of the end once", async () => {
  const root = project(), bot = store.createBot({ name: "Lead", grants: [] });
  model = (chat) => {
    if (!isBot(chat)) return "Nothing is wrong";
    if (last(chat).role === "tool") return "Handed out";
    return report(chat) ? "All is done" : [["bot_start_work", { project: root, title: "Look", task: "Look for mistakes", access: "read" }]];
  };
  const session = await chatOf(bot);
  assert.equal(session.isolated, true);
  await session.send({ type: "prompt", message: "Check the project" });
  const [question] = await until(() => session.getPendingUiRequests().length && session.getPendingUiRequests(), "it asks for the project");
  assert.match(question.title, /想读取项目/);
  assert.equal(store.readWorks(bot.id).length, 0);
  await session.send({ type: "extension_ui_response", id: question.id, value: "只这一次" });
  const work = await until(() => store.readWorks(bot.id).find((item) => item.status === "done"), "the work ends");
  assert.deepEqual([work.result, work.chatId, work.model?.modelId], ["Nothing is wrong", session.sessionId, "fake"]);
  await until(() => requests.some((chat) => isBot(chat) && report(chat)?.includes("Nothing is wrong")), "the chat hears of it");
  await until(() => !store.readWorks(bot.id)[0].reportPending && !session.isRunning(), "and the report counts as told");
  assert.equal(requests.filter((chat) => !isBot(chat)).length, 1, "the work ran once");
  assert.ok(requests.filter(isBot).every((chat) => chat.messages.some(({ text }) => text.includes("Lead"))), "with the note about its state");
});

test("the user's Stop in the chat reaches the service, and so does what they write next", async () => {
  const bot = store.createBot({ name: "Stopped", grants: [] });
  model = () => null;
  const session = await chatOf(bot), { store: wakes } = globalThis.__tianforgeBots;
  await session.send({ type: "prompt", message: "Think" });
  await session.send({ type: "abort" });
  assert.equal(wakes.isHeld(session.sessionId), true);
  model = () => "Yes";
  await session.send({ type: "prompt", message: "Go on" });
  await until(() => !wakes.isHeld(session.sessionId), "goes on");
});

test("Stop withdraws what a tool asks, and saved models reach a chat that is open", async () => {
  const bot = store.createBot({ name: "Asking", grants: [] });
  model = (chat) => last(chat).role === "tool" ? "Fine" : [["bot_start_work", { project: project(), title: "Look", task: "Look", access: "read" }]];
  const session = await chatOf(bot);
  await session.send({ type: "prompt", message: "Look" });
  await until(() => session.getPendingUiRequests().length, "it asks");
  await session.send({ type: "abort" });
  await until(() => !session.getPendingUiRequests().length && !session.isRunning(), "nothing is asked any more");
  assert.equal(store.readWorks(bot.id).length, 0);
  assert.equal((await session.send({ type: "get_state" })).contextUsage.contextWindow, 100_000);
  saveModel(200_000);
  (await jiti.import("./models-config-file.ts")).markModelsConfigSaved();
  await rpc.getOrStartRpcSession(session.sessionId);
  assert.equal((await session.send({ type: "get_state" })).contextUsage.contextWindow, 200_000);
});

test("Pi's process leaves the wakes of tasks and the lock of a merge to the web process", async (t) => {
  const { noteWakeUserAction, wakeAfterJob } = await jiti.import("./dev-tasks-wake.ts"), { withLock } = await jiti.import("./dev-tasks-pipeline-tools.ts");
  const { startBotService } = await jiti.import("./bots.ts");
  const told = [], held = [], bots = globalThis.__tianforgeBots;
  t.after(() => { globalThis.__piWebProcess = undefined; globalThis.__tianforgeBots = bots; });
  globalThis.__piWebProcess = { tell: (...args) => told.push(args), async call(name, args, { answer }) { held.push([name, ...args]); await answer(null); held.push("free"); } };
  const input = { cwd: home, taskId: "task", sessionId: "chat", reason: "ended" };
  wakeAfterJob(input, "failed", "!");
  noteWakeUserAction("chat", "abort");
  assert.deepEqual(told, [["wakeAfterJob", input, "failed", "!"], ["noteWakeUserAction", "chat", "abort"]]);
  assert.equal(await withLock("merge:/w", async () => { held.push("work"); return 7; }), 7);
  assert.deepEqual(held, [["withLock", "merge:/w"], "work", "free"]);
  await assert.rejects(withLock("merge:/w", async () => { throw Object.assign(new Error("conflict"), { status: 409 }); }), { status: 409 });
  globalThis.__tianforgeBots = undefined;
  await assert.rejects(startBotService("bot", "/w", "api"), /web process/);
});

test("work cannot edit outside its worktree, and is interrupted when Pi's process ends", async () => {
  const root = project(), outside = join(root, "a.txt");
  const bot = store.createBot({ name: "Writer", grants: [{ projectRoot: root, label: "app", access: "write", worktree: true }] });
  model = (chat) => {
    if (isBot(chat)) return last(chat).role === "user" && !report(chat) ? [["bot_start_work", { project: "app", title: "Change", task: "Change it", access: "write" }]] : "Fine";
    return last(chat).role === "tool" ? null : [["write", { path: outside, content: "changed\n" }], ["write", { path: "b.txt", content: "new\n" }]];
  };
  const session = await chatOf(bot);
  await session.send({ type: "prompt", message: "Change the project" });
  const tried = await until(() => requests.find((chat) => !isBot(chat) && last(chat).role === "tool" && chat.messages.some(({ text }) => text.includes("Change it"))), "it tried");
  assert.match(tried.messages.filter(({ role }) => role === "tool")[0].text, /worktree|工作树|范围/);
  assert.equal(readFileSync(outside, "utf8"), "one\n");
  const [work] = store.readWorks(bot.id);
  assert.equal(readFileSync(join(work.worktree.path, "b.txt"), "utf8"), "new\n");
  assert.equal(existsSync(join(root, "b.txt")), false);

  const child = execFileSync("pgrep", ["-P", String(process.pid), "-f", "pi-runtime-child"], { encoding: "utf8" }).trim();
  process.kill(Number(child), "SIGKILL");
  await until(() => store.readWorks(bot.id)[0].status === "interrupted", "interrupted");
  // The chat is opened again in a new process and hears of it.
  await until(() => requests.some((chat) => isBot(chat) && report(chat)?.includes("Change")), "told in the new process");
});
