import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const require = createRequire(import.meta.url);
const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const { createHubStatusTracker, createHubStatusLoop, createHubStatusStream } = await jiti.import("./hub-status.ts");
const { computeRailActivity, groupRailActivity, RECENTLY_COMPLETED_MS } = await jiti.import("./rail-activity.ts");

const T0 = Date.parse("2026-09-24T12:00:00.000Z");
const session = (id, overrides = {}) => ({ id, path: `/s/${id}.jsonl`, cwd: "/repo/a/wt", projectRoot: "/repo/a", created: "", modified: "", messageCount: 1, name: "Secret title", firstMessage: "Secret prompt", ...overrides });
const catalog = [{ projectRoot: "/repo/a", label: "a" }, { projectRoot: "/repo/b", label: "b" }];
const terminal = (id, cwd, overrides = {}) => ({ id, title: "Secret terminal", provider: "claude", state: "running", activity: "working", cwd, exitCode: null, endedAt: null, ...overrides });

function setup(initial = {}) {
  const clock = { now: T0 };
  const calls = { list: 0 };
  const state = { terminals: [], runningSessionIds: [], codexRuntimes: [], claudeRuntimes: [], notifications: [], sessions: [session("s1")], archived: new Set(), errors: [], ...initial };
  const tracker = createHubStatusTracker({
    terminals: () => { if (state.terminalsFail) throw new Error("terminals broke"); return state.terminals; },
    runningSessionIds: () => state.runningSessionIds,
    codexRuntimes: () => state.codexRuntimes,
    claudeRuntimes: () => state.claudeRuntimes,
    notifications: () => state.notifications,
    onError: (name) => state.errors.push(name),
    listSessions: async () => { calls.list += 1; await state.listGate; if (!state.sessions) throw new Error("scan failed"); return state.sessions; },
    catalogProjects: () => { if (state.catalogFails) throw new Error("projects.json is damaged"); return catalog; },
    archivedRoots: () => state.archived,
    bots: () => state.bots ?? [],
    machine: () => ({ name: "box", version: "1.2.3" }),
    now: () => clock.now,
  });
  return { clock, calls, state, tracker };
}

test("each project matches groupRailActivity for the same inputs", async () => {
  const { state, tracker } = setup({
    runningSessionIds: ["s1"],
    terminals: [terminal("t1", "/repo/b", { activity: "approval" }), terminal("t2", "/repo/b", { state: "exited", exitCode: 1, endedAt: new Date(T0 - 1000).toISOString() })],
    notifications: [{ id: "n", kind: "pi", targetId: "s9", event: "completed", cwd: "/repo/a", projectRoot: "/repo/a", title: "t", createdAt: T0, read: true, replyPending: true }],
  });
  const summary = await tracker.update();
  const expected = groupRailActivity(computeRailActivity({ ...state, sessionsById: new Map([["s1", state.sessions[0]]]), previousRunning: null, completed: new Map(), now: T0 }).items,
    catalog.map((p) => ({ id: p.projectRoot, projectRoot: p.projectRoot, cwd: p.projectRoot, label: p.label, sessionId: null, lastActive: 0 })));
  for (const project of summary.projects) {
    const e = expected[project.projectRoot];
    assert.deepEqual([project.state, project.working, project.approval, project.failed], [e.state, e.working, e.approval, e.failed]);
  }
  assert.equal(summary.projects[0].approval, 1);
  assert.equal(summary.projects[0].working, 1);
  assert.equal(summary.projects[1].state, "approval");
  assert.deepEqual([summary.name, summary.version, summary.protocol], ["box", "1.2.3", 1]);
});

test("recently completed returns to idle after its window", async () => {
  const { clock, state, tracker } = setup({ terminals: [terminal("t1", "/repo/a")] });
  assert.equal((await tracker.update()).projects[0].state, "working");
  state.terminals = [];
  clock.now += 1000;
  assert.equal((await tracker.update()).projects[0].state, "completed");
  assert.equal(tracker.nextExpiry(), clock.now + RECENTLY_COMPLETED_MS);
  clock.now += RECENTLY_COMPLETED_MS + 1;
  assert.equal((await tracker.update()).projects[0].state, "idle");
});

