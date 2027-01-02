import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// Bots without real sessions: the store, the order in which work runs, its outcomes, real Git worktrees,
// real check and service processes.
const home = realpathSync(mkdtempSync(join(tmpdir(), "tianforge-bots-")));
process.env.TIANFORGE_BOTS_DIR = join(home, "bots");
process.env.PI_WEB_ALLOWED_ROOTS_FILE = join(home, "allowed-roots.json");
test.after(() => rmSync(home, { recursive: true, force: true }));
const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const store = await jiti.import("./bot-store.ts");
const { createBotWorkManager } = await jiti.import("./bot-work.ts");
const { botReport, botStateNote } = await jiti.import("./bot-context.ts");
const { limitResetAt, piEnd } = await jiti.import("./bot-engines.ts");
const { startService, stopService, listServices, serviceLog, runChecks, answers } = await jiti.import("./bot-commands.ts");

async function approve(manager, action, botId, id) {
  return manager[action](botId, id, undefined, await manager.review(botId, id));
}
const CHAT = { id: "chat", engine: "pi" };
const pause = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, label) {
  for (let i = 0; i < 1500; i++) { if (check()) return; await pause(); }
  assert.fail(`timed out: ${label}`);
}
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
let serial = 0;
function project({ repo = false } = {}) {
  const path = join(home, `project-${++serial}`);
  mkdirSync(path);
  if (repo) {
    git(path, "init", "-q", "-b", "main");
    git(path, "config", "user.email", "test@example.com"); git(path, "config", "user.name", "Test");
    writeFileSync(join(path, "a.txt"), "one\n"); writeFileSync(join(path, "b.txt"), "b\n"); writeFileSync(join(path, "c.txt"), "c\n");
    git(path, "add", "."); git(path, "commit", "-qm", "first");
  }
  return path;
}
const grant = (projectRoot, access = "write", worktree = true, more = {}) => ({ projectRoot, label: projectRoot.split("/").at(-1), access, worktree, ...more });

function setup(t, input = {}, deps = {}) {
  const bot = store.createBot({ name: "Test Bot", ...input });
  const sessions = [], reports = [], asked = [];
  const make = (options) => {
    const listeners = new Set();
    const session = {
      id: `${bot.id}-s${sessions.length + 1}`, options, sent: [], answers: [], stops: 0, running: false,
      async answer(ask, allow) { session.answers.push([ask, allow]); },
      async send(message) { session.sent.push(message); session.running = true; },
      async stop() { session.stops++; if (session.running) session.end("partial", "stopped"); },
      busy: () => session.running,
      watch(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      emit(event) { for (const listener of [...listeners]) listener(event); },
      end(text = "done", status = "done", error) { session.running = false; session.emit({ type: "end", status, text, ...(error ? { error } : {}) }); },
    };
    sessions.push(session);
    return session;
  };
  const all = {
    open: async (options, id) => id ? Object.assign(sessions.find((session) => session.id === id) ?? make(options), { options, ...(id ? { id } : {}) }) : make(options),
    asking: (work) => asked.push(work.id), report: (work) => reports.push(work), changed() {}, ...deps,
  };
  const manager = createBotWorkManager(all);
  t.after(() => rmSync(join(process.env.TIANFORGE_BOTS_DIR, bot.id), { recursive: true, force: true }));
  const start = (root, more = {}) => manager.start({ botId: bot.id, chatId: "chat", project: root, title: "Work", prompt: "Do it", access: "write", ...more });
  const work = (id) => store.readWorks(bot.id).find((item) => item.id === id);
  const sent = (index, count = 1) => until(() => sessions[index]?.sent.length >= count, `session ${index} got ${count} messages`);
  return { bot, manager, deps: all, sessions, reports, asked, start, work, sent };
}

test("machine model overrides follow the grant, never another machine with the same name", (t) => {
  const machine = { id: "lab-1", name: "Lab" };
  const selected = { machineId: machine.id, model: { provider: "alternate", modelId: "sample" } };
  const first = grant(project(), "read", true, { machine });
  const second = grant(project(), "read", true, { machine });
  const worker = { engine: "pi", name: "Build", machineModels: [selected] };
  const { bot } = setup(t, { grants: [first, second], workers: [worker] });
  assert.match(botStateNote(bot, [], []), /Lab 使用 alternate\/sample/);
  assert.throws(() => store.updateBot(bot.id, null, { workers: [{ ...worker, machineModels: [selected, selected] }] }), /Invalid machine model/);
  const retained = store.updateBot(bot.id, null, { grants: [second] });
  assert.deepEqual(retained.workers[0].machineModels, [selected]);
  const replaced = store.updateBot(bot.id, null, { grants: [{ ...first, machine: { ...machine, id: "lab-2" } }] });
  assert.equal(replaced.workers[0].machineModels?.length ?? 0, 0);
  assert.doesNotMatch(botStateNote(replaced, [], []), /alternate/);
});

test("workspace work shares files and serializes writers even in a Git repository", async (t) => {
  const { bot, sessions, start, work, sent } = setup(t);
  const root = store.botWorkspace(bot.id);
  assert.deepEqual(readdirSync(root).sort(), ["inbox", "notes", "tmp"]);
  writeFileSync(join(root, "tmp", "keep"), "keep");
  rmSync(join(root, "inbox"), { recursive: true });
  rmSync(join(root, "notes"), { recursive: true });
  writeFileSync(join(root, "notes"), "legacy");
  assert.equal(store.ensureWorkspace(bot.id), root);
  assert.ok(statSync(join(root, "inbox")).isDirectory());
  assert.equal(readFileSync(join(root, "notes"), "utf8"), "legacy");
  assert.equal(readFileSync(join(root, "tmp", "keep"), "utf8"), "keep");
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "notes");
  git(root, "-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "first");
  assert.throws(() => start("", {}), /不在授权/);
  assert.throws(() => start(null, { session: { id: "other", cwd: root } }), /指定项目/);
  const a = start(), b = start(null, { chatId: "other" });
  await sent(0);
  assert.deepEqual([work(a.id).workspace, work(a.id).cwd, work(a.id).worktree, work(b.id).status], [true, root, undefined, "queued"]);
  assert.equal(store.isWorkspaceWorker(sessions[0].id), true);
  assert.equal(store.isWorkspaceWorker("chat"), false);
  assert.deepEqual(store.getBot(bot.id).grants, []);
  sessions[0].end();
  await sent(1);
  assert.notEqual(work(a.id).sessionId, work(b.id).sessionId);
  assert.equal(sessions[1].options.cwd, root);
  sessions[1].end();
  await until(() => work(b.id).status === "done", "workspace work done");
});

test("a Bot keeps its settings and role outside the folder its chats may write to", () => {
  const root = project();
  const bot = store.createBot({ name: "Release 管家", role: "Own releases", grants: [grant(root, "read")] });
  const folder = store.botWorkspace(bot.id);
  assert.equal(store.botIdOfCwd(folder), bot.id);
  assert.equal(store.botIdOfCwd(join(folder, "notes")), bot.id);
  assert.equal(store.botIdOfCwd(join(folder, "..")), null);
  assert.equal(store.botIdOfCwd(root), null);
  assert.equal(readFileSync(join(folder, "..", "AGENTS.md"), "utf8"), "Own releases\n");
  assert.equal(statSync(join(folder, "..", "bot.json")).mode & 0o777, 0o600);
  assert.throws(() => store.updateBot(bot.id, 99, { name: "x" }), (error) => error.status === 409);
  assert.throws(() => store.updateBot(bot.id, null, { grants: [grant(folder)] }), /own folder/);
  assert.throws(() => store.updateBot(bot.id, null, { grants: [grant(root, "write", true, { services: [{ name: "a", command: "x", url: "file:///etc" }] })] }), /http/);
  assert.throws(() => store.createBot({ name: " " }), /Name is required/);
  assert.throws(() => store.updateBot(bot.id, null, { workers: [] }), /1–12 kinds/);
  assert.throws(() => store.updateBot(bot.id, null, { workers: [{ name: "a", engine: "pi" }, { name: "a", engine: "codex" }] }), /different names/);
  assert.throws(() => store.updateBot(bot.id, null, { workers: [{ name: "a", engine: "other" }] }), /Unknown agent/);
  assert.throws(() => store.getBot("../x") ?? store.requireBot("../x"), (error) => error.status === 404);
  // A Bot saved before engines, checks and schedules existed.
  const file = join(folder, "..", "bot.json"), old = JSON.parse(readFileSync(file, "utf8"));
  for (const key of ["workers", "approvals", "schedules"]) delete old[key];
  old.limits = { maxConcurrent: 2, maxRounds: 5 };
  writeFileSync(file, JSON.stringify(old));
  assert.deepEqual([store.getBot(bot.id).workers.map((worker) => worker.name), store.getBot(bot.id).limits], [["写代码", "写文档", "代码审查"], { maxConcurrent: 2, maxRounds: 5, maxMinutes: 120, quietMinutes: 15, reviewMinutes: 30 }]);
  store.deleteBot(bot.id);
  assert.equal(store.getBot(bot.id), null);
});

test("memory is one fact per entry, replaced by id and listed newest first", (t) => {
  const { bot } = setup(t);
  const first = store.saveMemory(bot.id, { title: "API port", body: "8080" });
  store.saveMemory(bot.id, { id: first.id, title: "API port", body: "9090" });
  assert.deepEqual(store.listMemories(bot.id).map(({ title, body }) => [title, body]), [["API port", "9090"]]);
  assert.throws(() => store.saveMemory(bot.id, { id: "m-gone", title: "x" }), (error) => error.status === 404);
  assert.throws(() => store.deleteMemory(bot.id, "../bot"), (error) => error.status === 404);
  assert.match(botStateNote(bot, [], store.listMemories(bot.id)), /API port：9090/);
  store.deleteMemory(bot.id, first.id);
  assert.equal(store.listMemories(bot.id).length, 0);
});

test("schedules keep their next time across edits, run once at most when once, and record a missed run", (t) => {
  const { bot } = setup(t);
  const daily = { title: "Check", prompt: "Look", enabled: true, timing: { kind: "daily", time: "09:00", timeZone: "Asia/Shanghai" } };
  const [saved] = store.updateBot(bot.id, null, { schedules: [daily] }).schedules;
  assert.ok(Date.parse(saved.nextAt) > Date.now());
  assert.equal(store.updateBot(bot.id, null, { schedules: [{ ...saved, prompt: "Look closer" }] }).schedules[0].nextAt, saved.nextAt);
  assert.equal(store.updateBot(bot.id, null, { schedules: [{ ...saved, enabled: false }] }).schedules[0].nextAt, null);
  assert.throws(() => store.updateBot(bot.id, null, { schedules: [{ ...daily, timing: { kind: "daily", time: "25:00", timeZone: "UTC" } }] }), (error) => error.status === 400);
  const once = { title: "Later", prompt: "x", enabled: true, timing: { kind: "once", at: new Date(Date.now() + 3600_000).toISOString(), timeZone: "UTC" } };
  const before = store.updateBot(bot.id, null, { schedules: [once] });
  const run = store.claimSchedule(bot.id, before.schedules[0]);
  store.recordSchedule(bot.id, run.key, { state: "started" });
  const after = store.getBot(bot.id);
  assert.equal(after.revision, before.revision, "a run never makes an open editor stale");
  assert.ok(after.schedules[0].lastAt);
});

test("read work runs in the project folder, asks for the user when its session does, and reports its reply", async (t) => {
  const root = project();
  const { bot, manager, sessions, reports, asked, start, work, sent } = setup(t, { grants: [grant(root, "read")], workers: [{ name: "Look", engine: "claude" }] });
  assert.throws(() => start(root), /只授权了读/);
  assert.throws(() => start("/elsewhere", { access: "read" }), /不在授权/);
  const { id } = start(root, { access: "read" });
  await sent(0);
  assert.deepEqual([sessions[0].options.cwd, sessions[0].options.engine, sessions[0].options.access, sessions[0].options.approvals], [root, "claude", "read", "ask"]);
  assert.match(sessions[0].sent[0], /只读的活/);
  sessions[0].emit({ type: "asking", ask: { id: "7", text: "Bash: npm ci", answerable: true } });
  assert.equal(work(id).status, "waiting_user"); assert.deepEqual(asked, [id]);
  assert.match(botStateNote(bot, [work(id)], []), /等用户批准：Bash: npm ci/);
  await assert.rejects(manager.answer(bot.id, id, "old", true), (error) => error.status === 409);
  await manager.answer(bot.id, id, "7", true);
  assert.deepEqual(sessions[0].answers, [["7", true]]);
  sessions[0].emit({ type: "asking", ask: null });
  assert.equal(work(id).status, "running");
  sessions[0].end("All good");
  await until(() => reports.length, "report");
  assert.equal(work(id).status, "done"); assert.equal(work(id).result, "All good"); assert.equal(work(id).reportPending, true);
  assert.match(botReport([work(id)], []), /All good/);
});

test("slots, `after` and writing in the same folder decide the order", async (t) => {
  const one = project(), two = project(), three = project();
  const { bot, manager, sessions, reports, start, work, sent } = setup(t, { grants: [grant(one, "write", false), grant(two), grant(three, "read")], limits: { maxConcurrent: 2 } });
  const a = start(one), b = start(one), c = start(three, { access: "read" }), d = start(three, { access: "read", after: b.id });
  await sent(0); await sent(1);
  assert.deepEqual([a, b, c, d].map(({ id }) => work(id).status), ["running", "queued", "running", "queued"]);
  sessions.find((session) => session.options.cwd === three).end();
  await until(() => work(c.id).status === "done", "c done");
  await manager.idle();
  assert.equal(work(b.id).status, "queued", "b waits for a although a slot is free");
  sessions.find((session) => session.options.cwd === one).end();
  await sent(2);
  assert.equal(work(d.id).status, "queued");
  sessions[2].end("", "failed", "bad request");
  await until(() => work(d.id).status === "failed", "d fails with b");
  assert.equal(work(b.id).error, "bad request");
  assert.match(work(d.id).error, /没有完成/);
  assert.deepEqual(work(d.id).issue,{code:"dependencyFailed",params:{workId:b.id}});
  await until(() => reports.length === 4, "every outcome is reported");
  store.updateBot(bot.id, null, { paused: true });
  assert.throws(() => start(two), /已暂停/);
});

test("work the user stops is not reported, from the Bot's page or in its own session", async (t) => {
  const root = project();
  const { bot, manager, sessions, reports, start, work, sent } = setup(t, { grants: [grant(root, "write", false)] });
  const a = start(root);
  await sent(0);
  await manager.stop(bot.id, a.id);
  assert.equal(work(a.id).status, "stopped"); assert.equal(sessions[0].stops, 1);
  sessions[0].end("late");
  const b = start(root);
  await sent(1);
  sessions[1].end("partial", "stopped");
  await until(() => work(b.id).status === "stopped", "b stopped");
  assert.equal(work(a.id).status, "stopped"); assert.equal(reports.length, 0);
});

test("a message waits for the running turn, cuts it short, or starts ended work again in its session", async (t) => {
  const root = project();
  const { bot, manager, sessions, reports, start, work, sent } = setup(t, { grants: [grant(root, "read")] });
  const { id } = start(root, { access: "read" });
  await sent(0);
  await manager.message(bot.id, id, "also this", CHAT);
  assert.equal(sessions[0].sent.length, 1);
  sessions[0].end("first");
  await sent(0, 2);
  assert.equal(sessions[0].sent[1], "【Bot 消息】Test Bot\n\nalso this"); assert.equal(reports.length, 0);
  await manager.message(bot.id, id, "wrong way", CHAT, true);
  await sent(0, 3);
  assert.equal(sessions[0].sent[2], "【Bot 消息】Test Bot\n\nwrong way"); assert.equal(work(id).status, "running");
  sessions[0].end("second");
  await until(() => reports.length === 1, "report");
  await manager.message(bot.id, id, "once more", { id: "chat-2", engine: "claude" });
  await sent(0, 4);
  assert.equal(sessions.length, 1);
  sessions[0].end("third");
  await until(() => reports.length === 2, "second report");
  assert.equal(work(id).result, "third"); assert.deepEqual([work(id).chatId, work(id).chatEngine], ["chat-2", "claude"], "the report goes to the chat that asked last");
});

test("a Pi turn the Bot stopped to send a correction is stopped, even when a cancelled tool ended it with an error", () => {
  const cancelled = { role: "assistant", content: [], stopReason: "error", errorMessage: "This operation was aborted" };
  assert.equal(piEnd(cancelled, true).status, "stopped");
  assert.equal(piEnd(undefined, true).status, "stopped");
  // Unasked, an error stays a failure with its reason.
  assert.deepEqual(piEnd(cancelled, false), { type: "end", status: "failed", text: "", error: "This operation was aborted" });
  assert.equal(piEnd({ stopReason: "aborted", content: "so far" }, false).status, "stopped");
  assert.deepEqual(piEnd({ stopReason: "stop", content: [{ type: "text", text: "Done" }] }, true), { type: "end", status: "done", text: "Done" });
});

test("a restart interrupts what ran, reports it, and starts what waited", async (t) => {
  const root = project();
  const { deps, sessions, reports, start, work, manager, sent } = setup(t, { grants: [grant(root, "write", false)] });
  const a = start(root), b = start(root);
  await sent(0);
  manager.close();
  const next = createBotWorkManager(deps);
  next.recover();
  await until(() => work(a.id).status === "interrupted" && work(b.id).status === "running", "recovered");
  assert.deepEqual(reports.map((item) => item.id), [a.id]);
  await sent(1);
  sessions[1].end("", "interrupted", "closed");
  await until(() => work(b.id).status === "interrupted", "closed session");
});

test("silent work is reported once without being stopped, and a run over its limit is stopped", async (t) => {
  const root = project(); let clock = 1_000_000_000_000;
  const { manager, sessions, reports, start, work, sent } = setup(t, { grants: [grant(root, "read")], limits: { quietMinutes: 10, maxMinutes: 60 } }, { now: () => clock });
  const { id } = start(root, { access: "read" });
  await sent(0);
  sessions[0].background=()=>2;
  clock += 9 * 60_000; manager.tick();
  assert.equal(work(id).backgroundAgents,2);
  assert.equal(reports.length, 0);
  clock += 2 * 60_000; manager.tick(); manager.tick();
  assert.equal(reports.length, 1); assert.equal(work(id).status, "running"); assert.ok(work(id).quietSince);
  assert.match(botReport([work(id)], []), /没有动静/);
  assert.match(botReport([work(id)], []), /2 个后台任务/);
  sessions[0].background=()=>0;
  manager.tick();
  assert.equal(work(id).backgroundAgents,undefined);
  sessions[0].emit({ type: "activity" });
  assert.equal(work(id).quietSince, undefined); assert.equal(work(id).reportPending, undefined);
  clock += 50 * 60_000; sessions[0].emit({ type: "activity" }); manager.tick();
  await until(() => work(id).status === "failed", "time limit");
  assert.match(work(id).error, /60 分钟/); assert.equal(sessions[0].stops, 1);
});

test("a usage limit makes work wait for the reset instead of failing", async (t) => {
  const root = project(); let clock = Date.parse("2026-12-27T10:00:00Z");
  const { manager, sessions, reports, start, work, sent } = setup(t, { grants: [grant(root, "read")] }, { now: () => clock });
  const { id } = start(root, { access: "read" });
  await sent(0);
  sessions[0].end("half", "failed", "Rate limit reached, try again in 20 minutes");
  await until(() => work(id).status === "queued", "waits");
  await manager.idle(); manager.tick(); await manager.idle();
  assert.equal(sessions[0].sent.length, 1); assert.equal(reports.length, 0);
  clock += 21 * 60_000; manager.tick();
  await sent(0, 2);
  assert.match(sessions[0].sent[1], /用量限制/);
  sessions[0].end("finished");
  await until(() => work(id).status === "done", "done");

  const at = Date.parse("2026-12-27T10:00:00Z");
  assert.equal(limitResetAt("Claude usage limit reached|1798370000", at), 1798370000_000 + 60_000);
  assert.ok(limitResetAt("You've hit your limit · resets 11pm", at) > at);
  assert.equal(limitResetAt("insufficient_quota: check your billing details", at), null);
  assert.equal(limitResetAt("400 invalid request", at), null);
  const hours = (error) => Math.round((limitResetAt(error, at) - at) / 360_000) / 10;
  assert.deepEqual([hours("You've hit your usage limit. Try again in 3 days 4 hours."), hours("Rate limit: try again in 1h30m"), hours("额度已用完，2 小时 30 分钟后恢复")], [76, 1.5, 2.5]);
  assert.equal(limitResetAt("You've hit your usage limit. Try again at Dec 31st, 2026 9:05 AM.", at), Date.parse("Dec 31, 2026 9:05 AM") + 60_000);
  const reset = new Date(limitResetAt("You've hit your usage limit. Try again at 3:45 PM.", at) - 60_000);
  assert.deepEqual([reset.getHours(), reset.getMinutes()], [15, 45]);
  assert.equal(limitResetAt("Context limit reached", at), null); assert.equal(limitResetAt("该令牌额度已用尽", at), null);
});

test("checks run after a change, go back to the session when they fail, and end up with the outcome", async (t) => {
  const root = project({ repo: true });
  const { sessions, reports, start, work, sent } = setup(t, { grants: [grant(root, "write", true, { checks: ["grep -q two a.txt", "echo fine"] })] });
  const { id } = start(root);
  await sent(0);
  assert.match(sessions[0].sent[0], /grep -q two a\.txt/);
  const file = join(work(id).cwd, "a.txt");
  writeFileSync(file, "wrong\n");
  sessions[0].end("tried");
  await sent(0, 2);
  assert.match(sessions[0].sent[1], /检查没有通过：`grep -q two a\.txt`/); assert.equal(reports.length, 0);
  writeFileSync(file, "two\n");
  sessions[0].end("fixed");
  await until(() => reports.length === 1, "report");
  assert.equal(work(id).status, "done");
  assert.deepEqual(work(id).checks.map(({ command, ok }) => [command, ok]), [["grep -q two a.txt", true], ["echo fine", true]]);
  assert.match(botReport([work(id)], []), /通过 `grep -q two a\.txt`/);

  const bad = start(root);
  await sent(1);
  writeFileSync(join(work(bad.id).cwd, "a.txt"), "never\n");
  for (let round = 1; round <= 3; round++) { await sent(1, round); writeFileSync(join(work(bad.id).cwd, "a.txt"), `never ${round}\n`); sessions[1].end(`round ${round}`); }
  await until(() => work(bad.id).status === "failed", "gives up");
  assert.match(work(bad.id).error, /检查没有通过/);
  assert.deepEqual(work(bad.id).skippedChecks, ["echo fine"]);
  assert.equal(work(id).skippedChecks, undefined);
  // Sent back once and left as it is: not sent back again.
  const same = start(root);
  await sent(2);
  writeFileSync(join(work(same.id).cwd, "a.txt"), "not mine\n");
  sessions[2].end("tried");
  await sent(2, 2);
  sessions[2].end("the check was broken before");
  await until(() => work(same.id).status === "failed", "unchanged");
  assert.equal(sessions[2].sent.length, 2); assert.match(work(same.id).error, /没有再改动/);
  // Nothing changed, nothing to check.
  const idle = start(root);
  await sent(3);
  sessions[3].end("no change needed");
  await until(() => work(idle.id).status === "done", "done");
  assert.equal(work(idle.id).checks, undefined);
});

test("a check that hangs or is aborted is ended with everything it started", async () => {
  const folder = project();
  const [slow] = await runChecks(["sleep 30 & echo started; wait"], folder, new AbortController().signal, 200);
  assert.equal(slow.ok, false); assert.match(slow.output, /started/); assert.ok(slow.seconds < 10);
  const [left] = await runChecks(["sleep 30 & echo done"], folder, new AbortController().signal);
  assert.equal(left.ok, true); assert.ok(left.seconds < 10, "a process left behind does not hold the check up");
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 50);
  assert.equal((await runChecks(["sleep 30", "echo never"], folder, abort.signal)).length, 1);
  // One that left the process group and keeps the output open.
  const away = `node -e 'require("node:child_process").spawn("sleep", ["8"], { detached: true, stdio: "inherit" }).unref()'`;
  const [daemon] = await runChecks([away], folder, new AbortController().signal);
  assert.equal(daemon.ok, true); assert.ok(daemon.seconds < 6, `took ${daemon.seconds} s`);
});

