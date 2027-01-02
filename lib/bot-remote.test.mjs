import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// A Bot that works on another machine. Both machines are this process and share one folder of Bots: the Bot
// and the one that stands in for it have different ids. What passes between them goes through JSON.
const home = realpathSync(mkdtempSync(join(tmpdir(), "tianforge-bots-remote-")));
process.env.PI_CODING_AGENT_DIR = join(home, "agent");
process.env.TIANFORGE_BOTS_DIR = join(home, "bots");
process.env.PI_WEB_ALLOWED_ROOTS_FILE = join(home, "allowed-roots.json");
process.env.PI_WEB_PROJECTS_FILE = join(home, "projects.json");
test.after(() => rmSync(home, { recursive: true, force: true }));
const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const store = await jiti.import("./bot-store.ts");
const { createBotWorkManager, findProject, readWorkDiff } = await jiti.import("./bot-work.ts");
const { createBotGuests } = await jiti.import("./bot-guests.ts");
const { botStateNote } = await jiti.import("./bot-context.ts");
const peers = await jiti.import("./bot-peers.ts");
const { changeProjectCatalog } = await jiti.import("./project-catalog.ts");

const pause = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, label) {
  for (let i = 0; i < 1500; i++) { if (check()) return; await pause(); }
  assert.fail(`timed out: ${label}`);
}
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const MAC = { id: "mac-1", name: "mac" }, HOME = { id: "home-1", name: "home" }, OTHER = { id: "other-1", name: "other" };
const CHAT = { id: "chat", engine: "pi" };
let serial = 0;
function project({ repo = false, listed = true } = {}) {
  const path = join(home, `project-${++serial}`);
  mkdirSync(path);
  if (repo) {
    git(path, "init", "-q", "-b", "main");
    git(path, "config", "user.email", "test@example.com"); git(path, "config", "user.name", "Test");
    writeFileSync(join(path, "a.txt"), "one\n"); git(path, "add", "."); git(path, "commit", "-qm", "first");
  }
  if (listed) changeProjectCatalog([{ type: "add", projectRoot: path, label: `project-${serial}` }]);
  return path;
}