test("activity outside the catalog is counted in other, archived finished work is not", async () => {
  const { state, tracker } = setup({ terminals: [terminal("t1", "/elsewhere"), terminal("t2", "/elsewhere", { activity: "approval" })] });
  assert.deepEqual((await tracker.update()).other, { working: 1, approval: 1 });
  state.archived = new Set(["/elsewhere"]);
  state.terminals = [terminal("t3", "/elsewhere", { state: "exited", exitCode: 0, endedAt: new Date(T0).toISOString() })];
  assert.deepEqual((await tracker.update()).other, { working: 0, approval: 0 });
});

test("the output carries no titles, ids or message text", async () => {
  const { tracker } = setup({ runningSessionIds: ["s1"], terminals: [terminal("t1", "/repo/a")] });
  const text = JSON.stringify(await tracker.update());
  for (const secret of ["Secret", "s1", "t1"]) assert.ok(!text.includes(secret), secret);
});

test("the session list is read once per 30 s, only for unknown running sessions", async () => {
  const { clock, calls, state, tracker } = setup();
  await tracker.update();
  assert.equal(calls.list, 0);
  state.runningSessionIds = ["s1"];
  await tracker.update();
  await tracker.update();
  assert.equal(calls.list, 1);
  state.runningSessionIds = ["s1", "new"];
  clock.now += 10_000;
  await tracker.update();
  assert.equal(calls.list, 1);
  assert.equal(tracker.nextExpiry(), T0 + 30_000);
  clock.now += 20_000;
  await tracker.update();
  assert.equal(calls.list, 2);
});

// Before viewers were counted there was no connect(); calling it only when present lets these tests run against the old code.
const connect = (tracker) => tracker.connect ? tracker.connect() : () => {};

test("a long quiet run of a connected hub still ends as completed", async () => {
  const { clock, state, tracker } = setup({ terminals: [terminal("t1", "/repo/a")] });
  connect(tracker);
  await tracker.update();
  clock.now += 45_000; // no status event for 45 s while the run goes on
  state.terminals = [];
  assert.equal((await tracker.update()).projects[0].state, "completed");
});

test("memory is dropped only when the first viewer connects after a gap over 30 s without any", async () => {
  const { clock, state, tracker } = setup({ terminals: [terminal("t1", "/repo/a")] });
  const leave = connect(tracker);
  await tracker.update();
  leave();
  state.terminals = [];
  clock.now += 10_000;
  const leaveAgain = connect(tracker); // reconnect inside the window keeps what ran
  assert.equal((await tracker.update()).projects[0].state, "completed");
  leaveAgain();
});

test("a long gap without viewers invents no completion", async () => {
  const { clock, state, tracker } = setup({ terminals: [terminal("t1", "/repo/a")] });
  const leave = connect(tracker);
  await tracker.update();
  leave();
  state.terminals = [];
  clock.now += 31_000;
  connect(tracker);
  assert.equal((await tracker.update()).projects[0].state, "idle");
});

test("overlapping updates read the status after the lookup and apply in order", async () => {
  const { clock, state, tracker } = setup({ terminals: [terminal("t1", "/repo/a", { activity: "approval" })] });
  let release;
  state.listGate = new Promise((resolve) => { release = resolve; });
  await tracker.update();
  state.runningSessionIds = ["s1"];
  const first = tracker.update();
  state.terminals = [];
  const second = tracker.update();
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.projects[0].state, "working", "the pi session runs; the ended terminal is completed behind it");
  assert.equal(a.projects[0].approval, 0, "the first update saw the status after the lookup, not before");
  assert.deepEqual(b.projects[0], a.projects[0]);
  clock.now += 1;
  state.runningSessionIds = [];
  assert.equal((await tracker.update()).projects[0].state, "completed");
});

test("a second update waits for the lookup instead of reporting the running session as idle", async () => {
  const { state, tracker } = setup();
  let release;
  state.listGate = new Promise((resolve) => { release = resolve; });
  state.runningSessionIds = ["s1"];
  const first = tracker.update();
  const second = tracker.update();
  release();
  assert.equal((await first).projects[0].working, 1);
  assert.equal((await second).projects[0].working, 1);
});

