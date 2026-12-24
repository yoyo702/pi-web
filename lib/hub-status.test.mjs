import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createHubStatusTracker } = await jiti.import("./hub-status.ts");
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
    listSessions: async () => { calls.list += 1; return state.sessions; },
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

test("a reconnect inside the window keeps completions; a long gap invents none", async () => {
  const { clock, state, tracker } = setup({ terminals: [terminal("t1", "/repo/a")] });
  await tracker.update();
  state.terminals = [];
  clock.now += 10_000;
  assert.equal((await tracker.update()).projects[0].state, "completed");
  state.terminals = [terminal("t2", "/repo/a")];
  await tracker.update();
  state.terminals = [];
  clock.now += 60_000;
  assert.equal((await tracker.update()).projects[0].state, "idle");
});