test("write work gets a worktree with local files, and merges beside the user's uncommitted changes", async (t) => {
  const root = project({ repo: true });
  mkdirSync(join(root, "node_modules")); writeFileSync(join(root, "node_modules", "dep.js"), "x"); writeFileSync(join(root, ".env"), "KEY=1\n");
  const { bot, manager, sessions, reports, start, work, sent } = setup(t, { grants: [grant(root)] });
  const { id } = start(root), other = start(root);
  await sent(0); await sent(1);
  const { worktree } = work(id), second = work(other.id).worktree;
  assert.equal(sessions[0].options.root, worktree.path); assert.equal(worktree.base, "main"); assert.notEqual(second.path, worktree.path);
  assert.equal(readFileSync(join(worktree.path, ".env"), "utf8"), "KEY=1\n");
  if (process.platform === "darwin") assert.ok(existsSync(join(worktree.path, "node_modules", "dep.js")));
  else if (existsSync(join(worktree.path, "node_modules"))) assert.equal(readFileSync(join(worktree.path, "node_modules", "dep.js"), "utf8"), "x", "whole or not at all");
  assert.equal(git(worktree.path, "status", "--porcelain"), "", "copied files are not part of the change");

  // The user goes on working: an unstaged, a staged and a new file, and a commit on main.
  writeFileSync(join(root, "d.txt"), "d\n"); git(root, "add", "d.txt"); git(root, "commit", "-qm", "mine");
  writeFileSync(join(root, "b.txt"), "my draft\n"); writeFileSync(join(root, "c.txt"), "my staged draft\n"); git(root, "add", "c.txt"); writeFileSync(join(root, "new.txt"), "new\n");
  // Their own dependencies show up only where none could be cloned, which would have excluded them.
  const mine = () => git(root, "status", "--porcelain", "--", ".", ":!node_modules");
  const before = mine();
  writeFileSync(join(worktree.path, "a.txt"), "one\ntwo\n"); writeFileSync(join(worktree.path, "added.txt"), "added\n");
  sessions[0].end("changed");
  await until(() => reports.length === 1, "report");
  assert.deepEqual(work(id).change, { files: 2, added: 2, removed: 0 });
  const seen = await manager.review(bot.id,id);
  writeFileSync(join(worktree.path,"added.txt"),"late change");
  await assert.rejects(manager.merge(bot.id,id,undefined,seen),/Review the diff/);
  writeFileSync(join(worktree.path,"added.txt"),"added\n");
  await manager.merge(bot.id, id,undefined,await manager.review(bot.id,id));
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "one\ntwo\n"); assert.equal(readFileSync(join(root, "added.txt"), "utf8"), "added\n");
  assert.equal(mine(), before, "the user's changes are as they were");
  assert.equal(readFileSync(join(root, "b.txt"), "utf8"), "my draft\n");
  assert.match(git(root, "log", "-1", "--format=%B"), new RegExp(`Bot-Work: ${id}`)); assert.equal(git(root, "log", "--format=%s", "-2"), "Work\nmine");
  assert.equal(existsSync(worktree.path), false); assert.equal(git(root, "for-each-ref", "--format=%(refname)", `refs/heads/bot/${id}`), "");
  await assert.rejects(manager.merge(bot.id, id), (error) => error.status === 409);
  await assert.rejects(manager.message(bot.id, id, "more", CHAT), /已合并/);

  // A file the user also changed refuses the merge and stays theirs.
  writeFileSync(join(second.path, "b.txt"), "theirs\n");
  sessions[1].end("changed too");
  await until(() => reports.length === 2, "second report");
  const head = git(root, "rev-parse", "HEAD");
  await assert.rejects(approve(manager, "merge", bot.id, other.id), /你也改了.*b\.txt/);
  assert.equal(readFileSync(join(root, "b.txt"), "utf8"), "my draft\n"); assert.equal(git(root, "rev-parse", "HEAD"), head); assert.equal(mine(), before);
  // Once it is committed, the two versions conflict.
  git(root, "commit", "-qam", "draft");
  await assert.rejects(approve(manager, "merge", bot.id, other.id), /有冲突.*b\.txt/);
  assert.equal(mine(), "?? new.txt");
  await approve(manager, "discard", bot.id, other.id);
  assert.equal(existsSync(second.path), false); assert.equal(work(other.id).delivery.state, "discarded");
});