function fakeTimers() {
  const timers = new Map();
  let id = 0;
  return {
    set: (fn, ms) => { timers.set(++id, { fn, ms }); return id; },
    clear: (key) => { timers.delete(key); },
    pending: () => timers.size,
    fire: (ms) => { for (const [key, timer] of [...timers]) if (timer.ms === ms) { timers.delete(key); timer.fn(); } },
  };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

function loopSetup(overrides = {}) {
  const timers = fakeTimers();
  const sent = [];
  const errors = [];
  const box = { summary: { type: "summary", n: 1 }, expiry: Infinity, fail: false, calls: 0 };
  const loop = createHubStatusLoop({
    update: async () => { box.calls += 1; if (box.fail) throw new Error("boom"); return box.summary; },
    nextExpiry: () => box.expiry,
    send: (summary) => sent.push(summary),
    onError: (error) => errors.push(error),
    timers, now: () => 0, coalesceMs: 200, retryMs: 5000, ...overrides,
  });
  return { timers, sent, errors, box, loop };
}

test("loop: a burst of events is one update, unchanged content is sent once", async () => {
  const { timers, sent, box, loop } = loopSetup();
  loop.schedule(); loop.schedule(); loop.schedule();
  assert.equal(timers.pending(), 1);
  timers.fire(200); await settle();
  assert.equal(box.calls, 1);
  assert.equal(sent.length, 1);
  loop.schedule(); timers.fire(200); await settle();
  assert.equal(box.calls, 2);
  assert.equal(sent.length, 1, "same content is not sent again");
  box.summary = { type: "summary", n: 2 };
  loop.schedule(); timers.fire(200); await settle();
  assert.equal(sent.length, 2);
});

test("loop: the expiry timer is re-armed after each update and drives a recompute", async () => {
  const { timers, box, sent, loop } = loopSetup();
  box.expiry = 1500;
  loop.schedule(); timers.fire(200); await settle();
  assert.equal(timers.pending(), 1);
  box.expiry = Infinity; box.summary = { type: "summary", n: 3 };
  timers.fire(1500); await settle();
  timers.fire(200); await settle();
  assert.equal(sent.length, 2);
  assert.equal(timers.pending(), 0);
});

test("loop: a failed update is reported with its error and retried later", async () => {
  const { timers, sent, errors, box, loop } = loopSetup();
  box.fail = true;
  loop.schedule(); timers.fire(200); await settle();
  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, "boom");
  assert.equal(timers.pending(), 1, "a retry is armed");
  box.fail = false;
  timers.fire(5000); await settle();
  timers.fire(200); await settle();
  assert.equal(sent.length, 1);
});

test("loop: nothing stays armed after close", async () => {
  const { timers, sent, box, loop } = loopSetup();
  box.expiry = 1500;
  loop.schedule(); timers.fire(200); await settle();
  loop.schedule();
  loop.close();
  assert.equal(timers.pending(), 0);
  loop.schedule();
  assert.equal(timers.pending(), 0);
  assert.equal(sent.length, 1);
});

test("loop: closing while an update runs sends nothing and arms nothing", async () => {
  const { timers, sent, loop } = loopSetup();
  loop.schedule(); timers.fire(200);
  loop.close(); await settle();
  assert.equal(sent.length, 0);
  assert.equal(timers.pending(), 0);
});

test("loop: closing inside send leaves no timer armed", async () => {
  const timers = fakeTimers();
  let loop;
  loop = createHubStatusLoop({ update: async () => ({ type: "summary" }), nextExpiry: () => 1500, send: () => loop.close(), timers, now: () => 0 });
  loop.schedule(); timers.fire(200); await settle();
  assert.equal(timers.pending(), 0);
});

test("a failed provider read keeps the last good value and arms a retry instead of reporting false status", async () => {
  const { clock, state, tracker } = setup({ terminals: [terminal("t1", "/repo/a"), terminal("t2", "/repo/b", { activity: "approval" })] });
  const states = (summary) => summary.projects.map((p) => p.state).join();
  assert.equal(states(await tracker.update()), "working,approval");
  state.terminalsFail = true;
  assert.equal(states(await tracker.update()), "working,approval", "a failed read must not look like the work ended");
  assert.deepEqual(state.errors, ["terminals"]);
  assert.ok(tracker.nextExpiry() <= clock.now + 5000, "a retry is armed");
  state.terminalsFail = false;
  assert.equal(states(await tracker.update()), "working,approval");
});

test("a provider that never read successfully holds the summary back", async () => {
  const { state, tracker } = setup();
  state.terminalsFail = true;
  assert.equal(await tracker.update(), null);
  assert.equal(tracker.nextExpiry(), T0 + 5_000, "a retry is armed");
  state.terminalsFail = false;
  assert.equal((await tracker.update()).projects.length, 2);
});

const placed = (summary) => [summary.projects.map((p) => p.state).join(), summary.other.working];