function setup(t, root, more = {}) {
  const bot = store.createBot({ name: "Lead", grants: [{ machine: MAC, projectRoot: root, label: "app", access: "write", worktree: true, ...more }] });
  const sessions = [], reports = [], calls = [], link = { online: true, hangs: new Set(), /** Runs, but its answer is lost. */ loseAnswer: 0 };
  const open = async (options, id) => {
    const known = sessions.find((session) => session.id === id);
    if (known) return known;
    const listeners = new Set();
    const session = { id: `s${sessions.length + 1}`, options, sent: [], running: false, stops: 0, permits: [],
      async send(message) { session.sent.push(message); session.running = true; }, async stop() { session.stops++; if (session.running) session.end("partial", "stopped"); },
      async answer(ask, allow) { session.permits.push([ask, allow]); session.emit({ type: "asking", ask: null }); }, busy: () => session.running,
      watch(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      emit(event) { for (const listener of [...listeners]) listener(event); },
      end(text = "done", status = "done") { session.running = false; session.emit({ type: "end", status, text }); } };
    sessions.push(session);
    return session;
  };
  const json = (value) => JSON.parse(JSON.stringify(value ?? {}));
  const call = async (machine, op, input) => {
    if (!link.online) throw new peers.PeerUnreachable("offline", false);
    calls.push(op);
    if (op === "news" && link.hangs.has(input.botId)) return new Promise(() => {});
    const answer = json(await guests.handle(machine.id === MAC.id ? HOME : MAC, op, json(input)));
    if (op !== "news" && link.loseAnswer-- > 0) throw new peers.PeerUnreachable("no answer");
    return answer;
  };
  const state = () => link.online ? "online" : "offline";
  let now = null;
  const manager = createBotWorkManager({ open, asking() {}, changed() { guests?.tell(); }, now: () => now ?? Date.now(),
    report(work) { if (!store.getBot(work.botId)?.guest) reports.push(work); }, remote: { state, call } });
  const guests = createBotGuests({ manager, call, state, find: (ref) => [MAC, HOME, OTHER].find((machine) => machine.id === ref.id) });
  t.after(() => { guests.close(); manager.close(); for (const { id } of store.allBots()) rmSync(join(process.env.TIANFORGE_BOTS_DIR, id), { recursive: true, force: true }); });
  const start = (input = {}) => manager.start({ botId: bot.id, chatId: "chat", project: "mac/app", title: "Work", prompt: "Do it", access: "write", ...input });
  const mine = (id) => store.readWorks(bot.id).find((work) => work.id === id);
  const theirs = (id) => store.readWorks(`guest-${bot.id}`).find((work) => work.id === id);
  return { bot, manager, guests, sessions, reports, calls, link, start, mine, theirs, later: (ms) => { now = Date.now() + ms; }, reach: () => { link.online = true; void manager.pump(); guests.tell(); } };
}

test("work on another machine runs there in a worktree, tells its Bot once, and is merged from here", async (t) => {
  const root = project({ repo: true }), { bot, manager, sessions, reports, start, mine, theirs, calls, guests } = setup(t, root, { checks: ["test -f b.txt"] });
  const { id } = start();
  assert.equal(mine(id).projectLabel, "mac/app");
  await until(() => mine(id).status === "running" && mine(id).sessionId, "running here too");
  assert.deepEqual(store.listBots().map((item) => item.id), [bot.id], "the stand-in is in no list");
  const { worktree } = mine(id);
  assert.equal(sessions[0].options.cwd, worktree.path);
  assert.match(sessions[0].sent[0], /Lead：Work[\s\S]*test -f b\.txt/);
  writeFileSync(join(worktree.path, "b.txt"), "b\n");
  sessions[0].end("added b");
  await until(() => mine(id).status === "done", "done here");
  await until(() => !theirs(id).reportPending, "the other machine knows that it is known");
  assert.deepEqual([mine(id).result, mine(id).change.files, mine(id).checks[0].ok, mine(id).reportPending], ["added b", 1, true, true]);
  assert.deepEqual(reports.map((work) => work.id), [id]);
  await assert.rejects(manager.merge(bot.id, id, 1), /跑过一次/);
  const preview = await manager.diff(bot.id, id);
  assert.match(preview.patch, /b\.txt/);
  assert.match(preview.patch, /\+b\n/);
  const seen = await manager.review(bot.id,id);
  assert.equal(preview.version, seen);
  const { HttpError } = await jiti.import("./http-error.ts");
  const { readGuestDiff } = await jiti.import("./bot-guests.ts");
  const input = { bot: { id: bot.id }, workId: id };
  assert.equal(preview.checksCurrent,true);
  assert.deepEqual(preview.change,{files:1, added:1, removed:0});
  for (const op of ["merge","discard"]) for (const version of [undefined,"",false,"bad"]) {
    await assert.rejects(guests.handle(HOME,op,{...input,bot:{id:bot.id,name:bot.name}, version}),{status:409});
  }
  assert.equal(theirs(id).delivery,undefined);
  await assert.rejects(manager.forgetMissing(bot.id,id,mine(id).endedAt),{status:409});
  assert.throws(() => readGuestDiff(OTHER, input), { status: 403 });
  assert.equal((await readGuestDiff(HOME, input)).version, seen);
  await assert.rejects(readWorkDiff(mine(id), async () => { throw new HttpError(400, "Unknown operation"); }),
    error => error.details?.code === "remote_review_unavailable");
  await assert.rejects(readWorkDiff(mine(id), async () => { throw new HttpError(403, "Denied"); }), { status: 403 });
  git(worktree.path,"add","b.txt");
  writeFileSync(join(worktree.path,"b.txt"),"updated");
  await assert.rejects(manager.review(bot.id,id,"merge"), /b\.txt/);
  assert.deepEqual((await manager.diff(bot.id,id)).stagedFiles, ["b.txt"]);
  git(worktree.path,"restore","--staged","b.txt");
  assert.equal((await manager.diff(bot.id,id)).checksCurrent,false);
  await assert.rejects(manager.merge(bot.id,id,mine(id).endedAt,seen),/Review the diff/);
  writeFileSync(join(worktree.path,"b.txt"),"b\n");
  const merged = await manager.merge(bot.id, id, mine(id).endedAt,await manager.review(bot.id,id));
  assert.equal(merged.delivery.state, "merged");
  assert.equal(readFileSync(join(root, "b.txt"), "utf8"), "b\n");
  assert.ok(!existsSync(worktree.path));
  assert.equal(reports.length, 1, "a merge is no new outcome");
  assert.equal(calls.filter((op) => op === "start").length, 1);
});

test("a review runs in the change it looks at, and holds back its merge", async (t) => {
  const root = project({ repo: true }), { bot, manager, sessions, start, mine } = setup(t, root, { checks: ["test -f b.txt"] });
  const change = start(), review = start({ access: "read", of: change.id, title: "Review" });
  await until(() => sessions[0]?.sent.length, "the change is being made");
  assert.deepEqual([mine(review.id).after, mine(review.id).status], [change.id, "queued"]);
  writeFileSync(join(mine(change.id).worktree?.path ?? sessions[0].options.cwd, "b.txt"), "b\n");
  sessions[0].end("made");
  await until(() => sessions[1]?.sent.length, "the review runs");
  assert.equal(sessions[1].options.cwd, sessions[0].options.cwd);
  assert.match(sessions[1].sent[0], /「Work」的工作树里[\s\S]*git diff [0-9a-f]{40}[\s\S]*`test -f b\.txt` 通过/);
  await until(() => mine(review.id).cwd, "known here");
  await assert.rejects(manager.merge(bot.id, change.id), /「Review」正在看它的改动/);
  sessions[1].end("fine");
  await until(() => mine(review.id).status === "done", "reviewed");
  assert.equal((await manager.merge(bot.id, change.id, undefined, await manager.review(bot.id, change.id))).delivery.state, "merged");
  assert.throws(() => start({ access: "read", of: change.id }), /已合并/);
  assert.throws(() => start({ of: change.id }), /只用于只读/);
});

test("work waits for its machine, and is taken once when the answer gets lost", async (t) => {
  const root = project(), { bot, manager, link, sessions, start, mine, theirs, later, reach, reports } = setup(t, root, { worktree: false });
  link.online = false;
  const { id } = start();
  await manager.pump();
  assert.deepEqual([mine(id).status, mine(id).dispatched, theirs(id)], ["queued", undefined, undefined]);
  await manager.message(bot.id, id, "Also this", CHAT);
  link.loseAnswer = 1;
  link.online = true;
  await manager.pump();
  await until(() => sessions[0]?.sent.length === 1, "it runs there");
  assert.match(sessions[0].sent[0], /Do it[\s\S]*Also this/);
  link.online = false;
  // The answer was lost; a tick asks again.
  later(31_000);
  link.online = true;
  manager.tick();
  await until(() => mine(id).dispatched, "handed over");
  assert.equal(sessions.length, 1);
  // It ends while nobody can be told.
  link.online = false;
  sessions[0].end("finished");
  await until(() => theirs(id).status === "done", "done there");
  await pause(300);
  assert.equal(mine(id).status, "running");
  reach();
  await until(() => mine(id).status === "done", "told once it is back");
  assert.equal(reports.length, 1);
});

test("a message goes on in the same session, a permission is answered from here, and a stop reaches it later", async (t) => {
  const root = project(), { bot, manager, link, sessions, start, mine, theirs, reach, reports } = setup(t, root);
  const { id } = start({ access: "read" });
  await until(() => mine(id).sessionId, "running");
  sessions[0].emit({ type: "asking", ask: { id: "7", text: "Bash: ls", answerable: true } });
  await until(() => mine(id).status === "waiting_user", "asks here");
  await manager.answer(bot.id, id, "7", true);
  assert.deepEqual(sessions[0].permits, [["7", true]]);
  sessions[0].end("first");
  await until(() => mine(id).status === "done", "done");
  await manager.message(bot.id, id, "And now?", { id: "other", engine: "codex" });
  await until(() => sessions[0].sent.length === 2 && mine(id).status === "running", "goes on");
  assert.deepEqual([mine(id).chatId, mine(id).chatEngine, mine(id).reportPending, sessions.length], ["other", "codex", undefined, 1]);
  link.online = false;
  await assert.rejects(manager.message(bot.id, id, "Hello", CHAT), /offline/);
  assert.equal((await manager.stop(bot.id, id)).status, "stopped");
  assert.equal(theirs(id).status, "running");
  reach();
  await until(() => theirs(id).status === "stopped", "stopped there");
  await until(() => !mine(id).stopWanted, "settled");
  assert.deepEqual([mine(id).status, sessions[0].stops, reports.length], ["stopped", 1, 1]);
});

test("a stop holds when a message to the stopped work does not get through", async (t) => {
  const root = project(), { bot, manager, link, start, mine, theirs, reach } = setup(t, root);
  const { id } = start({ access: "read" });
  await until(() => mine(id).sessionId, "running");
  link.online = false;
  await manager.stop(bot.id, id);
  await assert.rejects(manager.message(bot.id, id, "Go on", CHAT), /offline/);
  assert.equal(mine(id).stopWanted, true);
  reach();
  await until(() => theirs(id).status === "stopped", "stopped there");
});

test("a pause holds work that waits on the other machine, and resuming starts it", async (t) => {
  const root = project(), { bot, manager, sessions, start, mine, theirs } = setup(t, root, { worktree: false });
  // The second waits there: both write in the folder itself.
  const first = start(), second = start();
  await until(() => mine(first.id).sessionId && mine(second.id).dispatched, "both are there");
  store.updateBot(bot.id, null, { paused: true });
  await manager.pump();
  await until(() => store.getGuest(bot.id).paused, "paused there");
  sessions[0].end("done");
  await until(() => mine(first.id).status === "done", "the running one ends");
  await pause(50);
  assert.deepEqual([theirs(second.id).status, sessions.length], ["queued", 1]);
  store.updateBot(bot.id, null, { paused: false });
  await manager.pump();
  await until(() => mine(second.id).sessionId, "goes on");
});

test("only the machine that has the work, or the Bot, has a say in it", async (t) => {
  const root = project(), { bot, guests, start, mine } = setup(t, root);
  const { id } = start({ access: "read" });
  await until(() => mine(id).sessionId, "running");
  await assert.rejects(guests.handle(OTHER, "news", { botId: bot.id, news: { id, at: Date.now() + 1e6, status: "done", result: "false", endedAt: 1 } }), (error) => error.status === 403);
  await assert.rejects(guests.handle(OTHER, "stop", { bot: { id: bot.id, name: "x" }, grant: { projectRoot: root, label: "x", access: "read" }, workId: id }), (error) => error.status === 403);
  assert.equal(mine(id).status, "running");
  // One that nobody knows any more was removed from the Hub and added again.
  assert.deepEqual(await guests.handle({ id: "mac-2", name: "mac" }, "news", { botId: bot.id, news: { id: "w-00000000" } }), { stop: true });
});

test("a machine whose clock went back is still believed, and one that hangs holds up nobody else", async (t) => {
  const root = project(), { bot, link, sessions, start, mine, reports } = setup(t, root);
  const other = store.createBot({ name: "Second", grants: [{ machine: MAC, projectRoot: root, label: "app", access: "read" }] });
  const { id } = start({ access: "read" });
  await until(() => mine(id).sessionId, "running");
  store.patchWork(bot.id, id, { syncedAt: Date.now() + 3_600_000 });
  link.hangs.add(other.id);
  store.saveGuest(other.id, HOME, { name: "Second" });
  store.addWork({ ...store.readWorks(`guest-${bot.id}`)[0], id: "w-0000000a", botId: `guest-${other.id}`, sessionId: null, status: "failed", endedAt: Date.now() });
  sessions[0].end("told");
  await until(() => mine(id).status === "done", "believed");
  assert.deepEqual([mine(id).result, reports.length], ["told", 1]);
});

test("what a machine that was set up anew no longer has can still be discarded", async (t) => {
  const root = project({ repo: true }), { bot, manager, sessions, start, mine, guests, link } = setup(t, root);
  const { id } = start();
  await until(() => mine(id).worktree && sessions[0]?.sent.length, "running");
  writeFileSync(join(mine(id).worktree.path, "b.txt"), "b\n");
  sessions[0].end("added");
  await until(() => mine(id).status === "done", "done");
  await pause(300);
  rmSync(join(process.env.TIANFORGE_BOTS_DIR, `guest-${bot.id}`), { recursive: true });
  await assert.rejects(manager.review(bot.id, id), /Remote task missing/);
  const {readWorkReview} = await jiti.import("./bot-work.ts");
  const inspect = (machine,op,input) => guests.handle(HOME,op,input);
  assert.deepEqual(await readWorkReview(mine(id),inspect),{missing:id});
  await assert.rejects(manager.forgetMissing(bot.id,id,1), /又跑过一次/);
  link.online = false;
  await assert.rejects(manager.forgetMissing(bot.id,id,mine(id).endedAt));
  assert.equal(mine(id).delivery,undefined);
  link.online = true;
  assert.equal((await manager.forgetMissing(bot.id, id,mine(id).endedAt)).delivery.missing, true);
  assert.ok(existsSync(mine(id).worktree.path));
});

test("a refusal of the other machine is an outcome, and its slot is free again", async (t) => {
  const root = project({ listed: false }), { bot, start, mine, reports } = setup(t, root);
  store.updateBot(bot.id, null, { limits: { maxConcurrent: 1 } });
  const first = start(), second = start();
  await until(() => mine(second.id).status === "failed", "both failed");
  assert.match(mine(first.id).error, /项目里没有/);
  assert.equal(reports.length, 2);
});

test("work of a Bot that was deleted is stopped on the other machine", async (t) => {
  const root = project(), { bot, sessions, start, mine, theirs, guests } = setup(t, root);
  const { id } = start({ access: "read" });
  await until(() => mine(id).sessionId, "running");
  rmSync(join(process.env.TIANFORGE_BOTS_DIR, bot.id), { recursive: true });
  sessions[0].emit({ type: "asking", ask: { id: "1", text: "x", answerable: true } });
  guests.tell();
  await until(() => theirs(id).status === "stopped", "stopped");
});

test("a restart leaves work on other machines alone", async (t) => {
  const root = project(), { manager, sessions, start, mine } = setup(t, root);
  const { id } = start({ access: "read" });
  await until(() => mine(id).sessionId, "running");
  // A second manager is what a restarted server has: it follows nothing.
  const { manager: other } = { manager: createBotWorkManager({ open: async () => assert.fail("opened"), asking() {}, report() {}, changed() {}, remote: { state: () => "online", call: async () => ({}) } }) };
  store.patchWork(`guest-${mine(id).botId}`, id, { status: "done", endedAt: 1 });
  other.recover();
  await pause(20);
  assert.equal(mine(id).status, "running");
  other.close();
  void manager; void sessions;
});

test("projects of several machines are told apart by name", () => {
  const here = { projectRoot: "/w/app", label: "app" }, mac = { machine: MAC, projectRoot: "/w/app", label: "app" }, pc = { machine: { id: "pc-1", name: "pc" }, projectRoot: "/x/app", label: "app" };
  assert.equal(findProject([mac, here], "app"), here);
  assert.equal(findProject([mac, here], "mac/app"), mac);
  assert.equal(findProject([mac], "app"), mac);
  assert.throws(() => findProject([mac, pc], "app"), /mac\/app、pc\/app/);
  const bot = store.createBot({ name: "Two", grants: [{ ...here, access: "read" }, { ...mac, access: "write" }] });
  assert.equal(bot.grants.length, 2, "the same path on two machines is two projects");
  const note = botStateNote(bot, [], [], [], [{ ...MAC, state: "offline", projects: [{ projectRoot: "/w/app", label: "app" }, { projectRoot: "/w/web", label: "web" }] }]);
  assert.match(note, /- app \[\/w\/app\] 只读/);
  assert.match(note, /- mac\/app \[\/w\/app\] 在另一台机器上（现在连不上）/);
  assert.match(note, /还没授权的项目（[^）]*）：mac\/web$/m);
  store.deleteBot(bot.id);
});

test("calls leave over the Hub's stream and end with its answer, its loss, or a refusal", async () => {
  const frames = [], changes = [];
  const off = peers.onPeersChanged(() => changes.push(peers.machineState(MAC)));
  await assert.rejects(peers.callMachine(MAC, "stop", {}), /连不上/);
  const disconnect = peers.connectHub("grant", (frame) => frames.push(frame));
  peers.setDirectory("grant", [{ ...MAC, state: "online", projects: [{ projectRoot: "/w", label: "w" }, { bad: 1 }] }, { id: "old", name: "old", state: "too_old" }, null]);
  peers.setDirectory("grant", [{ ...MAC, state: "online", projects: [{ projectRoot: "/w", label: "w" }] }, { id: "old", name: "old", state: "too_old" }]);
  assert.deepEqual(changes, ["offline", "online"], "the same directory again is no change");
  assert.equal(peers.findMachine({ id: "gone", name: "mac" }), undefined, "a matching name must not inherit another link’s authority");
  const answered = peers.callMachine(MAC, "stop", { a: 1 });
  assert.deepEqual({ ...frames[0], id: "" }, { type: "bot_call", id: "", to: MAC.id, op: "stop", input: { a: 1 } });
  peers.answerCall({ id: frames[0].id, status: 200, body: { ok: 1 } });
  assert.deepEqual(await answered, { ok: 1 });
  const refused = peers.callMachine(MAC, "merge", {});
  peers.answerCall({ id: frames[1].id, status: 409, body: { error: "conflict in a.txt" } });
  await assert.rejects(refused, (error) => error.status === 409 && !(error instanceof peers.PeerUnreachable) && /mac.*a\.txt/.test(error.message));
  const unreachable = peers.callMachine(MAC, "stop", {});
  peers.answerCall({ id: frames[2].id, error: "away" });
  await assert.rejects(unreachable, peers.PeerUnreachable);
  await assert.rejects(peers.callMachine({ id: "old", name: "old" }, "stop", {}), /太旧/);
  const lost = peers.callMachine(MAC, "stop", {});
  disconnect();
  await assert.rejects(lost, peers.PeerUnreachable);
  assert.equal(peers.machineState(MAC), "offline");
  off();
  peers.forgetHub("grant");
});

test("remote review feedback is verified by the worktree owner and delivered to its original session once", async t => {
  const root = project({ repo: true });
  const { bot, manager, sessions, start, mine, calls } = setup(t, root);
  const { id } = start();
  await until(() => mine(id).status === "running" && mine(id).sessionId, "worker");
  const { worktree, sessionId } = mine(id);
  const file = join(worktree.path, "b.txt");
  writeFileSync(file, "one");
  sessions[0].end();
  await until(() => mine(id).status === "done", "done");
  const { endedAt } = mine(id);
  const ask = version => manager.rework(bot.id, id, "b.txt:1\nRound once", endedAt, version);
  const stale = await manager.review(bot.id, id);
  writeFileSync(file, "two");
  await assert.rejects(ask(stale), /current changes/);
  assert.equal(sessions[0].sent.length, 1);
  const version = await manager.review(bot.id, id);
  await ask(version);
  await until(() => sessions[0].sent.length === 2, "feedback");
  assert.match(sessions[0].sent[1], /Round once/);
  assert.equal(mine(id).sessionId, sessionId);
  assert.equal(calls.filter(op => op === "start").length, 1);
  await assert.rejects(ask(version));
  sessions[0].end();
  await until(() => mine(id).status === "done" && mine(id).endedAt !== endedAt, "revised");
  await manager.discard(bot.id, id, mine(id).endedAt, await manager.review(bot.id, id));
});

test("a tool can discover remote recipients, but refusal and source revocation send no task", async t => {
  const { botTools } = await jiti.import("./bot-tools.ts");
  const { bot } = setup(t, project());
  const sent = [];
  const disconnect = peers.connectHub("directory", frame => {
    sent.push(frame.input);
    queueMicrotask(() => peers.answerCall({ id: frame.id, status: 200, body: [
      { id: "review", name: "Reviewer", handle: "review", revision: 2 },
    ] }));
  });
  t.after(() => { disconnect(); peers.forgetHub("directory"); });
  peers.setDirectory("directory", [{ ...MAC, state: "online", projects: [] }]);
  const caller = { botId:bot.id, engine:"pi", cwd:store.botWorkspace(bot.id), chatId:()=>"source", confirm: async () => false };
  const tool = botTools(caller).find(tool => tool.name === "bot_delegate");
  const input = { machineId: MAC.id, task: "Inspect the patch", handle: "@review" };
  assert.deepEqual((await tool.run({ action:"list", machineId: MAC.id })).bots, [{handle:"review",name:"Reviewer"}]);
  await assert.rejects(tool.run(input), /cancelled/);
  caller.confirm = async () => {
    store.updateBot(bot.id, null, { disabledTools: ["bot_delegate"] });
    return true;
  };
  await assert.rejects(tool.run(input), /changed/);
  assert.equal(sent.length, 3);
  assert.ok(sent.every(input => input.action === "list" && !input.text));
});

test("a lost rework response and a late result never duplicate a worker or restore its old approval", async t => {
  const root = project({ repo: true });
  const { bot, manager, sessions, calls, start, mine, theirs, link, reach } = setup(t, root);
  const { id } = start();
  await until(() => mine(id).status === "running" && mine(id).sessionId, "original worker");
  const file = join(mine(id).worktree.path, "b.txt");
  writeFileSync(file, "first");
  sessions[0].end();
  await until(() => mine(id).status === "done", "first review");
  const old = mine(id);
  const version = await manager.review(bot.id, id);
  const {attachEvidence,evidenceFile,evidenceList}=await jiti.import("./bot-evidence.ts");
  const proof=attachEvidence(old,version,"sample.json",Buffer.from("{}"))[0].files[0];
  assert.throws(()=>evidenceList(theirs(id)),e=>e.status===403);
  const revise = () => manager.rework(bot.id, id, "Update the label", old.endedAt, version);
  link.loseAnswer = 1;
  await assert.rejects(revise(), peers.PeerUnreachable);
  await until(() => sessions[0].sent.length === 2, "worker got the request");
  await assert.rejects(revise());
  link.online = false;
  writeFileSync(file, "second");
  sessions[0].end("label updated");
  await until(() => theirs(id).status === "done", "changed offline");
  reach();
  await until(() => mine(id).result === "label updated", "reconnected");
  assert.deepEqual(manager.follow(bot.id, id, { ...old, at: old.syncedAt }), { behind: mine(id).syncedAt });
  assert.equal(mine(id).result, "label updated");
  assert.equal(mine(id).sessionId, old.sessionId);
  assert.equal(sessions[0].sent.length, 2);
  assert.equal(calls.filter(op => op === "start").length, 1);
  await assert.rejects(manager.merge(bot.id, id, old.endedAt, version));
  await manager.discard(bot.id, id, mine(id).endedAt, await manager.review(bot.id, id));
  assert.equal(evidenceFile(mine(id),proof.id).bytes.toString(),"{}");
  store.updateBot(bot.id,null,{grants:[]});
  assert.throws(()=>evidenceFile(mine(id),proof.id),e=>e.status===403);
});

test("a task pause survives disconnection and restart and the owner rejects an old resume after handoff",async t=>{
  const {controlStamp}=await jiti.import("./bot-types.ts");
  const root=project({repo:true});
  const {bot,manager,mine,theirs,link,reach,sessions,start}=setup(t,root);
  const {id}=start();
  await until(()=>mine(id).sessionId && sessions[0]?.sent.length,"worker");
  const old=mine(id);
  await manager.control(bot.id,id,"pause",controlStamp(old));
  const paused=mine(id);
  assert.ok(paused.pausedAt);
  assert.equal(paused.pausedAt,theirs(id).pausedAt);
  link.online=false;
  store.setRounds(bot.id,"chat",bot.limits.maxRounds);
  manager.recover();
  await assert.rejects(manager.control(bot.id,id,"resume",controlStamp(paused)));
  reach();
  await manager.control(bot.id,id,"switch",controlStamp(paused),"claude");
  await until(()=>mine(id).engine==="claude" && sessions[1]?.sent.length,"switched");
  assert.equal(mine(id).cwd,old.cwd);
  assert.equal(mine(id).previousSessions[0].id,old.sessionId);
  await assert.rejects(manager.control(bot.id,id,"resume",controlStamp(paused)));
  link.online=false;
  sessions[1].end("interrupted","interrupted");
  await until(()=>theirs(id).status==="interrupted","interrupted offline");
  manager.recover();
  reach();
  await until(()=>mine(id).status==="interrupted","recovered");
  const {heldReports} = await jiti.import("./bots.ts");
  assert.equal(heldReports(bot.id).chat,"limit");
  assert.equal(store.roundsOf(bot.id,"chat"),bot.limits.maxRounds);
  assert.equal(mine(id).reportPending,true);
  assert.equal(sessions.length,2);
});

test("the coordinator checks a remote task on its own clock and preserves pending inspection through reconnect", async t => {
  const root = project();
  const {bot,manager,start,mine,theirs,reports,sessions,later,link,reach}=setup(t,root,{worktree:false});
  const {id}=start({expectedMinutes:4});
  await until(()=>mine(id).sessionId && sessions[0]?.sent.length,"remote worker");
  link.online=false;
  later(5*60000);
  manager.tick();
  assert.equal(reports.length,1);
  assert.equal(mine(id).inspection.reason,"late");
  assert.equal(theirs(id).inspection,undefined);
  const before=mine(id).syncedAt;
  reach();
  manager.follow(bot.id,id,{ ...theirs(id), at:before+1 });
  assert.equal(mine(id).reportPending,true);
  manager.tick();
  assert.equal(reports.length,1);
  assert.equal(sessions[0].stops,0);
  sessions[0].end("done");
  await until(()=>mine(id).status==="done","finished after reconnect");
  assert.equal(reports.length,2);
  assert.equal(mine(id).inspection.count,1);
  manager.follow(bot.id,id,{ ...theirs(id), at:mine(id).syncedAt+1 });
  assert.equal(mine(id).reportPending,true);
  assert.equal(reports.length,2);
});

test("a remote inspection carries bounded tool status and its correction cannot restart a stale turn",async t=>{
  const {controlStamp}=await jiti.import("./bot-types.ts");
  const {bot,manager,start,mine,theirs,sessions,later}=setup(t,project(),{worktree:false});
  const {id}=start({expectedMinutes:3});
  await until(()=>mine(id).sessionId && sessions[0]?.sent.length,"remote worker");
  const signal=(id,state,name)=>sessions[0].emit({type:"activity",tools:[{id,name,state,output:"not shared"}]});
  for(let i=0;i<10;i++)signal(String(i),"failed","Read");
  signal("x","running","Bash");
  signal("x","failed");
  manager.tick();
  await until(()=>mine(id).recentTools?.length===8,"recent outcomes relayed");
  assert.equal(mine(id).recentTools.at(-1).name,"Bash");
  assert.equal(mine(id).recentTools.at(-1).state,"failed");
  assert.ok(!JSON.stringify(mine(id).recentTools).includes("not shared"));
  later(4*60000);
  manager.tick();
  const stamp=controlStamp(mine(id));
  const correct=()=>manager.message(bot.id,id,"Verify the environment",CHAT,false,false,stamp);
  await correct();
  assert.equal(theirs(id).inbox.length,1);
  await assert.rejects(correct(),{status:409});
  sessions[0].end("partial");
  await until(()=>sessions[0].sent.length===2,"original session continued");
  assert.equal(sessions[0].stops,0);
  assert.match(sessions[0].sent[1],/Verify the environment/);
  sessions[0].end("complete");
  await until(()=>mine(id).status==="done","remote completion");
  await assert.rejects(correct(),{status:409});
  assert.equal(theirs(id).status,"done");
});

test("remote learning belongs to one machine, is saved by the owner and never blindly reuses an outdated fact", async t => {
  const { memoryProject } = await jiti.import("./bot-types.ts");
  const { botTools } = await jiti.import("./bot-tools.ts");
  const { sharedNotes, memoryProposals, effectiveNotes, undoRevision } = await jiti.import("./bot-memory.ts");
  const root = project();
  const {bot,start,sessions,mine}=setup(t,root);
  const job=start({access:"read"});
  await until(()=>sessions[0]?.sent.length,"remote worker started");
  assert.match(sessions[0].sent[0],/TIANFORGE_MEMORY/);
  sessions[0].end("Checked\nTIANFORGE_MEMORY "+JSON.stringify({scope:"project",title:"Build",body:"Use make",evidence:"make test passed"}));
  await until(()=>mine(job.id).status==="done","remote learning reported");
  assert.equal(mine(job.id).result,"Checked");
  const scope=memoryProject(bot.grants[0]);
  assert.deepEqual(memoryProposals(bot.id),[]);
  const [note]=sharedNotes(bot.id,scope);
  assert.equal(note.source.workId,job.id);
  assert.match(note.body,/make test passed/);
  assert.throws(()=>sharedNotes(bot.id,root),/granted/);
  assert.throws(()=>sharedNotes(bot.id,memoryProject({projectRoot:root,machine:OTHER})),/granted/);
  const tool=botTools({botId:bot.id,engine:"pi",chatId:()=>"chat"}).find(t=>t.name==="bot_memory");
  const input={project:"mac/app",id:note.id};
  const {version}=await tool.run({...input,action:"read"});
  const {undo}=await tool.run({...input,version,action:"verify",verdict:"stale",evidence:"The Makefile has been removed"});
  assert.ok(undo);
  assert.equal(effectiveNotes(bot.id,scope).length,0);
  const next=start({access:"read",title:"Second"});
  await until(()=>sessions[1]?.sent.length,"new task");
  assert.doesNotMatch(sessions[1].sent[0],/make test passed/);
  sessions[1].end("Checked");
  await until(()=>mine(next.id).status==="done","second report");
  undoRevision(bot.id,undo);
  assert.equal(effectiveNotes(bot.id,scope)[0].title,"Build");
  await assert.rejects(tool.run({...input,version,action:"verify",verdict:"verified",evidence:"old read"}),/changed/);
});

test("remote services run only saved definitions on the owning machine's retained worktree",async t=>{
  const config={name:"preview",command:"pwd; exec sleep 60"};
  const root=project({repo:true});
  const {bot,manager,guests,start,mine,sessions}=setup(t,root,{services:[config]});
  const {id}=start();
  await until(()=>mine(id).sessionId,"started");
  const input={bot:{id:bot.id},workId:id,name:config.name,expected:JSON.stringify(config)};
  const call=(action,extra={})=>guests.handle(HOME,"service",{...input,action,...extra});
  await assert.rejects(call("start"),{status:403});
  sessions[0].end("ready");
  await until(()=>mine(id).status==="done","done");
  await assert.rejects(call("start",{expected:"other command"}),{status:403});
  const {service}=await call("start",{cwd:root});
  try {
    assert.equal(service.state,"ready");
    assert.equal((await call("list")).services[0].id,service.id);
    await until(()=>mine(id).remoteServices?.[0]?.id===service.id,"status reaches owner");
    assert.ok((await call("logs",{id:service.id})).log.includes(mine(id).worktree.path));
    await assert.rejects(guests.handle(OTHER,"service",{...input,action:"stop",id:service.id}),{status:403});
    await assert.rejects(call("stop",{id:"external"}),{status:403});
  } finally {await manager.remoteService(bot.id,id,"stop",undefined,service.id);}
  assert.deepEqual(mine(id).remoteServices,[]);
  assert.deepEqual(await call("list"),{services:[]});
});

test("remote messages respect downgrades and removal without blocking stop",async t=>{
  const root=project();
  const {bot,manager,guests,calls,sessions,start,mine}=setup(t,root);
  const {id}=start();
  await until(()=>mine(id).sessionId,"started");
  await assert.rejects(guests.handle(HOME,"message",{bot:{id:bot.id,name:bot.name},workId:id,text:"missing grant"}),{status:403});
  for (const grants of [[{...bot.grants[0],access:"read"}],[]]) {
    store.updateBot(bot.id,null,{grants});
    await assert.rejects(manager.message(bot.id,id,"again",CHAT),/permissions changed/);
  }
  assert.ok(!calls.includes("message"));
  assert.equal(sessions[0].sent.length,1);
  await manager.stop(bot.id,id);
  assert.equal(mine(id).status,"stopped");
  assert.equal(sessions[0].stops,1);
});

test("a read-only sibling cannot overwrite a monorepo task's preview grant",async t=>{
  const repo=project({repo:true,listed:false}), root=join(repo,"app");
  mkdirSync(root);
  writeFileSync(join(root,"index.txt"),"source");
  git(repo,"add","."); git(repo,"commit","-qm","app");
  changeProjectCatalog([{type:"add",projectRoot:root,label:"app"}]);
  const config={name:"preview",command:"pwd; exec sleep 60"};
  const {bot,manager,mine,theirs,sessions,start}=setup(t,root,{services:[config]});
  const {id}=start();
  await until(()=>mine(id).sessionId,"write started");
  sessions[0].end();
  await until(()=>mine(id).status==="done","done");
  const read=start({access:"read"});
  await until(()=>mine(read.id).sessionId,"read started");
  assert.equal(theirs(read.id).guestGrant.access,"read");
  assert.equal(theirs(id).guestGrant.services[0].name,"preview");
  assert.equal(mine(id).cwd,join(mine(id).worktree.path,"app"));
  const {validCheckoutDirectory}=await jiti.import("./bot-git.ts");
  assert.equal(validCheckoutDirectory({...theirs(id),cwd:root}),false);
  assert.equal(validCheckoutDirectory({...theirs(id),cwd:mine(id).worktree.path}),false);
  const {service}=await manager.remoteService(bot.id,id,"start","preview");
  try {
    assert.equal(service.state,"ready");
    store.updateBot(bot.id,null,{grants:[]});
    await assert.rejects(manager.remoteService(bot.id,id,"list"),/unavailable/);
  } finally {await manager.remoteService(bot.id,id,"stop",undefined,service.id);}
});

test("a live remote session can be diagnosed before its first transcript without exposing messages",async t=>{
  const root=project();
  const {bot,start,mine,sessions,guests}=setup(t,root,{worktree:false});
  const {id}=start({prompt:"private task prompt"});
  await until(()=>mine(id).sessionId && sessions[0]?.sent.length,"remote worker");
  const input={botId:bot.id,workId:id,id:mine(id).sessionId,engine:"pi",roots:[root]};
  const read=(extra={},from=HOME)=>guests.handle(from,"session",{...input,...extra});
  sessions[0].emit({type:"activity",tools:[{id:"t",name:"Read",state:"running",output:"private output"}]});
  const result=await read();
  assert.equal(result.session.state,"running");
  assert.equal(result.session.transcript,"pending");
  assert.equal(result.session.recentTools[0].name,"Read");
  assert.deepEqual(result.messages,[]);
  assert.doesNotMatch(JSON.stringify(result),/private output|private task prompt/);
  await assert.rejects(read({roots:[]}));
  await assert.rejects(read({workId:"wrong"}));
  await assert.rejects(read({id:"wrong"}));
  await assert.rejects(read({},OTHER));
  sessions[0].end("done");
  await until(()=>mine(id).status==="done","remote task ended");
  await assert.rejects(read());
});

test("a relay belongs to one live Hub, project, worker, model and task and expires on revocation", async t => {
  const { authorizedModel, handleModelRelay } = await jiti.import("./bot-model-relay.ts");
  const { bot, start, mine, sessions } = setup(t, project({ repo: true }));
  const model = { provider: "isolated", modelId: "sample" };
  const worker = { ...bot.workers[0], machineModels: [{ machineId: MAC.id, model, viaBot: true }] };
  store.updateBot(bot.id, null, { workers: [worker] });
  const disconnect = peers.connectHub("relay", () => {});
  peers.setDirectory("relay", [{ ...MAC, state: "online" }, { ...OTHER, state: "online" }]);
  t.after(() => { disconnect(); peers.forgetHub("relay"); });
  const { id } = start({ model, worker: worker.name, modelSource: "relay", relayWorkerId: worker.id });
  await until(() => sessions[0]?.running && mine(id).status === "running", "remote session starts");
  const scope = { grantId: "relay", machine: MAC.id, botId: bot.id, workId: id };
  assert.deepEqual(authorizedModel(scope), model);
  for (const change of [{ machine: OTHER.id }, { grantId: "wrong" }, { workId: "unknown" }])
    assert.throws(() => authorizedModel({ ...scope, ...change }), e => e.status === 403);
  const packet = { ...scope, action: "write", id: "00000000-0000-4000-8000-000000000000", offset: 0, data: "YQ==" };
  await handleModelRelay("relay", MAC, packet);
  await assert.rejects(handleModelRelay("relay", MAC, packet), /Invalid model stream/);
  // Its sub-agents ask at the same time as the session itself; what one cancels leaves the others.
  const more = [1, 2, 3].map(n => ({ ...packet, id: packet.id.slice(0, -1) + n }));
  for (const next of more) await handleModelRelay("relay", MAC, next);
  await assert.rejects(handleModelRelay("relay", MAC, { ...packet, id: packet.id.slice(0, -1) + "9" }), e => e.status === 429);
  await handleModelRelay("relay", MAC, { ...more[0], action: "cancel" });
  await handleModelRelay("relay", MAC, { ...packet, offset: 1 });
  await handleModelRelay("relay", MAC, { ...more[1], offset: 1 });
  store.updateBot(bot.id, null, { workers: [{ ...worker, machineModels: [{ machineId: MAC.id, model }] }] });
  await assert.rejects(handleModelRelay("relay", MAC, { ...packet, offset: 1 }), e => e.status === 403);
  store.updateBot(bot.id, null, { workers: [worker] });
  store.patchWork(bot.id, id, { model: { ...model, provider: "different" } });
  assert.throws(() => authorizedModel(scope), e => e.status === 403);
  store.patchWork(bot.id, id, { model, status: "stopped" });
  assert.throws(() => authorizedModel(scope), e => e.status === 403);
  store.patchWork(bot.id, id, { status: "running" });
  assert.deepEqual(authorizedModel(scope), model);
  disconnect();
  assert.throws(() => authorizedModel(scope), e => e.status === 403);
});

test("relay pages preserve split UTF-8 and never forward transport credentials or retry after disconnect", async t => {
  const { relayEvents } = await jiti.import("./bot-model-client.ts");
  const address = { machine: HOME, botId: "test", workId: "w-abcdef12" };
  const messages = [{ role: "user", content: "问".repeat(200_000) }];
  const options = { apiKey: "private", headers: { authorization: "private" }, env: { KEY: "private" }, reasoning: "high" };
  const response = Buffer.from('{"type":"start","partial":{"content":[]}}\n{"type":"done","message":{"text":"答"}}\n');
  const cut = response.indexOf("答") + 1;
  const pages = [response.subarray(0, cut), response.subarray(cut)];
  const upload = [], events = [];
  let drop = false;
  const disconnect = peers.connectHub("chunking", frame => {
    const { action, data } = frame.input;
    if (action === "write") upload.push(Buffer.from(data, "base64"));
    if (action === "read" && drop) { disconnect(); return; }
    const body = action === "read" ? { data: pages.shift().toString("base64"), done: pages.length === 0 } : {};
    peers.answerCall({ id: frame.id, status: 200, body });
  });
  peers.setDirectory("chunking", [{ ...HOME, state: "online" }]);
  t.after(() => { disconnect(); peers.forgetHub("chunking"); });
  await relayEvents(address, { messages }, options, e => events.push(e));
  assert.equal(upload.length, 2);
  assert.deepEqual(JSON.parse(Buffer.concat(upload).toString()), { messages, reasoning: "high" });
  assert.equal(events[1].message.text, "答");
  drop = true;
  await assert.rejects(relayEvents(address, { messages }, options, () => assert.fail()), peers.PeerUnreachable);
  assert.equal(upload.length, 4);
});

test("through the relay the model gets the system prompt and the tools, and its tool call comes back to the worker", async t => {
  const { createServer } = await import("node:http");
  const { normalizeContext } = await import("@earendil-works/pi-ai");
  const { handleModelRelay } = await jiti.import("./bot-model-relay.ts");
  const { relayEvents } = await jiti.import("./bot-model-client.ts");
  // The provider, as the Bot's machine reaches it: it asks for one tool.
  const received = [];
  const provider = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    received.push(JSON.parse(body));
    const call = { index: 0, id: "call-1", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "notes.txt" }) } };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ id: "x", model: "m", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => provider.close());
  mkdirSync(join(home, "agent"), { recursive: true });
  writeFileSync(join(home, "agent", "models.json"), JSON.stringify({ providers: { relayed: { baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, api: "openai-completions", apiKey: "test",
    models: [{ id: "m", name: "m", contextWindow: 200000, maxTokens: 4096 }] } } }));
  t.after(() => rmSync(join(home, "agent", "models.json"), { force: true }));

  const { bot, start, mine, sessions } = setup(t, project({ repo: true }));
  const model = { provider: "relayed", modelId: "m" };
  const worker = { ...bot.workers[0], machineModels: [{ machineId: MAC.id, model, viaBot: true }] };
  store.updateBot(bot.id, null, { workers: [worker] });
  // The worker's machine (MAC) asks; the Bot's machine answers, as the Hub would pass the calls on.
  const disconnect = peers.connectHub("relay-tools", (frame) => {
    void handleModelRelay("relay-tools", MAC, frame.input).then((body) => peers.answerCall({ id: frame.id, status: 200, body }),
      (error) => peers.answerCall({ id: frame.id, status: error.status ?? 500, body: { error: error.message } }));
  });
  peers.setDirectory("relay-tools", [{ ...MAC, state: "online" }, { ...HOME, state: "online" }]);
  t.after(() => { disconnect(); peers.forgetHub("relay-tools"); });
  const { id } = start({ model, worker: worker.name, modelSource: "relay", relayWorkerId: worker.id });
  await until(() => sessions[0]?.running && mine(id).status === "running", "remote session starts");

  const read = { name: "read", description: "Read a file of the project", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } };
  const context = normalizeContext({ systemPrompt: "Follow the project's rules.", tools: [read], messages: [{ role: "user", content: "How long is notes.txt?", timestamp: 1 }] });
  const events = [];
  await relayEvents({ machine: HOME, botId: bot.id, workId: id }, context, {}, (event) => events.push(event));

  const [request] = received;
  assert.equal(request.messages[0].role, "system");
  assert.match(JSON.stringify(request.messages[0].content), /Follow the project's rules\./);
  assert.deepEqual(request.tools.map((tool) => [tool.function.name, tool.function.parameters.required]), [["read", ["path"]]]);
  assert.equal(request.messages.at(-1).content, "How long is notes.txt?");
  const done = events.find((event) => event.type === "done");
  assert.equal(done.message.stopReason, "toolUse");
  assert.deepEqual(done.message.content.filter((block) => block.type === "toolCall").map(({ name, arguments: input }) => [name, input]), [["read", { path: "notes.txt" }]]);
  assert.equal(store.readWorks(bot.id).find((work) => work.id === id).relayUsage.calls, 1, "the Bot's machine counts the call");
});