test("a merge reaches its branch while the user is on another one", async (t) => {
  const root = project({ repo: true });
  const { bot, manager, sessions, reports, start, work, sent } = setup(t, { grants: [grant(root)] });
  const { id } = start(root);
  await sent(0);
  writeFileSync(join(work(id).cwd, "a.txt"), "merged\n");
  git(root, "switch", "-qc", "feature");
  sessions[0].end();
  await until(() => reports.length === 1, "report");
  await approve(manager, "merge", bot.id, id);
  assert.equal(git(root, "show", "main:a.txt"), "merged"); assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "one\n");
  assert.equal(git(root, "status", "--porcelain"), ""); assert.equal(git(root, "branch", "--show-current"), "feature");
});

test("work can go on in a session the user already had, unless it is busy or taken", async (t) => {
  const root = project();
  const { sessions, start, work, sent } = setup(t, { grants: [grant(root, "write")] });
  const { id } = start(root, { session: { id: "own", cwd: root } });
  await sent(0);
  assert.equal(work(id).sessionId, "own"); assert.equal(work(id).worktree, undefined); assert.match(sessions[0].sent[0], /直接在用户的项目目录里改/);
  assert.throws(() => start(root, { session: { id: "own", cwd: root } }), /已经在做/);
  sessions[0].end();
  await until(() => work(id).status === "done", "done");
  sessions[0].running = true;
  const second = start(root, { session: { id: "own", cwd: root } });
  await until(() => work(second.id).status === "failed", "busy");
  assert.match(work(second.id).error, /正在运行/); assert.equal(sessions[0].sent.length, 1);
});

test("a project the user allowed once runs without a grant; a revoked grant stops waiting work", async (t) => {
  const root = project(), busy = project();
  const { bot, sessions, start, work, sent } = setup(t, { grants: [grant(busy, "read"), grant(root, "read")], limits: { maxConcurrent: 1 } });
  start(busy, { access: "read" });
  const waiting = start(root, { access: "read" });
  await sent(0);
  store.updateBot(bot.id, null, { grants: [] });
  const once = start(root, { access: "read", once: grant(root, "read") });
  sessions[0].end();
  await until(() => work(waiting.id).status === "failed", "revoked");
  assert.match(work(waiting.id).error, /已被收回/);
  await until(() => work(once.id).status === "running", "once runs");
});

test("a service runs from the folder it is given until it is stopped, and one of the user's own is left alone", async () => {
  const port = await new Promise((resolve) => { const probe = createServer().listen(0, "127.0.0.1", () => { const { port: free } = probe.address(); probe.close(() => resolve(free)); }); });
  const folder = project(), url = `http://127.0.0.1:${port}/`;
  writeFileSync(join(folder, "server.cjs"), `require("node:http").createServer((q, r) => { console.log("hit", q.url); r.end("ok"); }).listen(${port}, "127.0.0.1", () => console.log("up in", process.cwd()));`);
  const input = { botId: "b", projectRoot: folder, projectLabel: "api", cwd: folder, changed() {}, config: { name: "api", command: "node server.cjs", url } };
  const { service, log } = await startService(input);
  assert.equal(service.state, "ready"); assert.match(log, /up in/); assert.equal(await answers(url), true);
  assert.equal((await startService(input)).service.id, service.id, "started once");
  const slow = { ...input, config: { name: "worker", command: "echo run >> runs.txt; sleep 30" } };
  const [first, again] = await Promise.all([startService(slow), startService(slow)]);
  assert.equal(first.service.id, again.service.id); assert.equal(first.service.state, "ready"); assert.equal(readFileSync(join(folder, "runs.txt"), "utf8"), "run\n");
  await stopService(first.service.id);
  await assert.rejects(startService({ ...input, workId: "w-1" }), /另一个目录/);
  assert.equal((await startService({ ...input, projectRoot: "/other" })).service.state, "external");
  assert.match(serviceLog(service.id), /hit/);
  await stopService(service.id);
  assert.equal(await answers(url), false); assert.equal(listServices().length, 0);
  const failed = await startService({ ...input, config: { name: "bad", command: "echo broken; exit 3", url } });
  assert.equal(failed.service.state, "failed"); assert.match(failed.log, /broken/);
  await stopService(failed.service.id);
});

test("time the user takes to answer does not count towards the limit of a run", async (t) => {
  const root = project(); let clock = 1_000_000_000_000;
  const { manager, sessions, start, work, sent } = setup(t, { grants: [grant(root, "read")], limits: { maxMinutes: 60, quietMinutes: 600 } }, { now: () => clock });
  const { id } = start(root, { access: "read" });
  await sent(0);
  clock += 30 * 60_000;
  sessions[0].emit({ type: "asking", ask: { id: "1", text: "Bash: npm ci", answerable: true } });
  clock += 10 * 3_600_000; manager.tick();
  sessions[0].emit({ type: "asking", ask: { id: "2", text: "Bash: npm test", answerable: true } });
  sessions[0].emit({ type: "asking", ask: null });
  clock += 20 * 60_000; manager.tick();
  assert.equal(work(id).status, "running");
  clock += 11 * 60_000; manager.tick();
  await until(() => work(id).status === "failed", "its own hour is over");
});

test("work whose session did not open goes on in its worktree, never in the user's folder", async (t) => {
  const root = project({ repo: true });
  let broken = true;
  const ctx = setup(t, { grants: [grant(root)] });
  const { bot, deps, sessions, start, work, sent } = ctx, open = deps.open;
  deps.open = async (...args) => { if (broken) throw new Error("no key"); return open(...args); };
  const { id } = start(root);
  await until(() => work(id).status === "failed", "does not open");
  const { worktree, cwd } = work(id);
  broken = false;
  await ctx.manager.message(bot.id, id, "try again", CHAT);
  await sent(0);
  assert.equal(sessions[0].options.cwd, cwd); assert.equal(sessions[0].options.root, worktree.path); assert.notEqual(cwd, root);
  sessions[0].end("again", "failed", "bad model");
  await until(() => work(id).status === "failed", "fails");
  rmSync(worktree.path, { recursive: true });
  await ctx.manager.message(bot.id, id, "once more", CHAT);
  await until(() => work(id).status === "failed" && /工作目录已经不在/.test(work(id).error), "refused");
  assert.equal(git(root, "status", "--porcelain"), "");
});

test("a stop during the start of a turn, a message before a failure, and an idle session closed during checks", async (t) => {
  const root = project({ repo: true });
  const { bot, manager, sessions, start, work, sent } = setup(t, { grants: [grant(root, "write", true, { checks: ["sleep 0.3; grep -q two a.txt"] })] });
  // Stopped while the turn was starting.
  const slow = start(root);
  await sent(0);
  sessions[0].end("x"); await until(() => work(slow.id).status === "done", "no change");
  let begin; const send = sessions[0].send;
  sessions[0].send = async (message) => { await new Promise((resolve) => { begin = resolve; }); await send(message); };
  await manager.message(bot.id, slow.id, "go on", CHAT);
  await until(() => begin, "starting");
  await manager.stop(bot.id, slow.id);
  begin();
  await until(() => sessions[0].stops === 2 && !sessions[0].running, "the turn is stopped once it runs");
  assert.equal(work(slow.id).status, "stopped");

  // Two messages for work that ended are both delivered.
  store.patchWork(bot.id, slow.id, { inbox: ["the first"] });
  sessions[0].send = send;
  await manager.message(bot.id, slow.id, "the second", CHAT);
  await sent(0, 3);
  assert.equal(sessions[0].sent.at(-1), "the first\n\n【Bot 消息】Test Bot\n\nthe second");
  sessions[0].end("ok");

  // The checks go on without the session, which is opened again to hear that they failed.
  const checked = start(root);
  await sent(1);
  writeFileSync(join(work(checked.id).cwd, "a.txt"), "wrong\n");
  sessions[1].end("changed");
  await until(() => work(checked.id).status === "checking", "checks run");
  sessions[1].emit({ type: "end", status: "interrupted", error: "closed" });
  await sent(1, 2);
  assert.match(sessions[1].sent[1], /检查没有通过/);
  writeFileSync(join(work(checked.id).cwd, "a.txt"), "two\n");
  sessions[1].end("fixed");
  await until(() => work(checked.id).status === "checking", "checks run again");
  sessions[1].emit({ type: "end", status: "interrupted", error: "closed" });
  await until(() => work(checked.id).status === "done", "done although the session was closed");
});

test("a merge refuses what it would lose, and nothing is deleted then", async (t) => {
  const root = project({ repo: true });
  writeFileSync(join(root, ".gitignore"), ".env\n"); git(root, "add", "."); git(root, "commit", "-qm", "ignore"); writeFileSync(join(root, ".env"), "KEY=1\n");
  git(root, "config", "commit.gpgSign", "true"); git(root, "config", "gpg.program", "/usr/bin/false");
  const { bot, manager, sessions, reports, start, work, sent } = setup(t, { grants: [grant(root)] });
  const run = async (change) => {
    const { id } = start(root), index = sessions.length, count = reports.length;
    await sent(index);
    const { worktree } = work(id);
    change(worktree.path, worktree);
    sessions[index].end();
    await until(() => reports.length > count, "report");
    return { id, path: worktree.path, branch: worktree.branch };
  };
  const plain = (cwd, ...args) => git(cwd, "-c", "commit.gpgSign=false", ...args);

  const detached = await run((path) => { git(path, "switch", "-q", "--detach"); writeFileSync(join(path, "a.txt"), "lost?\n"); plain(path, "commit", "-qam", "away"); });
  await assert.rejects(approve(manager, "merge", bot.id, detached.id), /不在任何分支上/);
  assert.equal(readFileSync(join(detached.path, "a.txt"), "utf8"), "lost?\n");
  git(detached.path, "switch", "-q", "-C", detached.branch);
  await approve(manager, "merge", bot.id, detached.id);
  assert.equal(git(root, "show", "main:a.txt"), "lost?");

  const elsewhere = await run((path) => { git(path, "switch", "-qc", "mine"); writeFileSync(join(path, "b.txt"), "x\n"); });
  await assert.rejects(approve(manager, "merge", bot.id, elsewhere.id), /在分支 mine 上/);

  const nested = await run((path) => { mkdirSync(join(path, "inner")); git(join(path, "inner"), "init", "-q"); writeFileSync(join(path, "inner", "f.txt"), "f\n"); git(join(path, "inner"), "add", "."); git(join(path, "inner"), "-c", "user.email=t@example.com", "-c", "user.name=T", "-c", "commit.gpgSign=false", "commit", "-qm", "i"); });
  await assert.rejects(approve(manager, "merge", bot.id, nested.id), /inner 是工作树里另外的 Git 仓库/);
  assert.ok(existsSync(join(nested.path, "inner", "f.txt")));
  rmSync(join(nested.path, "inner", ".git"), { recursive: true });
  await approve(manager, "merge", bot.id, nested.id);
  assert.equal(git(root, "show", "main:inner/f.txt"), "f");

  const conflicted = await run((path) => {
    writeFileSync(join(path, "c.txt"), "theirs\n"); plain(path, "commit", "-qam", "theirs");
    writeFileSync(join(root, "c.txt"), "ours\n"); plain(root, "commit", "-qam", "ours");
    assert.throws(() => plain(path, "merge", "main"));
  });
  await assert.rejects(approve(manager, "merge", bot.id, conflicted.id), /没解决的冲突：c\.txt/);
  assert.doesNotMatch(git(root, "show", "main:c.txt"), /<<<</);

  // A file brought along for tests stays out, whatever the work does to the ignore rules.
  const local = await run((path) => writeFileSync(join(path, ".gitignore"), "\n"));
  await approve(manager, "merge", bot.id, local.id);
  assert.equal(git(root, "ls-files", ".env"), ""); assert.equal(existsSync(local.path), false);
  const carried = await run((path) => { git(path, "add", "-f", ".env"); plain(path, "commit", "-qm", "env"); });
  await assert.rejects(approve(manager, "merge", bot.id, carried.id), /本地文件：\.env/);
});

test("work that cannot be merged can still be discarded, as the user saw it", async (t) => {
  const { readWorkReview } = await jiti.import("./bot-work.ts");
  const run = async (change) => {
    const root = project({ repo: true }), env = setup(t, { grants: [grant(root)] }), { id } = env.start(root);
    await env.sent(0);
    const { path, branch } = env.work(id).worktree;
    writeFileSync(join(path, "a.txt"), "two\n");
    change({ root, path, branch });
    env.sessions[0].end();
    await until(() => env.work(id).status === "done", "done");
    return { ...env, id, root, path, branch };
  };
  const repository = (path) => {
    mkdirSync(path); git(path, "init", "-q"); writeFileSync(join(path, "f.txt"), "f\n"); git(path, "add", ".");
    git(path, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "i");
  };
  const cases = [
    { name: "its target branch was deleted", reason: /分支 main 已经不在了/, change: ({ root }) => { git(root, "switch", "-qc", "next"); git(root, "branch", "-qD", "main"); } },
    { name: "a repository inside", reason: /inner 是工作树里另外的 Git 仓库/, change: ({ path }) => repository(join(path, "inner")), later: ({ path }) => writeFileSync(join(path, "inner", "f.txt"), "g\n") },
    { name: "a repository without a commit inside", reason: /./, change: ({ path }) => { mkdirSync(join(path, "inner")); git(join(path, "inner"), "init", "-q"); writeFileSync(join(path, "inner", "f.txt"), "f\n"); } },
    { name: "on another branch", reason: /在分支 mine 上/, change: ({ path }) => git(path, "switch", "-qc", "mine") },
    { name: "its own branch renamed", reason: /已经不在了/, change: ({ path }) => git(path, "branch", "-qm", "mine") },
    { name: "an open conflict", reason: /没解决的冲突：a\.txt/, change: ({ root, path }) => {
      git(path, "commit", "-qam", "theirs"); writeFileSync(join(root, "a.txt"), "ours\n"); git(root, "commit", "-qam", "ours");
      assert.throws(() => git(path, "merge", "main"));
    } },
  ];
  for (const { name, reason, change, later } of cases) {
    const env = await run(change), { bot, manager, id, path, branch, root } = env;
    const seen = await readWorkReview(env.work(id));
    assert.match(seen.blocked ?? "", reason, name);
    assert.ok(seen.change.files >= 1, name);
    assert.match((await manager.diff(bot.id, id)).patch, /a\.txt/, name);
    await assert.rejects(manager.review(bot.id, id, "merge"), reason, name);
    await assert.rejects(manager.merge(bot.id, id, undefined, seen.version), reason, name);
    // What changed since is not what the user agreed to lose.
    (later ?? (() => writeFileSync(join(path, "a.txt"), "late\n")))(env);
    await assert.rejects(manager.discard(bot.id, id, undefined, seen.version), { status: 409 }, name);
    assert.ok(existsSync(path), name);
    await approve(manager, "discard", bot.id, id);
    assert.equal(env.work(id).delivery.state, "discarded", name);
    assert.equal(existsSync(path), false, name);
    assert.equal(git(root, "branch", "--list", branch), "", name);
  }
});