test("a failed first lookup counts the running session in other, also for updates before the retry", async () => {
  const { clock, calls, state, tracker } = setup({ runningSessionIds: ["s1"], sessions: null, terminals: [terminal("t1", "/repo/b")] });
  assert.deepEqual(placed(await tracker.update()), ["idle,working", 1]);
  assert.equal(tracker.nextExpiry(), T0 + 5_000);
  clock.now += 200;
  state.terminals = [terminal("t1", "/repo/b", { activity: "approval" })];
  assert.deepEqual(placed(await tracker.update()), ["idle,approval", 1], "the other statuses keep updating");
  assert.equal(calls.list, 1, "the lookup waits for its retry");
  state.sessions = [session("s1")];
  clock.now = T0 + 5_000;
  assert.deepEqual(placed(await tracker.update()), ["working,approval", 0], "it moves to its project and is counted once");
  assert.equal(calls.list, 2);
  assert.deepEqual(state.errors, ["sessions"]);
});

test("a running session missing from the list counts in other until a lookup finds it", async () => {
  const { clock, state, tracker } = setup({ runningSessionIds: ["s1", "new"] });
  assert.deepEqual(placed(await tracker.update()), ["working,idle", 1]);
  state.sessions = [session("s1"), session("new", { cwd: "/repo/b", projectRoot: "/repo/b" })];
  clock.now += 30_000;
  assert.deepEqual(placed(await tracker.update()), ["working,working", 0]);
  state.runningSessionIds = [];
  assert.deepEqual(placed(await tracker.update()), ["completed,completed", 0]);
});

test("a session that ends before its project is known completes nowhere", async () => {
  const { clock, state, tracker } = setup({ runningSessionIds: ["s1"], sessions: null });
  assert.deepEqual(placed(await tracker.update()), ["idle,idle", 1]);
  state.runningSessionIds = [];
  state.sessions = [session("s1")];
  clock.now += 5_000;
  assert.deepEqual(placed(await tracker.update()), ["idle,idle", 0]);
  assert.equal(tracker.nextExpiry(), Infinity, "nothing left to look up");
});

test("a running session dropped from a later list stays with its project", async () => {
  const { clock, state, tracker } = setup({ runningSessionIds: ["s1"] });
  assert.deepEqual(placed(await tracker.update()), ["working,idle", 0]);
  state.runningSessionIds = ["s1", "new"];
  state.sessions = [session("new", { cwd: "/repo/b", projectRoot: "/repo/b" })];
  clock.now += 30_000;
  assert.deepEqual(placed(await tracker.update()), ["working,working", 0], "still running, so not completed");
});

test("a deleted session is forgotten with the next lookup", async () => {
  const { clock, state, tracker } = setup({ runningSessionIds: ["s1"] });
  assert.equal((await tracker.update()).projects[0].working, 1);
  clock.now += 60_000;
  state.sessions = [session("s2")];
  state.runningSessionIds = ["s2"];
  assert.equal((await tracker.update()).projects[0].working, 1);
  // Known again only after a lookup, which is not due yet.
  state.runningSessionIds = ["s1", "s2"];
  const summary = await tracker.update();
  assert.deepEqual([summary.projects[0].working, summary.other.working], [1, 1]);
});

test("an old reply hint of a running session without a known project is not an approval", async () => {
  const { state, tracker } = setup({
    runningSessionIds: ["s1"], sessions: null,
    notifications: [{ id: "n", kind: "pi", targetId: "s1", event: "completed", cwd: "/repo/a", projectRoot: "/repo/a", title: "t", createdAt: T0, read: true, replyPending: true }],
  });
  assert.deepEqual(placed(await tracker.update()), ["idle,idle", 1]);
  state.runningSessionIds = [];
  assert.deepEqual(placed(await tracker.update()), ["approval,idle", 0], "the hint counts once the run is over");
});

function streamSetup(initial) {
  const timers = fakeTimers();
  const listeners = new Set();
  const running = new Set();
  const sent = [];
  const { tracker, state, clock } = setup(initial);
  const open = () => createHubStatusStream({
    tracker,
    bus: { subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); } },
    subscribeRunning: (listener) => { running.add(listener); return () => running.delete(listener); },
    send: (summary) => sent.push(summary),
    onError: () => state.errors.push("summary"),
    stillAuthorized: () => true,
    onEnd: () => {},
    timers,
  });
  const event = async () => { for (const listener of listeners) listener({ type: "terminals" }); timers.fire(200); await settle(); };
  return { stream: open(), open, event, listeners, running, timers, sent, tracker, state, clock };
}