test("one-hop model mappings are shared across Bots on this host, scoped to the destination, and below explicit choices", async t => {
  const { readModelMappings, saveModelMappings } = await jiti.import("./bot-model-mappings.ts");
  const { bot, start, manager, link } = setup(t, project());
  link.online = false;
  const second = store.createBot({ name: "Second", grants: bot.grants });
  const rule = { from: "alpha", to: "beta" };
  const exact = { from: "alpha", model: "only", to: "other", target: "specific" };
  const rules = [rule, { from: "beta", to: "gamma" }, exact];
  const saved = saveModelMappings(MAC.id, 0, rules);
  t.after(() => saveModelMappings(MAC.id, 1, []));
  assert.deepEqual(readModelMappings(MAC.id), saved);
  assert.deepEqual(readModelMappings(OTHER.id).rules, []);
  assert.throws(() => saveModelMappings(MAC.id, 0, []), e => e.status === 409);
  for (const invalid of [[rule, rule], [{ ...rule, model: "only" }], [{ from: "same", to: "same" }]])
    assert.throws(() => saveModelMappings(MAC.id, 1, invalid), e => e.status === 400);
  const model = { provider: "alpha", modelId: "basic", thinkingLevel: "high" };
  const mapped = start({ model, modelSource: "chat" });
  assert.equal(mapped.modelSource, "mapping");
  assert.deepEqual(mapped.mappedFrom, { provider: "alpha", modelId: "basic" });
  assert.deepEqual(mapped.model, { ...model, provider: "beta" });
  const task = manager.start({ botId: second.id, chatId: "other", project: "mac/app", title: "Specific", prompt: "Do this", access: "read",
    model: { ...model, modelId: "only" }, modelSource: "worker" });
  assert.deepEqual(task.model, { provider: "other", modelId: "specific", thinkingLevel: "high" });
  for (const modelSource of ["override", "relay", "machine"])
    assert.deepEqual(start({ model, modelSource }).model, model);
  assert.deepEqual(start({ model, project: null }).model, model);
  assert.deepEqual(start({ model, engine: "codex" }).model, model);
});