test("a change is merged as the user saw it, by nobody else at the same time, and an unused worktree goes after a day", async (t) => {
  const root = project({ repo: true }); let clock = Date.now();
  const { bot, manager, sessions, reports, start, work, sent } = setup(t, { grants: [grant(root)] }, { now: () => clock });
  const { id } = start(root), unused = start(root);
  await sent(0); await sent(1);
  writeFileSync(join(work(id).cwd, "a.txt"), "new\n");
  sessions[0].end(); sessions[1].end("nothing to do");
  await until(() => reports.length === 2, "reports");
  await assert.rejects(manager.merge(bot.id, id, 1), /又跑过一次/);
  const merging = manager.merge(bot.id, id, work(id).endedAt, await manager.review(bot.id,id));
  await assert.rejects(manager.message(bot.id, id, "one more thing", CHAT), /正在合并/);
  await assert.rejects(manager.discard(bot.id, id), /正在合并/);
  await merging;
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "new\n");
  assert.match(botReport([work(id)], []), /已经合并到 main/);

  const { path } = work(unused.id).worktree;
  clock += 23 * 3_600_000; manager.tick(); await pause(100);
  assert.ok(existsSync(path));
  clock += 2 * 3_600_000; manager.tick();
  await until(() => work(unused.id).delivery?.state === "discarded", "cleared away");
  assert.equal(existsSync(path), false);
});

test("after a refused merge the server brings the base in, and the session only resolves the files", async (t) => {
  const root = project({ repo: true }), { bot, manager, sessions, start, work, sent } = setup(t, root ? { grants: [grant(root)] } : {});
  const { id } = start(root);
  await sent(0);
  const { path } = work(id).worktree;
  writeFileSync(join(path, "a.txt"), "theirs\n"); writeFileSync(join(path, "new.txt"), "new\n");
  await assert.rejects(manager.message(bot.id, id, "x", CHAT, false, true), /还在运行/);
  sessions[0].end();
  await until(() => work(id).status === "done", "done");
  writeFileSync(join(root, "a.txt"), "mine\n"); writeFileSync(join(root, "b.txt"), "changed\n");
  git(root, "commit", "-qam", "meanwhile");
  await assert.rejects(approve(manager, "merge", bot.id, id), /a\.txt。让 Bot 先更新/);
  await manager.message(bot.id, id, "Resolve it", CHAT, false, true);
  await sent(0, 2);
  assert.match(sessions[0].sent[1], /合并进你的工作树[\s\S]*a\.txt[\s\S]*Resolve it/);
  assert.match(readFileSync(join(path, "a.txt"), "utf8"), /<<<<<<<[\s\S]*theirs[\s\S]*mine/);
  assert.equal(readFileSync(join(path, "b.txt"), "utf8"), "changed\n");
  sessions[0].end();
  await until(() => work(id).status === "done", "ended without resolving");
  await assert.rejects(approve(manager, "merge", bot.id, id), /还有冲突标记：a\.txt/);
  writeFileSync(join(path, "a.txt"), "mine\ntheirs\n");
  await manager.message(bot.id, id, "Again", CHAT);
  await sent(0, 3);
  sessions[0].end();
  await until(() => work(id).status === "done", "resolved");
  assert.deepEqual(work(id).change, { files: 2, added: 2, removed: 0 }, "only its own part counts");
  await approve(manager, "merge", bot.id, id);
  assert.deepEqual([readFileSync(join(root, "a.txt"), "utf8"), readFileSync(join(root, "new.txt"), "utf8"), git(root, "log", "--format=%s").split("\n").length], ["mine\ntheirs\n", "new\n", 3]);
});

test("a worktree that was only half made does not get in the way", async (t) => {
  const root = project({ repo: true }), { createBotWorktree } = await jiti.import("./bot-git.ts");
  git(root, "branch", "bot/w-early"); mkdirSync(join(`${root}-worktrees`, "bot-w-early"), { recursive: true });
  t.after(() => rmSync(`${root}-worktrees`, { recursive: true, force: true }));
  assert.ok(existsSync((await createBotWorktree(root, "w-early")).cwd));
  git(root, "worktree", "add", "-q", "-b", "bot/w-half", join(`${root}-worktrees`, "bot-w-half"));
  git(root, "worktree", "lock", join(`${root}-worktrees`, "bot-w-half"));
  assert.ok(existsSync((await createBotWorktree(root, "w-half")).cwd));
});

test("one damaged file neither stops the other Bots nor is lost", async (t) => {
  const root = project();
  const { manager, start, sent } = setup(t, { grants: [grant(root, "read")] });
  const broken = store.createBot({ name: "Broken" }), folder = join(process.env.TIANFORGE_BOTS_DIR, broken.id);
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(join(folder, "work.json"), ""); writeFileSync(join(process.env.TIANFORGE_BOTS_DIR, "order.json"), "{");
  start(root, { access: "read" });
  await sent(0);
  manager.tick();
  assert.deepEqual(store.readWorks(broken.id), []); assert.ok(readdirSync(folder).some((name) => name.startsWith("work.damaged-")));
});

test("allowing a project again keeps its commands, and never takes access away", (t) => {
  const root = project();
  const { bot } = setup(t, { grants: [grant(root, "read", false, { label: "Shop", checks: ["npm test"] })] });
  const [raised] = store.addGrant(bot.id, { projectRoot: root, label: "x", access: "write", worktree: true }).grants;
  assert.deepEqual([raised.label, raised.access, raised.worktree, raised.checks], ["Shop", "write", false, ["npm test"]]);
  assert.equal(store.addGrant(bot.id, { projectRoot: root, label: "x", access: "read", worktree: true }).grants[0].access, "write");
});

test("the sessions of work are known as the Bot's, also when its name changes or it is gone; one the user lent is not", async (t) => {
  const { withBot } = createRequire(import.meta.url)("../server/bot-session-index.cjs");
  const { bot, start, sent, sessions, work } = setup(t), root = project();
  store.updateBot(bot.id, null, { grants: [grant(root, "read")] });
  const { id } = start(root, { access: "read" });
  await sent(0);
  const own = { id: work(id).sessionId, title: "x" };
  assert.deepEqual(withBot(own).bot, { id: bot.id, name: "Test Bot" });
  assert.deepEqual(withBot({ id: "of-the-user" }), { id: "of-the-user" });
  store.addWork({ ...work(id), id: "w-0000000b", sessionId: "lent", adopted: true });
  store.patchWork(bot.id, "w-0000000b", { sessionId: "lent", status: "done" });
  assert.equal(withBot({ id: "lent" }).bot, undefined);
  store.updateBot(bot.id, null, { name: "Renamed" });
  assert.equal(withBot(own).bot.name, "Renamed");
  sessions[0].end("ok");
  await until(() => work(id).status === "done", "done");
  store.deleteBot(bot.id);
  assert.equal(withBot(own).bot.name, "Renamed");
});

test("private viewer, queued messages and delayed takeover keep the same checkout and invalidate follow-ups", async t => {
  const root = project({repo: true});
  const {bot, manager, sessions, start, sent, work, reports} = setup(t, {grants:[grant(root)]});
  const {id} = start(root);
  await sent(0);
  const before = work(id);
  manager.visibility(bot.id, id, true);
  assert.ok(store.sessionIndex().hidden(before.sessionId));
  writeFileSync(join(before.cwd, "mine.txt"), "keep");
  await manager.message(bot.id, id, "queued", CHAT);
  await manager.takeover(bot.id, id, false);
  assert.equal(work(id).takeover, "waiting");
  assert.equal(work(id).inbox, undefined);
  await assert.rejects(manager.message(bot.id, id, "more", CHAT), /接管/);
  sessions[0].end();
  assert.equal(work(id).takeover, "user");
  assert.equal(store.sessionIndex().hidden(before.sessionId), false);
  assert.equal(store.sessionIndex().taken(before.sessionId), true);
  assert.equal(work(id).sessionId, before.sessionId);
  assert.equal(work(id).worktree.branch, before.worktree.branch);
  assert.equal(readFileSync(join(before.cwd,"mine.txt"),"utf8"),"keep");
  assert.equal(sessions[0].sent.length, 1);
  assert.equal(reports.length, 0);
  manager.recover();
  assert.equal(work(id).takeover, "user");
  assert.throws(() => start(root,{session:{id: before.sessionId,cwd:before.cwd}}), /接管/);
});

test("explicit takeover stops once, ignores stale answers, and survives restart during a pending transfer", async t => {
  const root = project();
  const {bot, manager, sessions, start, sent, work, deps} = setup(t, {grants:[grant(root)]});
  const {id} = start(root);
  await sent(0);
  sessions[0].emit({type:"asking",ask:{id:"old",text:"Confirm",answerable:true}});
  await manager.takeover(bot.id, id, true);
  assert.equal(sessions[0].stops,1);
  await assert.rejects(manager.answer(bot.id, id, "old", true));
  assert.equal(work(id).takeover,"user");
  const second = start(root);
  await sent(1);
  await manager.takeover(bot.id,second.id,false);
  manager.close();
  const restarted = createBotWorkManager(deps);
  restarted.recover();
  assert.equal(work(second.id).takeover,"user");
  assert.equal(work(second.id).reportPending,undefined);
  restarted.close();
});

test("only explicit work rules and exact ordinary answers reach a worker, stale replies fail", async t => {
  const root = project();
  const role = ["# Private","Do not share","## Work Rules","Use pnpm","## Coding Rules","Run tests","## Work Answers","- Output language? => Chinese","- Approve plan? => yes","## Memory","Private note"].join("\n");
  const {bot, manager, sessions, start, sent, asked, work} = setup(t,{grants:[grant(root)],role});
  const {id} = start(root);
  await sent(0);
  const [session] = sessions;
  assert.match(session.sent[0],/Use pnpm\nRun tests/);
  assert.doesNotMatch(session.sent[0],/Private note|Do not share|Chinese/);
  const answers = [];
  session.reply = async (key, value) => { answers.push([key,value]); session.emit({type:"asking",ask:null}); };
  const question = (key,text) => session.emit({type:"asking",ask:{id:key,text,question:true,answerable:false}});
  question("q","Output language?");
  assert.deepEqual(answers,[["q","Chinese"]]);
  assert.equal(work(id).status,"running");
  question("plan","Approve plan?");
  assert.equal(asked.length,1);
  await manager.reply(bot.id,id,"plan","No");
  await assert.rejects(manager.reply(bot.id,id,"plan","Again"));
  assert.equal(answers.length,2);
  session.end();
  await until(()=>work(id).status==="done","answered");
});

test("a subproject review includes changes elsewhere on the same task branch", async t => {
  const root = project({ repo: true }), sub = join(root, "client");
  mkdirSync(sub);
  writeFileSync(join(sub, "index.txt"), "before");
  git(root, "add", "."); git(root, "commit", "-qm", "client");
  const { bot, sent, start, manager, work } = setup(t, { grants: [grant(sub)] });
  const { id } = start(sub);
  await sent(0);
  const { worktree, cwd } = work(id);
  writeFileSync(join(worktree.path, "a.txt"), "outside");
  git(worktree.path, "commit", "-qam", "shared");
  writeFileSync(join(cwd, "index.txt"), "inside");
  writeFileSync(join(cwd, "测试.txt"), "new");
  const { patch } = await manager.diff(bot.id, id);
  assert.match(patch, /\+outside/);
  assert.match(patch, /\+inside/);
  assert.match(patch, /client\/测试.txt/);
});

test("review patches stay on the task branch, include untracked files and reject removed checkouts", async t => {
  const { botDiff } = await jiti.import("./bot-git.ts");
  const root = project({repo:true});
  const {bot, manager, sessions, start, sent, work} = setup(t,{grants:[grant(root)]});
  const first = start(root), second = start(root);
  await sent(1);
  for (const item of [first, second]) {
    const cwd = work(item.id).cwd;
    writeFileSync(join(cwd,"a.txt"), item.id);
    writeFileSync(join(cwd,"new.txt"),"new-"+item.id);
  }
  const diff = await botDiff(work(first.id));
  assert.ok(diff.patch.includes("new-"+first.id));
  assert.ok(!diff.patch.includes(second.id));
  assert.equal(diff.base, work(first.id).worktree.base);
  for (const session of sessions) session.end();
  await until(()=>work(first.id).status==="done","diff ready");
  await approve(manager, "discard", bot.id, first.id);
  await assert.rejects(botDiff(work(first.id)), /removed/);
});

test("zero-file reports never authorize deleting later edits, even if the size stays the same", async t => {
  const {readWorkReview} = await jiti.import("./bot-work.ts");
  const root = project({repo:true});
  const {bot, manager, start, sent, sessions, work} = setup(t,{grants:[grant(root)]});
  const {id} = start(root);
  await sent(0);
  sessions[0].end();
  await until(()=>work(id).status==="done","finished without changes");
  assert.equal(work(id).change.files,0);
  const empty = await readWorkReview(work(id));
  const file = join(work(id).cwd,"late.txt");
  writeFileSync(file,"a\n");
  const first = await readWorkReview(work(id));
  assert.deepEqual(first.change,{files:1,added:1,removed:0});
  assert.notEqual(first.version,empty.version);
  await assert.rejects(manager.discard(bot.id,id,undefined,empty.version), {status:409});
  await assert.rejects(manager.discard(bot.id,id), {status:409});
  writeFileSync(file,"b\n");
  await assert.rejects(manager.discard(bot.id,id,undefined,first.version), {status:409});
  assert.equal(readFileSync(file,"utf8"),"b\n");
  const latest = await manager.diff(bot.id,id);
  assert.match(latest.patch,/\+b/);
  assert.equal(latest.version,await manager.review(bot.id,id));
  await manager.discard(bot.id,id,undefined,latest.version);
  assert.ok(!existsSync(file));
});