test("stream: closing removes the subscriptions, the timers and the viewer, and closing again changes nothing", async () => {
  const { stream, open, listeners, running, timers, state, tracker, clock } = streamSetup();
  assert.equal(listeners.size, 1);
  assert.equal(running.size, 1);
  assert.ok(timers.pending() > 0, "heartbeat and first summary are armed");
  stream.close();
  assert.equal(listeners.size, 0);
  assert.equal(running.size, 0);
  assert.equal(timers.pending(), 0);

  // The viewers are counted right: another connection keeps the memory while it is there, and nobody does afterwards.
  const other = open();
  stream.close();
  state.terminals = [terminal("t1", "/repo/a")];
  await tracker.update();
  clock.now += 45_000;
  const third = open();
  state.terminals = [];
  assert.equal((await tracker.update()).projects[0].state, "completed");
  state.terminals = [terminal("t2", "/repo/a")];
  await tracker.update();
  other.close();
  third.close();
  clock.now += 45_000;
  open().close();
  state.terminals = [];
  assert.equal((await tracker.update()).projects[0].state, "idle");
});

test("stream: only status kinds that change a summary schedule an update, and the first summary is sent", async () => {
  const { stream, listeners, timers, sent } = streamSetup();
  timers.fire(200); await settle();
  assert.equal(sent.length, 1);
  for (const listener of listeners) listener({ type: "server_memory" });
  assert.equal(timers.pending(), 1, "only the heartbeat");
  for (const listener of listeners) listener({ type: "terminals" });
  assert.equal(timers.pending(), 2);
  stream.close();
});

test("stream: a heartbeat that finds the hub session gone ends the stream", () => {
  const timers = fakeTimers();
  let authorized = true;
  let ended = 0;
  const { tracker } = setup();
  const stream = createHubStatusStream({
    tracker, bus: { subscribe: () => () => {} }, subscribeRunning: () => () => {}, send: () => {},
    stillAuthorized: () => authorized, onEnd: () => { ended += 1; stream.close(); }, timers,
  });
  authorized = false;
  timers.fire(30_000);
  assert.equal(ended, 1);
  assert.equal(timers.pending(), 0);
});

test("stream: a second connection right after a failed first lookup gets the running session too", async () => {
  const { open, event, timers, sent, clock, state } = streamSetup({ runningSessionIds: ["s1"], sessions: null });
  timers.fire(200); await settle();
  clock.now += 200;
  open();
  timers.fire(200); await settle();
  await event();
  assert.deepEqual(sent.map(placed), [["idle,idle", 1], ["idle,idle", 1]], "one summary per connection, never idle with nothing running");
  state.sessions = [session("s1")];
  clock.now += 5_000;
  await event();
  assert.deepEqual(sent.slice(2).map(placed), [["working,idle", 0], ["working,idle", 0]]);
});

test("stream: a burst while inputs fail logs each input once per 5 s, also before its first good read", async () => {
  const { event, sent, clock, state } = streamSetup({ runningSessionIds: ["s1"], sessions: null, terminalsFail: true });
  for (let i = 0; i < 10; i += 1) { await event(); clock.now += 200; }
  assert.deepEqual([...state.errors].sort(), ["sessions", "terminals"]);
  assert.equal(sent.length, 0, "held back until every status was read once");
  clock.now = T0 + 5_000;
  await event();
  assert.deepEqual([...state.errors].sort(), ["sessions", "sessions", "terminals", "terminals"]);
  state.terminalsFail = false;
  await event();
  assert.equal(sent.length, 1);
});

test("a failed project list keeps the old list while other inputs keep updating", async () => {
  const { clock, state, tracker } = setup({ terminals: [terminal("t1", "/repo/a")] });
  assert.equal((await tracker.update()).projects[0].state, "working");
  state.catalogFails = true;
  state.terminals = [terminal("t1", "/repo/a", { activity: "approval" })];
  const summary = await tracker.update();
  assert.equal(summary.projects.length, 2, "the old list is kept");
  assert.equal(summary.projects[0].state, "approval");
  assert.ok(tracker.nextExpiry() <= clock.now + 5000, "a retry is armed");
});