test("remote incoming follow-up retains the review requirement on the owner machine",async t=>{
  const root=project(), {bot,manager,start,sessions,mine}=setup(t,root);
  const {reviewQueue}=await jiti.import("./bot-memory.ts");
  store.markIncoming(bot.id,"incoming");
  const {id}=start({access:"read"});
  await until(()=>sessions[0]?.sent.length && mine(id)?.dispatched,"remote started");
  await manager.message(bot.id,id,"Check the edits",{id:"incoming",engine:"pi"});
  assert.equal(mine(id).incomingSource,true);
  sessions[0].end("First");
  await until(()=>sessions[0].sent.length===2,"remote followup");
  sessions[0].end('Done\nTIANFORGE_MEMORY {"scope":"bot","title":"Build","body":"Run checks","evidence":"Verified"}');
  await until(()=>mine(id).status==="done","remote done");
  assert.equal(reviewQueue(bot.id)[0].handling,"human");
  assert.equal(store.listMemories(bot.id).length,0);
});

test("remote reviewed auto-merge uses the owner's policy and the execution machine's verified snapshot", async t => {
  const root = project({repo:true});
  const {bot, manager, sessions, start, mine, theirs} = setup(t, root, {checks:["test -f b.txt"], autoMerge:"review"});
  const {id} = start();
  await until(()=>mine(id).sessionId && mine(id).worktree,"writer ready");
  writeFileSync(join(mine(id).worktree.path,"b.txt"), "new\n");
  sessions[0].end();
  await until(()=>mine(id).status==="done","remote checks done");
  assert.equal(theirs(id).autoMerge,undefined);
  const request = () => manager.requestDelivery(bot.id,{id:"chat",engine:"pi"},{workId:id,action:"merge"});
  assert.equal((await request()).needs,"review");
  const reader = start({access:"read",of:id});
  await until(()=>sessions[1]?.sent.length,"remote review started");
  assert.match(sessions[1].sent[0],/TIANFORGE_REVIEW_APPROVED/);
  sessions[1].end("TIANFORGE_REVIEW_APPROVED\nReviewed the new file");
  await until(()=>mine(reader.id).status==="done","remote review done");
  assert.equal((await request()).merged.state,"merged");
  assert.equal(mine(id).autoMerged,true);
  assert.equal(theirs(id).delivery.state,"merged");
  assert.equal(git(root,"show","HEAD:b.txt"),"new");
});