test("a large preview is bounded but approval covers bytes beyond it and binary files", async t => {
  const root = project({repo:true});
  const {bot, manager, start, sent, sessions, work} = setup(t,{grants:[grant(root)]});
  const {id} = start(root);
  await sent(0);
  const cwd = work(id).cwd, file = join(cwd,"a.txt");
  const large = "a".repeat(17*1024*1024);
  writeFileSync(file,large+"b");
  writeFileSync(join(cwd,"binary.dat"),Buffer.from([0,1]));
  sessions[0].end();
  await until(()=>work(id).status==="done","large task");
  const diff = await manager.diff(bot.id,id);
  assert.equal(diff.patch.length,500000);
  assert.equal(diff.truncated,true);
  assert.equal(diff.change.files,2);
  writeFileSync(file,large+"c");
  await assert.rejects(manager.merge(bot.id,id,undefined,diff.version),{status:409});
  const next = await manager.review(bot.id,id);
  writeFileSync(join(cwd,"binary.dat"),Buffer.from([0,2]));
  await assert.rejects(manager.discard(bot.id,id,undefined,next),{status:409});
  await approve(manager,"merge",bot.id,id);
  assert.equal(readFileSync(join(root,"a.txt"),"utf8"),large+"c");
  assert.deepEqual(readFileSync(join(root,"binary.dat")),Buffer.from([0,2]));
});

test("a changed target invalidates approval and a concurrent write during fast-forward survives cleanup", async t => {
  const root = project({repo:true});
  const {bot, manager, start, sent, sessions, work} = setup(t,{grants:[grant(root)]});
  const {id} = start(root);
  await sent(0);
  const cwd = work(id).cwd;
  writeFileSync(join(cwd,"a.txt"),"approved\n");
  sessions[0].end();
  await until(()=>work(id).status==="done","ready");
  const seen = await manager.review(bot.id,id);
  git(root,"commit","--allow-empty","-qm","new target");
  await assert.rejects(manager.merge(bot.id,id,undefined,seen),{status:409});
  assert.equal(git(root,"show","HEAD:a.txt"),"one");
  const hooks = join(root,".git","hooks");
  git(root,"config","core.hooksPath",hooks);
  writeFileSync(join(hooks,"post-merge"),'#!/bin/sh\necho late > "' + join(cwd,"a.txt") + '"\n',{mode:0o700});
  await approve(manager,"merge",bot.id,id);
  assert.equal(work(id).delivery.retained,true);
  assert.equal(git(root,"show","HEAD:a.txt"),"approved");
  assert.equal(readFileSync(join(cwd,"a.txt"),"utf8"),"late\n");
  assert.equal(git(cwd,"diff","--cached"),"");
});

test("approval preserves the real index and protects a staged draft without blocking unrelated edits", async t => {
  const root = project({repo:true});
  const {bot,manager,start,sent,work,sessions} = setup(t,{grants:[grant(root)]});
  const {id} = start(root);
  await sent(0);
  const cwd = work(id).cwd;
  writeFileSync(join(cwd,"a.txt"),"staged\n");
  git(cwd,"add","a.txt");
  writeFileSync(join(cwd,"a.txt"),"one\n");
  sessions[0].end();
  await until(()=>work(id).status==="done","finished");
  const review = await manager.diff(bot.id,id);
  assert.equal(review.stagedOnly,true);
  await assert.rejects(manager.review(bot.id,id,"merge"), /a\.txt/);
  assert.equal(await manager.review(bot.id,id,"discard"),review.version);
  await assert.rejects(manager.merge(bot.id,id,undefined,review.version),{status:409});
  assert.equal(git(cwd,"show",":a.txt"),"staged");
  writeFileSync(join(cwd,"a.txt"),"staged\n");
  writeFileSync(join(cwd,"b.txt"),"unstaged\n");
  assert.equal((await manager.diff(bot.id,id)).stagedOnly,false);
  await approve(manager,"merge",bot.id,id);
  assert.equal(git(root,"show","HEAD:a.txt"),"staged");
  assert.equal(git(root,"show","HEAD:b.txt"),"unstaged");
});

test("a staged rename followed by edits goes back to the Bot before it asks for approval", async t => {
  const root = project({repo:true});
  const {bot,manager,start,sent,work,sessions} = setup(t,{grants:[grant(root)]});
  const {id} = start(root);
  await sent(0);
  const cwd = work(id).cwd;
  git(cwd,"mv","a.txt","new name.txt");
  writeFileSync(join(cwd,"new name.txt"),"edited\n");
  sessions[0].end();
  await until(()=>work(id).status==="done","finished");
  await assert.rejects(manager.review(bot.id,id,"merge"), /new name\.txt/);
  const review = await manager.diff(bot.id,id);
  assert.deepEqual(review.stagedFiles, ["new name.txt"]);
  assert.equal(await manager.review(bot.id,id,"discard"),review.version);
  assert.equal(git(cwd,"show",":new name.txt"),"one");
  assert.equal(readFileSync(join(cwd,"new name.txt"),"utf8"),"edited\n");
  git(cwd,"add","new name.txt");
  const version = await manager.review(bot.id,id,"merge");
  assert.notEqual(version,review.version);
  await assert.rejects(manager.merge(bot.id,id,undefined,review.version), {status:409});
  await manager.merge(bot.id,id,undefined,version);
  assert.equal(git(root,"show","HEAD:new name.txt"),"edited");
});

test("requesting changes rechecks the worktree, reuses the worker and invalidates the old delivery", async t => {
  const root = project({ repo: true });
  const { bot, manager, start, sent, work, sessions } = setup(t, { grants: [grant(root)] });
  const { id } = start(root);
  await sent(0);
  const file = join(work(id).cwd, "a.txt");
  writeFileSync(file, "draft\n");
  sessions[0].end();
  await until(() => work(id).status === "done", "draft done");
  const { endedAt, cwd, sessionId } = work(id);
  const before = await manager.review(bot.id, id);
  const ask = version => manager.rework(bot.id, id, "a.txt:1\nUse Decimal", endedAt, version);
  writeFileSync(file, "changed\n");
  await assert.rejects(ask(before), /current changes/);
  const version = await manager.review(bot.id, id);
  await assert.rejects(manager.rework(bot.id, id, "edit", endedAt - 1, version));
  assert.equal(sessions[0].sent.length, 1);
  const results = await Promise.allSettled([ask(version), ask(version)]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  await sent(0, 2);
  assert.equal(work(id).sessionId, sessionId);
  assert.equal(work(id).cwd, cwd);
  assert.match(sessions[0].sent[1], /a.txt:1\nUse Decimal/);
  assert.equal(work(id).checks, undefined);
  await assert.rejects(manager.merge(bot.id, id, endedAt, version));
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "one\n");
  writeFileSync(join(cwd, "b.txt"), "revision\n");
  sessions[0].end();
  await until(() => work(id).status === "done", "edits done");
  assert.deepEqual((await manager.diff(bot.id, id)).changes, [false, true]);
  await assert.rejects(ask(version));
  await approve(manager, "discard", bot.id, id);
});

test("all prerequisites must succeed, even when a later one fails before an earlier one ends", async t => {
  const root = project();
  const { start, work, sessions, sent, manager } = setup(t, { grants: [grant(root)] });
  const read = after => start(root, { access: "read", after });
  const a = read(), b = read(), blocked = read([a.id, b.id, b.id]);
  assert.deepEqual(blocked.after, [a.id, b.id]);
  assert.throws(() => read(["missing"]));
  assert.throws(() => read([]));
  await sent(1);
  sessions[1].end("", "failed", "check");
  await until(() => work(blocked.id).status === "failed", "fail fast");
  assert.equal(sessions.length, 2);
  const c = read(), ready = read([a.id, c.id]);
  await sent(2);
  sessions[2].end();
  await until(() => work(c.id).status === "done", "c finished");
  await manager.idle();
  assert.equal(work(ready.id).status, "queued");
  sessions[0].end();
  await sent(3);
  sessions[3].end();
  await until(() => work(ready.id).status === "done", "dependent finished");
});

test("pause persists across recovery, drops old questions, resumes and switches engine on the same checkout",async t=>{
  const {controlStamp}=await jiti.import("./bot-types.ts");
  const root=project({repo:true});
  const {bot,manager,sessions,start,work,sent,deps}=setup(t,{grants:[grant(root)]});
  const {id}=start(root,{goal:"Release"});
  await sent(0);
  const current=()=>work(id);
  const {cwd,sessionId}=current();
  writeFileSync(join(cwd,"b.txt"),"local edits");
  sessions[0].emit({type:"asking",ask:{id:"old",text:"edit?",answerable:true}});
  await until(()=>current().status==="waiting_user","permission");
  const first=controlStamp(current());
  await manager.control(bot.id,id,"pause",first);
  assert.ok(current().pausedAt);
  assert.equal(current().ask,undefined);
  await assert.rejects(manager.answer(bot.id,id,"old",true));
  manager.close();
  const next=createBotWorkManager(deps);
  t.after(()=>next.close());
  next.recover();
  await next.pump();
  assert.equal(sessions[0].sent.length,1);
  await assert.rejects(next.control(bot.id,id,"resume",first));
  await next.control(bot.id,id,"resume",controlStamp(current()));
  await sent(0,2);
  assert.equal(current().sessionId,sessionId);
  await next.control(bot.id,id,"pause",controlStamp(current()));
  const token=controlStamp(current());
  await next.control(bot.id,id,"switch",token,"codex");
  await sent(1);
  await assert.rejects(next.control(bot.id,id,"switch",token,"claude"));
  assert.equal(current().cwd,cwd);
  assert.equal(current().previousSessions[0].id,sessionId);
  assert.equal(current().engine,"codex");
  assert.equal(readFileSync(join(cwd,"b.txt"),"utf8"),"local edits");
  sessions[1].end("ok");
  await until(()=>current().status==="done","finished");
});

test("revision delta includes removed files and evidence survives merge but not grant revocation",async t=>{
  const {attachEvidence,evidenceFile,evidenceList}=await jiti.import("./bot-evidence.ts");
  const {readWorkDiff}=await jiti.import("./bot-work.ts");
  const root=project({repo:true});
  const {bot,manager,sessions,start,work,sent}=setup(t,{grants:[grant(root,"write",true,{checks:["echo tested"]})]});
  const {id}=start(root);
  await sent(0);
  const cwd=work(id).cwd;
  writeFileSync(join(cwd,"b.txt"),"first\n");
  sessions[0].end();
  await until(()=>work(id).status==="done","review");
  const old=work(id), version=await manager.review(bot.id,id);
  const evidence = await jiti.import("../app/api/bots/evidence/route.ts");
  const upload = (rev,origin="https://example.com")=>evidence.POST(new Request("https://example.com/api/bots/evidence?"+new URLSearchParams({id:bot.id,work:id,version:rev,name:"trace.log"}),
    {method:"POST",headers:{origin,"x-bot-evidence":"1"},body:"trace"}));
  assert.equal((await upload(version,"https://other.example.com")).status,403);
  assert.equal((await upload("wrong")).status,409);
  assert.equal(evidenceList(old)[0].checks[0].output,"tested");
  assert.equal(old.checks[0].output,undefined);
  const entry=attachEvidence(old,version,"request.json",Buffer.from('{"ok":true}'))[0].files[0];
  assert.throws(()=>attachEvidence(old,version,"../../bad.txt",Buffer.from("bad")));
  assert.throws(()=>attachEvidence(old,version,"bad.png",Buffer.from("html")));
  assert.equal((await upload(version)).status,200);
  assert.equal(evidenceList(old).length,1);
  assert.equal(evidenceList(old)[0].version,version);
  assert.equal(evidenceList(old)[0].files.length,2);
  await manager.rework(bot.id,id,"remove b",old.endedAt,version);
  assert.throws(()=>attachEvidence(old,version,"stale.txt",Buffer.from("stale")),e=>e.status===409);
  await sent(0,2);
  rmSync(join(cwd,"b.txt"));writeFileSync(join(cwd,"a.txt"),"new\n");
  sessions[0].end();
  await until(()=>work(id).status==="done","second");
  const diff=await readWorkDiff(work(id),undefined,true);
  assert.match(diff.patch,/deleted file mode/);
  assert.match(diff.patch,/-first/);
  await manager.merge(bot.id,id,work(id).endedAt,diff.version);
  assert.equal(evidenceList(work(id)).filter(row=>row.checks).length,2);
  assert.equal(evidenceFile(work(id),entry.id).bytes.toString(),'{"ok":true}');
  store.updateBot(bot.id,null,{grants:[]});
  assert.throws(()=>evidenceFile(work(id),entry.id),e=>e.status===403);
});

test("a busy worker gets a progress review even across turns, without resetting its dispatch clock or spamming the owner", async (t) => {
  const root = project(), minute = 60_000;
  let clock = Date.now();
  const { bot, manager, start, work, sessions, reports, sent } = setup(t, {
    grants: [grant(root, "read")], limits: { quietMinutes: 60, reviewMinutes: 10 }
  }, { now: () => clock });
  assert.throws(() => start(root, { access: "read", expectedMinutes: 0 }), /estimate/);
  const { id } = start(root, { access: "read", expectedMinutes: 5 });
  await sent(0);
  const advance = (n) => { clock += n * minute; sessions[0].emit({type:"activity"}); manager.tick(); };
  advance(4);
  assert.equal(reports.length, 0);
  await manager.message(bot.id,id,"Also verify", { id:"chat",engine:"pi" });
  sessions[0].end("partial");
  await sent(0,2);
  advance(1);
  const first = work(id);
  assert.equal(first.inspection.elapsedMinutes,5);
  assert.equal(first.runAt,clock-minute);
  assert.equal(reports.length,1);
  const note = botReport([first],[]);
  assert.match(note,/bot_sessions/);
  assert.match(note,/核查/);
  const {botMessage}=await jiti.import("./bot-types.ts");
  assert.equal(botMessage(note).label,"Progress check");
  assert.match(botMessage(note).lines[0],/No delivery after 5 min/);
  assert.doesNotMatch(note,/所有活都结束了|partial/);
  advance(9);
  assert.equal(work(id).reportPending,true);
  assert.equal(reports.length,1);
  store.patchWork(bot.id,id,{reportPending:undefined});
  sessions[0].emit({type:"asking",ask:{id:"guard",text:"Permission",answerable:true}});
  advance(90);
  assert.equal(reports.length,1);
  sessions[0].emit({type:"asking",ask:null});
  advance(1);
  assert.equal(reports.length,2);
  assert.equal(work(id).inspection.elapsedMinutes,15);
  assert.equal(sessions[0].stops,0);
  sessions[0].end("Verified");
  await until(()=>work(id).status==="done","review finished");
  assert.equal(reports.length,3);
  assert.match(botReport([work(id)],[]),/复盘.*bot_memory\(action=save\)/);
  assert.doesNotMatch(botReport([work(id)],[]),/propose=true/);
  await manager.message(bot.id,id,"Next revision",{id:"chat",engine:"pi"});
  await sent(0,3);
  advance(1);
  assert.equal(work(id).inspection,undefined);
  assert.equal(reports.length,3);
});

