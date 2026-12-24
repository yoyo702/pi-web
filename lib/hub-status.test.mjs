import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createHubStatusTracker, createHubStatusLoop, createHubStatusStream, keepLastGood } = await jiti.import("./hub-status.ts");
const { computeRailActivity, groupRailActivity, RECENTLY_COMPLETED_MS } = await jiti.import("./rail-activity.ts");

const T0 = Date.parse("2026-09-24T12:00:00.000Z");
const session = (id, overrides = {}) => ({ id, path: `/s/${id}.jsonl`, cwd: "/repo/a/wt", projectRoot: "/repo/a", created: "", modified: "", messageCount: 1, name: "Secret title", firstMessage: "Secret prompt", ...overrides });
const catalog = [{ projectRoot: "/repo/a", label: "a" }, { projectRoot: "/repo/b", label: "b" }];
const terminal = (id, cwd, overrides = {}) => ({ id, title: "Secret terminal", provider: "claude", state: "running", activity: "working", cwd, exitCode: null, endedAt: null, ...overrides });

function setup(initial = {}) {
  const clock = { now: T0 };
  const calls = { list: 0 };
  const state = { terminals: [], runningSessionIds: [], codexRuntimes: [], claudeRuntimes: [], notifications: [], sessions: [session("s1")], archived: new Set(), ...initial };
  const tracker = createHubStatusTracker({
    status: () => state,
    listSessions: async () => { calls.list += 1; await state.listGate; if (!state.sessions) throw new Error("scan failed"); return state.sessions; },
    catalogProjects: () => catalog,
    archivedRoots: () => state.archived,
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

test("a failed read keeps the last good value and arms a retry instead of reporting false status", async () => {
  const { clock, state, tracker } = setup({ terminals: [terminal("t1", "/repo/a"), terminal("t2", "/repo/b", { activity: "approval" })] });
  let fail = false;
  const reads = keepLastGood(() => { if (fail) throw new Error("bad"); return state.terminals; });
  const bad = [];
  const flaky = createHubStatusTracker({
    status: () => { const { value, stale } = reads((error) => bad.push(error)); return { ...state, terminals: value, stale }; },
    listSessions: async () => [], catalogProjects: () => catalog, archivedRoots: () => new Set(),
    machine: () => ({ name: "box", version: "1" }), now: () => clock.now,
  });
  const states = (summary) => summary.projects.map((p) => p.state).join();
  assert.equal(states(await flaky.update()), "working,approval");
  fail = true;
  assert.equal(states(await flaky.update()), "working,approval", "a failed read must not look like the work ended");
  assert.ok(bad.length > 0, "the failure is reported");
  assert.ok(flaky.nextExpiry() <= clock.now + 5000, "a retry is armed");
  fail = false;
  await flaky.update();
  assert.equal(states(await flaky.update()), "working,approval");
  void tracker;
});

test("a kind that never read successfully has no value to keep: the failure surfaces", () => {
  const reads = keepLastGood(() => { throw new Error("bad"); });
  assert.throws(() => reads(), /bad/);
});

test("a failed session lookup is not reported as an idle running session, and is retried", async () => {
  const { clock, state, tracker } = setup({ runningSessionIds: ["s1"] });
  state.sessions = null;
  await assert.rejects(tracker.update());
  state.sessions = [session("s1")];
  assert.equal((await tracker.update()).projects[0].working, 1, "the lookup is not held back by the 30 s throttle");
  void clock;
});

function streamSetup() {
  const timers = fakeTimers();
  const listeners = new Set();
  const running = new Set();
  const sent = [];
  const { tracker, state } = setup();
  const stream = createHubStatusStream({
    tracker,
    bus: { subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); } },
    subscribeRunning: (listener) => { running.add(listener); return () => running.delete(listener); },
    send: (summary) => sent.push(summary),
    stillAuthorized: () => true,
    onEnd: () => {},
    timers,
  });
  return { stream, listeners, running, timers, sent, tracker, state };
}

test("stream: closing removes the subscriptions, the timers and the viewer, and closing again changes nothing", async () => {
  const { stream, listeners, running, timers, tracker } = streamSetup();
  assert.equal(listeners.size, 1);
  assert.equal(running.size, 1);
  assert.equal(tracker.viewerCount(), 1);
  assert.ok(timers.pending() > 0, "heartbeat and first summary are armed");
  stream.close();
  assert.equal(listeners.size, 0);
  assert.equal(running.size, 0);
  assert.equal(timers.pending(), 0);
  assert.equal(tracker.viewerCount(), 0);
  stream.close();
  assert.equal(tracker.viewerCount(), 0);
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