test("a project list that never read holds the summary back", async () => {
  const { state, tracker } = setup();
  state.catalogFails = true;
  assert.equal(await tracker.update(), null);
});

test("a failed session lookup keeps the previous map, lets other inputs through and is retried only after 5 s", async () => {
  const { clock, calls, state, tracker } = setup({ runningSessionIds: ["s1"], terminals: [terminal("t1", "/repo/b")] });
  assert.equal((await tracker.update()).projects[0].working, 1);
  assert.equal(calls.list, 1);
  state.runningSessionIds = ["s1", "new"];
  clock.now += 31_000;
  state.sessions = null;
  state.terminals = [terminal("t1", "/repo/b", { activity: "approval" })];
  const summary = await tracker.update();
  assert.equal(calls.list, 2);
  assert.equal(summary.projects[0].working, 1, "the known session keeps its state");
  assert.equal(summary.other.working, 1, "the new one has no project yet");
  assert.equal(summary.projects[1].state, "approval", "the terminal change is sent");
  for (let i = 0; i < 10; i += 1) { clock.now += 100; await tracker.update(); }
  assert.equal(calls.list, 2, "no lookup inside 5 s");
  state.sessions = [session("s1"), session("new")];
  clock.now += 5_000;
  await tracker.update();
  assert.equal(calls.list, 3);
});

test("a failing input's old value is not sent after a long gap without viewers", async () => {
  const { clock, state, tracker } = setup();
  const leave = connect(tracker);
  await tracker.update();
  leave();
  clock.now += 31_000;
  state.catalogFails = true;
  connect(tracker);
  assert.equal(await tracker.update(), null);
});

test("a failing input is logged once per retry, however often it is read", async () => {
  const { clock, state, tracker } = setup({ runningSessionIds: ["s1"] });
  await tracker.update();
  state.catalogFails = true;
  state.terminalsFail = true;
  for (let i = 0; i < 5; i += 1) { clock.now += 100; await tracker.update(); }
  assert.deepEqual([...state.errors].sort(), ["catalogProjects", "terminals"]);
  clock.now += 5_000;
  await tracker.update();
  assert.equal(state.errors.length, 4, "again after a retry period");
});

test("the status route sends a comment at once, also when it has no summary to send", async () => {
  // test-env.cjs points both files at a temporary directory.
  writeFileSync(process.env.PI_WEB_PROJECTS_FILE, "damaged");
  const hubGrants = require("../server/hub-grants.cjs");
  const { grantId, secret } = hubGrants.redeemLinkToken(hubGrants.createLinkToken().token, { hubName: "hub", address: "127.0.0.1" });
  const { token } = hubGrants.openSession(grantId, secret, { origin: "127.0.0.1" });
  const { GET } = await jiti.import("../app/api/hub-link/status/route.ts");
  const response = await GET(new Request("http://localhost/api/hub-link/status", { headers: { cookie: `pi_web_session=${token}` } }));
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  // Next holds the headers back until this first chunk.
  const first = await Promise.race([reader.read(), new Promise((resolve) => setTimeout(resolve, 1000, { value: null }))]);
  await reader.cancel();
  assert.equal(first.value && new TextDecoder().decode(first.value), ":\n\n");
});

test("Bots are listed apart from the projects, and their chats still count for the machine", async () => {
  const folder = "/home/me/.tianforge/bots/lead-0a1b2c/workspace";
  const bot = { workspace: folder, name: "Lead", paused: false, description: "Keeps both sides together", grants: [], works: [] };
  const { state, tracker } = setup({ runningSessionIds: ["chat"], sessions: [session("chat", { cwd: folder, projectRoot: folder })], bots: [bot] });
  let summary = await tracker.update();
  assert.deepEqual(summary.projects.map(({ projectRoot }) => projectRoot), ["/repo/a", "/repo/b"]);
  assert.deepEqual(summary.bots, [{ projectRoot: folder, label: "Lead", state: "working", text: "Working", parts:[["working",0]] }]);
  assert.equal(summary.other.working, 1);
  state.runningSessionIds = [];
  state.bots = [{ ...bot, works: [{ status: "waiting_user" }, { status: "running" }] }];
  summary = await tracker.update();
  assert.deepEqual(summary.bots, [{ projectRoot: folder, label: "Lead", state: "approval", text: "1 needs you · 1 running", parts:[["needsYou",1],["running",1]] }]);
  state.bots = [];
  assert.equal("bots" in await tracker.update(), false);
});