test("progress signals retain outcomes, never arguments, results or assistant prose across engines", async () => {
  const { toolSignals } = await jiti.import("./bot-engines.ts");
  const secret = "example-credential";
  assert.deepEqual(toolSignals("pi", { type:"tool_execution_end", toolCallId:"a", toolName:"bash", isError:true, result:secret }),
    [{ id:"a", name:"bash", state:"failed" }]);
  assert.deepEqual(toolSignals("claude", {type:"assistant",message:{content:[{type:"text",text:secret},{type:"tool_use",id:"b",name:"Read",input:secret}]}}),
    [{ id:"b", name:"Read", state:"running" }]);
  assert.deepEqual(toolSignals("claude",{type:"user",message:{content:[{type:"tool_result",tool_use_id:"b",content:secret}]}}),
    [{ id:"b", state:"ok" }]);
  const codex = item => toolSignals("codex",{method:"item/completed",params:{item:{id:"c",command:secret,...item}}});
  assert.deepEqual(codex({type:"commandExecution",exitCode:1,status:"completed"}),[{id:"c",name:"commandExecution",state:"failed"}]);
  assert.deepEqual(codex({type:"agentMessage",text:secret}),[]);
});

test("the countdown uses the same deadline as the scheduler and only the matching wake shows as inspecting",async()=>{
  const {progressSchedule,DEFAULT_BOT_LIMITS}=await jiti.import("./bot-types.ts");
  const {trackBotReports,visibleWork}=await jiti.import("./bot-triage.ts");
  const work={id:"a",chatId:"main",status:"running",runAt:30_000,watchFrom:10_000,expectedMinutes:8};
  assert.equal(progressSchedule(work,DEFAULT_BOT_LIMITS).due,490_000);
  assert.equal(progressSchedule(work,{...DEFAULT_BOT_LIMITS,maxMinutes:10}).due,310_000);
  work.inspection={at:490_000,elapsedMinutes:8};
  work.reportPending=true;
  assert.equal(progressSchedule(work,DEFAULT_BOT_LIMITS).due,2_290_000);
  const active=(w=work,paused=false)=>visibleWork([w],paused)[0].inspecting;
  assert.equal(active(),undefined);
  const release=trackBotReports([{taskId:"a",sessionId:"main",reasons:["inspection 490000"]}],()=>{});
  try {
    assert.equal(active(),true);
    assert.equal(active(work,true),undefined);
    assert.equal(active({...work,inspection:{at:2}}),undefined);
    assert.equal(active({...work,chatId:"other"}),undefined);
    assert.equal(active({...work,status:"done"}),undefined);
  } finally { release(); }
  assert.equal(active(),undefined);
});

test("a rejected pause or a pending interrupt keeps the checkout locked until idle", async t => {
  const root = project(), {bot,manager,sessions,start,work,sent} = setup(t,{grants:[grant(root,"write",false)]});
  const {controlStamp} = await jiti.import("./bot-types.ts");
  const {id} = start(root);
  await sent(0);
  const suspend = () => manager.control(bot.id,id,"pause",controlStamp(work(id)));
  sessions[0].stop = async () => { throw Error("failed to stop"); };
  await assert.rejects(suspend(), /failed to stop/);
  assert.equal(work(id).status,"running");
  start(root);
  await manager.idle();
  assert.equal(sessions.length,1);
  sessions[0].stop = async () => {};
  const pending = suspend();
  await pause(35);
  assert.equal(work(id).status,"running");
  sessions[0].end("partial","stopped");
  await pending;
  assert.ok(work(id).pausedAt);
  await sent(1);
});

test("withdrawn silence alerts preserve estimates and scheduled review cadence", async t => {
  const root = project(), minute = 60_000;
  let clock = Date.now();
  const {bot,manager,sessions,start,work,sent,reports} = setup(t,{grants:[grant(root,"read")]},{now:()=>clock});
  const {id} = start(root,{access:"read",expectedMinutes:20});
  await sent(0);
  for (const minutes of [20,30]) {
    clock += 15*minute;
    manager.tick();
    assert.equal(work(id).inspection.reason,"silent");
    sessions[0].emit({type:"activity"});
    assert.equal(work(id).reportPending,undefined);
    clock += (minutes-15)*minute;
    sessions[0].emit({type:"activity"});
    manager.tick();
    assert.equal(work(id).inspection.reason,"late");
    store.patchWork(bot.id,id,{reportPending:undefined});
  }
  assert.equal(reports.length,4);
});

test("a correction steers a running turn once and prompts an early follow-up", async t => {
  const root = project(), minute = 60_000;
  let clock = Date.now();
  const {controlStamp} = await jiti.import("./bot-types.ts");
  const {bot,manager,sessions,start,work,sent,reports} = setup(t,{grants:[grant(root,"read")]},{now:()=>clock});
  const {id} = start(root,{access:"read",expectedMinutes:10});
  await sent(0);
  const steered = [];
  sessions[0].steer = async message => { steered.push(message); };
  const advance = n => {clock += n*minute; sessions[0].emit({type:"activity"}); manager.tick();};
  advance(10);
  const correct = () => manager.message(bot.id,id,"Inspect the log",{id:"chat",engine:"pi"},false,false,controlStamp(work(id)));
  await correct();
  assert.equal(work(id).inbox,undefined);
  assert.match(steered[0], /Inspect the log/);
  store.patchWork(bot.id,id,{reportPending:undefined});
  advance(4);
  assert.equal(reports.length,1);
  advance(1);
  assert.equal(reports.length,2);
  await assert.rejects(correct(), /Already requested/);
  assert.equal(steered.length,1);
  store.patchWork(bot.id,id,{reportPending:undefined});
  advance(5);
  assert.equal(reports.length,2);
});

test("inspection history and retrospectives survive a resumed task and keep one row per review", async t => {
  const {evidenceList,recordReview} = await jiti.import("./bot-evidence.ts");
  const root = project(), {bot,manager,sessions,start,work,sent} = setup(t,{grants:[grant(root,"read")]});
  const {id} = start(root,{access:"read"});
  await sent(0);
  const at = Date.now()-100;
  recordReview(work(id),at,{finding:"Slow checks"});
  recordReview(work(id),at,{correction:"steered"});
  sessions[0].end("Finished");
  await until(()=>work(id).status==="done","task done");
  store.patchWork(bot.id,id,{assessment:{at:at+10,text:"Progress"},retrospective:{at:work(id).endedAt,text:"Check logs"}});
  await manager.message(bot.id,id,"Try again",CHAT);
  await sent(0,2);
  assert.equal(work(id).assessment,undefined);
  assert.equal(work(id).retrospective,undefined);
  const rows = evidenceList(work(id));
  assert.deepEqual(rows.map(r=>r.retrospective ?? r.finding),["Check logs","Progress","Slow checks"]);
  assert.equal(rows[2].correction,"steered");
});

test("ledger rotation reclaims expired evidence and respects references and unreadable ledgers", async t => {
  const {pruneEvidence,evidenceFolder} = await jiti.import("./bot-evidence-files.ts");
  const {BOT_LIMITS} = await jiti.import("./bot-types.ts");
  const {bot} = setup(t);
  const dir=store.botDir(bot.id), ledger=join(dir,"work.json");
  const works=Array.from({length:BOT_LIMITS.works},(_,n)=>({id:"old"+n,botId:bot.id,status:"done"}));
  writeFileSync(ledger,JSON.stringify({works,rounds:{}}));
  for (const id of ["old0","old1","old2"]) {
    const folder=evidenceFolder(dir,id);
    mkdirSync(folder,{recursive:true});
    writeFileSync(join(folder,"attachment"),"proof");
  }
  store.addWork({id:"new",botId:bot.id,status:"running",retryOf:"old1"});
  store.addWork({id:"next",botId:bot.id,status:"running"});
  assert.equal(store.readWorks(bot.id)[0].id,"old2");
  assert.ok(existsSync(evidenceFolder(dir,"old0")));
  const saved=readFileSync(ledger);
  writeFileSync(ledger,"{}");
  pruneEvidence(dir);
  assert.ok(existsSync(evidenceFolder(dir,"old0")));
  writeFileSync(ledger,saved);
  pruneEvidence(dir);
  assert.equal(existsSync(evidenceFolder(dir,"old0")),false);
  assert.ok(existsSync(evidenceFolder(dir,"old1")));
  assert.ok(existsSync(evidenceFolder(dir,"old2")));
});

test("a pending silence wake covers the scheduled deadline without losing its stamp or waking twice", async t => {
  const root = project(), minute = 60_000;
  let clock = Date.now();
  const {manager,sessions,start,work,sent,reports} = setup(t,{grants:[grant(root,"read")]},{now:()=>clock});
  const {id} = start(root,{access:"read",expectedMinutes:20});
  await sent(0);
  clock += 15*minute;
  manager.tick();
  const stamp = work(id).inspection.at;
  clock += 5*minute;
  manager.tick();
  sessions[0].emit({type:"activity"});
  assert.equal(work(id).reportPending,true);
  assert.equal(work(id).inspection.at,stamp);
  assert.equal(work(id).inspection.scheduledMinutes,20);
  assert.equal(reports.length,1);
});

test("pausing a check holds the writer slot until the verification process exits", async t => {
  const {controlStamp} = await jiti.import("./bot-types.ts");
  const root = project({repo:true});
  let finishCheck, aborted=false;
  const {manager,bot,start,work,sessions,sent} = setup(t,{grants:[grant(root,"write",false,{checks:["verify"]})]},{
    checks: async (_commands,_cwd,signal) => new Promise(resolve=>{
      finishCheck=()=>resolve([]);
      signal.addEventListener("abort",()=>{aborted=true;});
    })
  });
  const {id}=start(root);
  await sent(0);
  sessions[0].end();
  await until(()=>finishCheck,"checking");
  const paused=manager.control(bot.id,id,"pause",controlStamp(work(id)));
  assert.equal(aborted,true);
  assert.equal(work(id).status,"checking");
  start(root);
  await manager.idle();
  assert.equal(sessions.length,1);
  finishCheck();
  await paused;
  assert.ok(work(id).pausedAt);
  await sent(1);
});

test("a successful worker saves undoable evidence in its own project without leaking it into the final report", async t => {
  const root = project();
  const {bot,start,work,sessions,sent} = setup(t,{grants:[grant(root,"read")]});
  const {memoryProposals,undoRevision,sharedNotes,memoryChanges} = await jiti.import("./bot-memory.ts");
  const {id}=start(root,{access:"read"});
  await sent(0);
  assert.match(sessions[0].sent[0],/TIANFORGE_MEMORY/);
  sessions[0].end("All checks passed\nTIANFORGE_MEMORY "+JSON.stringify({scope:"project",title:"Run tests",summary:"Test entry",body:"Run the checks",evidence:"Test passed"}));
  await until(()=>work(id).status==="done","complete");
  assert.equal(work(id).result,"All checks passed");
  assert.deepEqual(memoryProposals(bot.id),[]);
  const [change]=memoryChanges(bot.id);
  assert.equal(change.session,"chat");
  assert.equal(change.pending,false);
  const [note]=sharedNotes(bot.id,root);
  assert.equal(note.source.workId,id);
  assert.match(note.body,/Test passed/);
  undoRevision(bot.id,change.key);
  assert.deepEqual(sharedNotes(bot.id,root),[]);
});

test("native questions expire at restart and are requested anew only after resume",async t=>{
  const {controlStamp}=await jiti.import("./bot-types.ts");
  const root=project();
  const {bot,manager,deps,sessions,start,sent,work}=setup(t,{grants:[grant(root,"read")]});
  const {id}=start(root,{access:"read"});
  await sent(0);
  sessions[0].emit({type:"asking",ask:{id:"expired",question:true,answerable:true,text:"Old prompt"}});
  manager.close();
  sessions.length=0; // A restart drops live process handles, never the session ID.
  const next=createBotWorkManager(deps);
  t.after(()=>next.close());
  next.recover();
  await until(()=>work(id).status==="interrupted","interrupted");
  assert.equal(work(id).interruptedRequest,"question");
  assert.equal(work(id).ask,undefined);
  await assert.rejects(next.reply(bot.id,id,"expired","yes"));
  await next.control(bot.id,id,"resume",controlStamp(work(id)));
  await sent(0);
  assert.match(sessions[0].sent[0],/重新提问/);
  assert.equal(work(id).interruptedRequest,undefined);
  sessions[0].end();
  await until(()=>work(id).status==="done","finished");
});

test("full memory retains learning and schedules bounded consolidation even after restart",async t=>{
  const root=project();
  let now=Date.now();
  const {bot,manager,deps,sessions,start,work,sent,reports}=setup(t,{grants:[grant(root,"read")]},{now:()=>now});
  const {nextConsolidation}=await jiti.import("./bot-learning.ts");
  const {reviewQueue}=await jiti.import("./bot-memory.ts");
  const {BOT_LIMITS}=await jiti.import("./bot-types.ts");
  for(let i=0;i<BOT_LIMITS.memories;i++)
    writeFileSync(join(store.botDir(bot.id),"memory","m-"+i.toString(16).padStart(8,"0")+".md"),"# Entry "+i+"\n\nFact\n");
  const {id}=start(root,{access:"read"});
  await sent(0);
  sessions[0].end("Report\nTIANFORGE_MEMORY "+JSON.stringify({scope:"bot",title:"Review",body:"Check first",evidence:"Test passed"}));
  await until(()=>work(id).status==="done","done");
  assert.ok(reviewQueue(bot.id)[0].waitingForSpace);
  const delivered=()=>store.patchWork(bot.id,id,{memoryRetry:nextConsolidation(work(id),now),reportPending:undefined});
  delivered();
  manager.close();
  const next=createBotWorkManager(deps);
  t.after(()=>next.close());
  next.recover();
  next.tick();
  assert.equal(reports.length,1);
  now+=300000;
  next.tick(); next.tick();
  assert.equal(reports.length,2);
  delivered();
  now+=1800000;
  next.tick();
  assert.equal(reports.length,3);
  delivered();
  assert.equal(work(id).memoryRetry,undefined);
  assert.equal(sessions[0].sent.length,1);
  assert.equal(store.listMemories(bot.id).length,BOT_LIMITS.memories);
});

test("resume and queued followups recheck authorization at the actual send", async t => {
  const {controlStamp} = await jiti.import("./bot-types.ts");
  const root = project(), grants = [grant(root,"write",false)];
  const {bot,manager,deps,work,start,sent,sessions} = setup(t,{grants});
  const {id} = start(root);
  await sent(0);
  sessions[0].end("partial","interrupted");
  await until(()=>work(id).status==="interrupted","interrupted");
  const original = deps.open;
  deps.open = async (...args) => {
    const session = await original(...args);
    store.updateBot(bot.id,null,{grants:[]});
    return session;
  };
  await manager.control(bot.id,id,"resume",controlStamp(work(id)));
  await until(()=>work(id).status==="failed","resume refused");
  assert.equal(sessions[0].sent.length,1);
  assert.ok(work(id).inbox.length);
  deps.open = original;
  store.updateBot(bot.id,null,{grants});
  const next = start(root);
  await sent(1);
  await manager.message(bot.id,next.id,"queued",CHAT);
  store.updateBot(bot.id,null,{grants:[]});
  sessions[1].end();
  await until(()=>work(next.id).status==="failed","queued turn refused");
  assert.equal(sessions[1].sent.length,1);
  assert.match(work(next.id).inbox[0],/queued/);
});

test("Codex waits for background writers before checks and keeps its original deadline", async t => {
  let now = Date.now(), checks = 0;
  const root = project();
  const {manager,work,start,sent,sessions,reports} = setup(t,{
    grants:[grant(root,"write",false,{checks:["verify"]})],limits:{maxMinutes:60,quietMinutes:5}
  },{now:()=>now,checks:async()=>{ checks++; return [{command:"verify",ok:true}]; }});
  const {id} = start(root,{engine:"codex"});
  await sent(0);
  let count = 1;
  sessions[0].background = ()=>count;
  sessions[0].end("parent reply");
  manager.tick();
  assert.equal(work(id).status,"running");
  assert.equal(work(id).backgroundAgents,1);
  assert.equal(checks,0);
  assert.equal(reports.length,0);
  count = 0;
  manager.tick();
  await until(()=>work(id).status==="done","children settled");
  assert.equal(work(id).result,"parent reply");
  assert.equal(checks,1);
  const late = start(root,{engine:"codex"});
  await sent(1);
  count = 1;
  sessions[1].background = ()=>count;
  sessions[1].busy = ()=>!!count;
  sessions[1].stop = async()=>{count=0;};
  sessions[1].end();
  now+=61*60_000;
  manager.tick();
  await until(()=>work(late.id).status==="failed","child timed out");
  assert.equal(count,0);
  assert.equal(checks,1);
});

test("typed task errors and legacy diagnostics use the UI locale, with no raw prompt suffix", async () => {
  const {workErrorText}=await jiti.import("./bot-work-error.ts");
  const require=createRequire(import.meta.url);
  for (const language of ["en","zh","ja"]) {
    const labels=require("../server/locales/"+language+".json").botDesk;
    const workId="w-12345678";
    const old={error:"它要等的活 "+workId+" 没有完成"};
    const expected=labels.dependencyFailed.replace("{workId}",workId);
    assert.equal(workErrorText(old,labels),expected);
    assert.equal(workErrorText({error:"unrelated",issue:{code:"dependencyFailed",params:{workId}}},labels),expected);
    assert.equal(workErrorText({error:"运行超过 60 分钟的上限，已停止；会话还在，可以用 bot_send_work 让它继续"},labels),labels.timeoutError.replace("{minutes}","60"));
  }
});

test("one-time authorization ends with the task and cannot be reused by a followup", async t=>{
  const root=project();
  const {manager,bot,start,sent,sessions,work}=setup(t);
  const {id}=start(root,{access:"read",once:grant(root,"read")});
  await sent(0);
  sessions[0].end();
  await until(()=>work(id).status==="done","once completed");
  await assert.rejects(manager.message(bot.id,id,"more",CHAT),/One-time access ended/);
  assert.equal(sessions[0].sent.length,1);
});

test("task deadlines fire without a sweep, including approval waits, changing limits and shutdown", async t => {
  t.mock.timers.enable({apis:["Date","setTimeout"], now: 1700000000123});
  const {bot,manager,start,work,sessions,reports} = setup(t,{limits:{maxMinutes:4,reviewMinutes:1,quietMinutes:1}});
  t.after(() => manager.close());
  const {id} = start();
  await manager.idle();
  await new Promise(resolve => setImmediate(resolve));
  const session = sessions[0];
  assert.ok(session.running);
  const tick = ms => t.mock.timers.tick(ms);
  tick(20_000);
  session.emit({type:"asking",ask:{id:"ask",text:"Allow?",answerable:true}});
  tick(300_000);
  assert.equal(session.stops,0);
  assert.equal(reports.length,0);
  session.emit({type:"asking",ask:null});
  tick(39_999);
  assert.equal(reports.length,0);
  tick(1);
  assert.equal(reports.length,1);
  assert.equal(work(id).inspection.at,Date.now());
  manager.tick();
  assert.equal(reports.length,1);
  session.emit({type:"activity"});
  store.updateBot(bot.id,null,{limits:{maxMinutes:2}});
  await manager.pump();
  tick(59_999);
  assert.equal(session.stops,0);
  assert.equal(work(id).quietSince,undefined);
  tick(1);
  assert.equal(session.stops,1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(work(id).issue.code,"timeoutError");
  const next = start();
  await manager.idle();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(work(next.id).status,"running");
  manager.close();
  tick(300_000);
  assert.equal(sessions[1].stops,0);
});

test("question-relevant private memory survives the state budget without reviving stale facts",t=>{
  const {bot} = setup(t);
  const notes = Array.from({length:60},(_,i)=>({id:"m-"+i,title:"构建 "+i,body:"资料".repeat(60)}));
  const relevant = {id:"m-label",title:"测试发布标签",body:"Maple-2931"};
  const all = [...notes, {...relevant,id:"m-old",body:"STALE",check:{state:"stale"}}, relevant];
  assert.doesNotMatch(botStateNote(bot,[],all),/Maple/);
  const note = botStateNote(bot,[],all,[],[],"测试发布标签叫什么？不要翻阅历史会话。");
  assert.match(note,/Maple-2931/);
  assert.doesNotMatch(note,/STALE|叫什么/);
  assert.match(note,/长期记忆/);
});

test("activity moves only silence, and progress checks recur on their own deadlines", async t => {
  t.mock.timers.enable({ apis: ["Date","setTimeout"], now: 1700000000123 });
  const {bot,manager,start,work,sessions,reports} = setup(t,{limits:{maxMinutes:6,reviewMinutes:2,quietMinutes:1}});
  t.after(() => manager.close());
  const {id} = start();
  await manager.idle();
  await new Promise(resolve => setImmediate(resolve));
  const tick = ms => t.mock.timers.tick(ms);
  tick(25_000);
  sessions[0].emit({type:"activity"});
  tick(35_000);
  assert.equal(reports.length,0);
  tick(25_000);
  assert.equal(work(id).inspection.reason,"silent");
  tick(35_000);
  assert.equal(reports.length,1);
  assert.equal(work(id).inspection.reason,"late");
  manager.refreshDeadline(store.patchWork(bot.id,id,{reportPending:undefined}));
  tick(119_999);
  assert.equal(reports.length,1);
  tick(1);
  assert.equal(reports.length,2);
  assert.equal(work(id).inspection.count,2);
  sessions[0].end();
  await new Promise(resolve => setImmediate(resolve));
  tick(600_000);
  assert.equal(sessions[0].stops,0);
  assert.equal(work(id).status,"done");
});

test("rate limited work resumes at its stored deadline without waiting for maintenance", async t => {
  t.mock.timers.enable({ apis: ["Date","setTimeout"], now: 1700000000123 });
  const {manager,start,work,sessions} = setup(t);
  t.after(() => manager.close());
  const {id} = start();
  await manager.idle();
  await new Promise(resolve => setImmediate(resolve));
  sessions[0].end("","failed","Rate limit reached, try again in 3 seconds");
  await manager.idle();
  const wait = work(id).resumeAt - Date.now();
  assert.equal(wait,33_000);
  t.mock.timers.tick(wait-1);
  assert.equal(sessions[0].sent.length,1);
  t.mock.timers.tick(1);
  await manager.idle();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sessions.length,1);
  assert.equal(sessions[0].sent.length,2);
});

test("the preflight refuses a model mismatch before sending the task, and stop wins during inspection", async t => {
  const root = project({ repo: true });
  let sent = 0, ready;
  const requested = { provider: "first", modelId: "one" };
  const env = setup(t, { grants: [grant(root)] }, {
    preflight: async () => requested,
    open: async () => ({ id: "wrong", model: { provider: "second", modelId: "one" }, send: () => { sent++; } }),
  });
  const wrong = env.start(root, { model: requested, access: "read" });
  await until(() => env.work(wrong.id).status === "failed", "preflight mismatch");
  assert.equal(sent, 0);
  assert.equal(env.work(wrong.id).issue.code, "preflightMismatch");
  assert.equal(env.work(wrong.id).preflight, "failed");
  env.deps.preflight = () => new Promise(resolve => { ready = resolve; });
  const pending = env.start(root, { model: requested });
  await until(() => !!ready, "inspection in progress");
  await env.manager.stop(env.bot.id, pending.id);
  ready(requested);
  await pause(30);
  assert.equal(env.work(pending.id).status, "stopped");
  assert.equal(env.work(pending.id).worktree, undefined);
  assert.equal(sent, 0);
});

test("work that is stopped while it starts and then gets a message starts once", async t => {
  const root = project({ repo: true }), waiting = [];
  const env = setup(t, { grants: [grant(root)] }, { preflight: () => new Promise(resolve => waiting.push(resolve)) });
  const { id } = env.start(root);
  await until(() => waiting.length === 1, "first start");
  await env.manager.stop(env.bot.id, id);
  await env.manager.message(env.bot.id, id, "go on", CHAT);
  await until(() => env.work(id).status === "running", "second start");
  waiting[0]();
  await until(() => waiting.length === 2, "the second waits for the first");
  waiting[1]();
  await env.sent(0);
  assert.match(env.sessions[0].sent[0], /Do it[^]*go on/);
  await pause(50);
  assert.equal(env.sessions.length, 1);
  assert.equal(env.sessions[0].sent.length, 1);
  assert.equal(env.work(id).status, "running");
  env.sessions[0].end();
  await until(() => env.work(id).status === "done", "its end is heard");
});

test("preflight checks the configured executable without starting it", async t => {
  const { preflightWorker } = await jiti.import("./bot-preflight.ts");
  const root = project(), { bot } = setup(t, { grants: [grant(root)] });
  for (const [engine, file] of [["codex","codex-app-server"],["claude","claude-chat-runtime"]]) {
    const runtime = (await import("../server/agents/" + file + ".cjs")).default;
    const work = { engine, access: "read" };
    try {
      runtime.configure({ command: join(root, "missing-binary") });
      await assert.rejects(preflightWorker(bot, work, bot.grants[0], root), e => e.issue?.code === "preflightCli");
      runtime.configure({ command: process.execPath });
      await preflightWorker(bot, work, bot.grants[0], root);
      await assert.rejects(preflightWorker(bot, work, bot.grants[0], join(root, "missing")), e => e.issue?.code === "preflightDirectory");
    } finally { runtime.configure(null); }
  }
});

test("a delivery card survives a fresh process, never executes on recovery and only accepts its reviewed version once", async t => {
  const root = project({repo:true});
  const {bot,manager,start,sent,work,sessions,deps,reports} = setup(t,{grants:[grant(root)]});
  const {id} = start(root);
  await sent(0);
  const cwd = work(id).cwd;
  writeFileSync(join(cwd,"a.txt"),"new content\n");
  sessions[0].end();
  await until(()=>work(id).status==="done","finished");
  const request = {workId:id,action:"merge",summary:"Review A"};
  const card = await manager.requestDelivery(bot.id, CHAT, request);
  const version = work(id).pendingDelivery.delivery.version;
  const before = git(root,"rev-parse","HEAD");
  manager.close();
  const restored = execFileSync(process.execPath,["--input-type=module","-e",`
    import {createJiti} from "jiti";
    const jiti=createJiti(import.meta.url,{tsconfigPaths:true});
    const {botInboxQuestions,botQuestions}=await jiti.import("./lib/bot-agents.ts");
    const id=process.env.TEST_CHAT_BOT;
    console.log(JSON.stringify([botInboxQuestions(id)[0].id,botQuestions(id).length]));
  `],{encoding:"utf8",env:{...process.env,TEST_CHAT_BOT:bot.id},timeout:20000});
  assert.deepEqual(JSON.parse(restored),[card.id,0]);
  const next = createBotWorkManager(deps);
  t.after(()=>next.close());
  next.recover();
  assert.equal(git(root,"rev-parse","HEAD"),before);
  assert.equal(work(id).pendingDelivery.id,card.id);
  writeFileSync(join(cwd,"a.txt"),"newer content\n");
  await assert.rejects(next.answerDelivery(bot.id,id,card.id,"merge",version),{status:409});
  assert.equal(work(id).deliveryNotice.state,"failed");
  assert.equal(work(id).pendingDelivery,undefined);
  assert.equal(git(root,"rev-parse","HEAD"),before);
  assert.equal(readFileSync(join(cwd,"a.txt"),"utf8"),"newer content\n");
  const again=await next.requestDelivery(bot.id,CHAT,request);
  const current=work(id).pendingDelivery.delivery.version;
  await assert.rejects(next.answerDelivery(bot.id,id,card.id,"merge",current),{status:409});
  const answer = option => next.answerDelivery(bot.id,id,again.id,option,current);
  const results=await Promise.allSettled([answer("merge"),answer("merge"),answer("reject")]);
  assert.deepEqual(results.map(r=>r.status),["fulfilled","rejected","rejected"]);
  assert.equal(git(root,"rev-list","--count",before+"..HEAD"),"1");
  assert.equal(work(id).deliveryNotice.state,"merged");
  assert.equal(reports.filter(r=>r.deliveryNotice?.state==="merged").length,1);
});

test("delivery feedback resumes only the reviewed worker and expires a previous card", async t => {
  const root=project({repo:true});
  const {bot,manager,start,sent,work,sessions}=setup(t,{grants:[grant(root)]});
  const {id}=start(root);
  await sent(0);
  writeFileSync(join(work(id).cwd,"a.txt"),"draft\n");
  sessions[0].end();
  await until(()=>work(id).status==="done","finished");
  const card=await manager.requestDelivery(bot.id,CHAT,{workId:id,action:"merge"});
  const {delivery,endedAt}=work(id).pendingDelivery;
  await manager.rework(bot.id,id,"One more change",endedAt,delivery.version);
  await sent(0,2);
  assert.equal(work(id).pendingDelivery,undefined);
  await assert.rejects(manager.answerDelivery(bot.id,id,card.id,"merge",delivery.version),{status:409});
  sessions[0].end();
  await until(()=>work(id).status==="done","finished again");
  const discard=await manager.requestDelivery(bot.id,CHAT,{workId:id,action:"discard"});
  await manager.answerDelivery(bot.id,id,discard.id,"discard",work(id).pendingDelivery.delivery.version);
  assert.equal(work(id).deliveryNotice.state,"discarded");
  assert.equal(git(root,"show","HEAD:a.txt"),"one");
});

test("incoming follow-up on a running task keeps the owner and requires memory review",async t=>{
  const root=project(), {bot,manager,start,sessions,sent,work}=setup(t,{grants:[grant(root,"read")]});
  const {reviewQueue,sharedNotes}=await jiti.import("./bot-memory.ts");
  store.markIncoming(bot.id,"incoming");
  const {id}=start(root,{access:"read"});
  await sent(0);
  await manager.message(bot.id,id,"Check the edits",{id:"incoming",engine:"pi"});
  assert.equal(work(id).chatId,"chat");
  assert.equal(work(id).incomingSource,true);
  sessions[0].end("First");
  await sent(0,2);
  sessions[0].end('Done\nTIANFORGE_MEMORY {"scope":"project","title":"Build","body":"Run checks","evidence":"Verified"}');
  await until(()=>work(id).status==="done","finished");
  assert.equal(reviewQueue(bot.id)[0].handling,"human");
  assert.deepEqual(sharedNotes(bot.id,root),[]);
});

async function checkedWriter(t, autoMerge = "checks") {
  const root = project({repo:true});
  const settings = grant(root, "write", true, {checks:["test -f a.txt"], autoMerge});
  const env = setup(t, {grants:[settings]});
  const {id} = env.start(root);
  await env.sent(0);
  writeFileSync(join(env.work(id).cwd,"a.txt"), "checked\n");
  env.sessions[0].end();
  await until(() => env.work(id).status === "done", "writer checks");
  const request = (extra = {}, chat = CHAT) => env.manager.requestDelivery(env.bot.id, chat, {workId:id,action:"merge",...extra});
  return {...env, id, root, settings, request};
}

test("project auto-merge makes one local commit through the normal delivery lock", async t => {
  const {request, root, work, id} = await checkedWriter(t);
  const results = await Promise.allSettled([request(),request()]);
  assert.equal(results.filter(r => r.status === "fulfilled" && r.value.merged?.state === "merged").length, 1);
  assert.equal(work(id).pendingDelivery, undefined);
  assert.equal(work(id).autoMerged,true);
  assert.equal(git(root,"rev-list","--count","HEAD"),"2");
  assert.equal(git(root,"show","HEAD:a.txt"),"checked");
  assert.equal(existsSync(work(id).cwd),false);
});

test("independent review requires an affirmative verdict for this run, never just successful completion", async t => {
  const {request, root, work, id, sessions, sent, start} = await checkedWriter(t,"review");
  assert.equal((await request()).needs,"review");
  const read = async (n, result) => {
    const reviewer = start(root, {access:"read",of:id});
    await sent(n);
    assert.match(sessions[n].sent[0], /TIANFORGE_REVIEW_APPROVED/);
    assert.equal((await request()).needs,"waiting");
    sessions[n].end(result);
    await until(()=>work(reviewer.id).status === "done","review done");
    return reviewer.id;
  };
  const approved = "TIANFORGE_REVIEW_APPROVED\nVerified changes to a.txt";
  const first = await read(1,approved);
  store.patchWork(work(id).botId,first,{reviewOfVersion:"old"});
  assert.equal((await request()).needs,"review");
  await read(2,"Needs changes");
  assert.equal((await request()).needs,"review");
  assert.equal(work(id).pendingDelivery,undefined);
  await read(3,approved);
  assert.equal((await request()).merged.state,"merged");
});

test("hold and resume affect future delivery requests and never approve a pending card", async t => {
  const {controlStamp} = await jiti.import("./bot-types.ts");
  const {request, manager, bot, work, id} = await checkedWriter(t);
  const hold = flag => manager.holdMerge(bot.id,id,controlStamp(work(id)),flag);
  hold(true);
  assert.equal(work(id).mergeHeld,true);
  hold(false);
  assert.equal(work(id).mergeHeld,undefined);
  hold(true);
  const card = await request();
  assert.equal(card.created,true);
  assert.throws(()=>hold(false),{status:409});
  assert.equal((await request()).id,card.id);
  await manager.answerDelivery(bot.id,id,card.id,"reject");
  assert.equal((await request()).created,true);
  assert.equal(work(id).delivery,undefined);
});

test("only explicit worktree grants with configured checks can authorize automation", () => {
  const root = project();
  for (const g of [grant(root),grant(root,"read",true,{checks:["true"]}),grant(root,"write",false,{checks:["true"]})])
    assert.equal(store.grantsOf([{...g,autoMerge:"checks"}])[0].autoMerge,undefined);
  assert.throws(()=>store.grantsOf([{...grant(root),autoMerge:"always"}]),{status:400});
});

for (const reason of ["changed files","new base","different checks","revoked","incoming","foreign chat","manual","discard"]) {
  test("automatic delivery keeps a manual decision for "+reason, async t => {
    const {request, root, work, bot, settings, id} = await checkedWriter(t);
    if (reason==="changed files") writeFileSync(join(work(id).cwd,"a.txt"),"after checks\n");
    if (reason==="new base") git(root,"commit","--allow-empty","-qm","advance");
    if (reason==="different checks") store.updateBot(bot.id,null,{grants:[{...settings,checks:["echo changed"]}]});
    if (reason==="revoked") store.updateBot(bot.id,null,{grants:[]});
    if (reason==="incoming") store.markIncoming(bot.id,CHAT.id);
    const before = git(root,"rev-parse","HEAD");
    const card = await request({manual:reason==="manual",action:reason==="discard"?"discard":"merge"},
      reason==="foreign chat" ? {...CHAT,id:"another"} : CHAT);
    assert.equal(card.created,true);
    assert.equal(work(id).pendingDelivery.id,card.id);
    assert.equal(work(id).delivery,undefined);
    assert.equal(git(root,"rev-parse","HEAD"),before);
    assert.equal(existsSync(work(id).cwd),true);
  });
}

test("parallel reviews of one revision cannot overrule a blocking verdict by dispatch order", async t => {
  const {root,start,sent,work,id,sessions,request,manager,bot} = await checkedWriter(t,"review");
  const review = title => start(root,{of:id,access:"read",title});
  const first = review("Check behavior"), second = review("Check tests");
  await sent(1);
  await sent(2);
  const finish = async (reader, text) => {
    sessions.find(s=>s.id === work(reader.id).sessionId).end(text);
    await until(()=>work(reader.id).status === "done","reader finished");
  };
  const approved = "TIANFORGE_REVIEW_APPROVED\nVerified tests";
  await finish(second,approved);
  assert.equal((await request()).needs,"waiting");
  await finish(first,"Blocking bug. Requires changes.");
  assert.equal(work(first.id).reviewOfVersion,work(second.id).reviewOfVersion);
  // Force the history limit past the first verdict, as if many other tasks finished.
  const file = join(store.botDir(bot.id),"work.json");
  const ledger = JSON.parse(readFileSync(file,"utf8"));
  for (const entry of ledger.works) delete entry.reportPending;
  const {BOT_LIMITS} = await jiti.import("./bot-types.ts");
  for (let n=0; n<BOT_LIMITS.works; n++) ledger.works.push({id:"past-"+n,status:"done",endedAt:1});
  writeFileSync(file,JSON.stringify(ledger));
  store.patchWork(bot.id,id,{reportPending:undefined});
  assert.ok(work(first.id));
  assert.ok(work(second.id));
  assert.equal((await request()).needs,"review");
  assert.equal(git(root,"rev-list","--count","HEAD"),"1");
  await manager.message(bot.id,id,"Fix the bug",CHAT);
  await sent(0,2);
  writeFileSync(join(work(id).cwd,"a.txt"),"revised\n");
  sessions[0].end();
  await until(()=>work(id).status==="done","new revision");
  assert.equal((await request()).needs,"review");
  const next = review("Review new revision");
  await sent(3);
  await finish(next,approved);
  assert.equal((await request()).merged.state,"merged");
});

test("a follow-up from another chat cannot acquire automatic merge rights", async t => {
  const {manager,bot,id,request,work,sent,sessions} = await checkedWriter(t);
  const other = {id:"other",engine:"pi"};
  await manager.message(bot.id,id,"Explain your work",other);
  await sent(0,2);
  sessions[0].end();
  await until(()=>work(id).status==="done","follow-up complete");
  assert.equal(work(id).chatId,other.id);
  assert.equal((await request({},other)).manualReason,"mergePermission");
  assert.equal(work(id).delivery,undefined);
});

test("restoring the same grant never restores auto-merge on an old task", async t => {
  const {controlStamp} = await jiti.import("./bot-types.ts");
  const {bot,id,request,work,settings,manager} = await checkedWriter(t);
  const original = bot.grants[0];
  store.updateBot(bot.id,null,{grants:[]});
  store.updateBot(bot.id,null,{grants:[{...settings,...original}]});
  assert.equal(store.botView(store.requireBot(bot.id)).works.find(w=>w.id===id).autoMerge,undefined);
  assert.throws(()=>manager.holdMerge(bot.id,id,controlStamp(work(id)),false),{status:409});
  assert.equal((await request()).manualReason,"mergePermission");
  assert.equal(work(id).delivery,undefined);
});

test("unrelated edits keep the current project merge authorization", async t => {
  const {bot,request,settings} = await checkedWriter(t);
  store.updateBot(bot.id,null,{grants:[{...settings,label:"renamed"},grant(project())]});
  assert.equal((await request()).merged.state,"merged");
});

test("damaged verification history blocks an empty bot's first candidate without a partial write", async t => {
  const {proposeMemory,reviewMemory,revisions} = await jiti.import("./bot-memory.ts");
  const root=project(),{bot,work,sent,sessions,start}=setup(t,{grants:[grant(root)]});
  const {id}=start(root,{access:"read"});
  await sent(0);
  sessions[0].end();
  await until(()=>work(id).status==="done","reader complete");
  const key=proposeMemory(bot.id,work(id).sessionId,"save",{workId:id,engine:"pi",title:"Sample rule",body:"Verify test file."},"candidate");
  const verify=()=>reviewMemory(bot.id,key,true,{state:"verified",session:"chat",engine:"pi",evidence:"checked",at:Date.now()});
  const file=join(store.botDir(bot.id),"memory-checks.json");
  writeFileSync(file,"{");
  await assert.rejects(verify);
  assert.equal(store.listMemories(bot.id).length,0);
  assert.equal(revisions(bot.id).length,0);
  assert.equal(store.pendingMemories(bot.id).length,1);
  assert.equal(readFileSync(file,"utf8"),"{");
  writeFileSync(file,"{}");
  await verify();
  assert.equal(store.listMemories(bot.id)[0].check.state,"verified");
  assert.equal(revisions(bot.id).length,1);
  assert.equal(store.pendingMemories(bot.id).length,0);
});

test("legacy incoming markers still prevent automatic actions after a chat change", async t => {
  const {bot,id,work,request} = await checkedWriter(t);
  store.patchWork(bot.id,id,{memoryRequiresReview:true});
  assert.equal(store.requiresMemoryReview(bot.id,CHAT.id,work(id)),true);
  assert.equal((await request()).manualReason,"mergePermission");
  assert.equal(work(id).delivery,undefined);
});

test("a restored check policy and an unstamped task both require a manual decision", async t => {
  const {bot,id,work,settings,request} = await checkedWriter(t);
  const original=work(id).mergeAuthorization;
  store.updateBot(bot.id,null,{grants:[{...settings,checks:["test -s a.txt"]}]});
  store.updateBot(bot.id,null,{grants:[settings]});
  assert.notEqual(store.requireBot(bot.id).grants[0].autoMergeRevision,original.revision);
  assert.equal((await request()).manualReason,"mergePermission");
  const legacy=await checkedWriter(t);
  store.patchWork(legacy.bot.id,legacy.id,{mergeAuthorization:undefined});
  assert.equal((await legacy.request()).manualReason,"mergePermission");
});

test("a late file error rolls back the note, its version, checks and journal", t => {
  const {bot} = setup(t);
  store.saveMemory(bot.id,{title:"Build",body:"Old instructions"});
  const [before] = store.listMemories(bot.id);
  const journal = join(store.botDir(bot.id),"revisions.json");
  writeFileSync(journal,"[]");
  assert.throws(()=>store.editMemoryFiles(bot.id,write=>{
    const saved = store.saveMemory(bot.id,{...before,body:"Updated instructions"},write);
    store.recordMemoryCheck(bot.id,saved.id,store.memoryCheckVersion(saved),
      {session:"chat",engine:"pi",state:"verified",evidence:"Verified instructions"},write);
    write(journal,"[{}]");
    write(join(store.botDir(bot.id),"missing","queue.json"),"[]");
  }),{code:"ENOENT"});
  assert.deepEqual(store.listMemories(bot.id),[before]);
  assert.equal(readFileSync(journal,"utf8"),"[]");
  assert.equal(existsSync(join(store.botDir(bot.id),"memory-checks.json")),false);
  assert.equal(readdirSync(store.botDir(bot.id)).some(name=>name.endsWith(".bak")),false);
});
