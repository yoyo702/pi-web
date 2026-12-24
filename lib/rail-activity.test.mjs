import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  activityTarget,
  agentsAreWorking,
  computeRailActivity,
  groupClosedProjectActivity,
  groupRailActivity,
  sessionActivityLabel,
  terminalActivityLabel,
  terminalIsBusy,
  RECENTLY_COMPLETED_MS,
  ENDED_TERMINAL_MS,
} = await jiti.import("./rail-activity.ts");

const NOW = Date.parse("2026-09-24T12:00:00.000Z");
const terminal = (id, overrides = {}) => ({
  id, title: `Terminal ${id}`, provider: "shell", state: "running", exitCode: null, cwd: "/repo/a",
  pid: 1, permissionMode: "confirm", launchMode: "new", noAltScreen: false, cols: 80, rows: 24,
  createdAt: "2026-09-24T11:00:00.000Z", endedAt: null, signal: null, bufferBytes: 0, bufferTruncated: false, history: [],
  ...overrides,
});
const session = (id, overrides = {}) => ({
  id, path: `/sessions/${id}.jsonl`, cwd: "/repo/a/worktree", projectRoot: "/repo/a", created: "", modified: "", messageCount: 1, firstMessage: "Fix the flaky test", ...overrides,
});
const workspaces = [
  { id: "/repo/a", projectRoot: "/repo/a", cwd: "/repo/a", label: "a", sessionId: null, lastActive: 1 },
  { id: "/repo/b", projectRoot: "/repo/b", cwd: "/repo/b", label: "b", sessionId: null, lastActive: 0 },
];
const empty = { terminals: [], runningSessionIds: [], codexRuntimes: [], sessionsById: new Map(), previousRunning: null, completed: new Map(), now: NOW };

test("read questions stay on their workspace after the completed window and clear only when answered or dismissed", () => {
  const notification = { id: "n1", kind: "pi", targetId: "s1", event: "completed", cwd: "/repo/a/worktree", projectRoot: "/repo/a", title: "Shadow", path: "/sessions/s1.jsonl", detail: "要我现在修改吗？", createdAt: NOW - 60_000, read: true, replyPending: true };
  const result = computeRailActivity({ ...empty, notifications: [notification] });
  assert.equal(result.running.size, 0, "a reply hint must not pretend the model still runs");
  const activity = groupRailActivity(result.items, workspaces)["/repo/a"];
  assert.equal(activity.approval, 1);
  assert.equal(activity.items[0].replyRequested, notification.detail);
  assert.equal(activityTarget(activity.items[0]).session.path, notification.path);
  assert.equal(computeRailActivity({ ...empty, notifications: [{ ...notification, replyPending: false }] }).items.length, 0);
  const busy = computeRailActivity({ ...empty, notifications: [notification], runningSessionIds: ["s1"], sessionsById: new Map([["s1", session("s1")]]) });
  assert.deepEqual(busy.items.map((item) => item.state), ["working"]);
});

test("lists running terminals, sessions, and Codex runtimes as items on their workspace", () => {
  const result = computeRailActivity({
    ...empty,
    terminals: [terminal("t1", { title: "Dev server" })],
    runningSessionIds: ["s1", "unknown"],
    sessionsById: new Map([["s1", session("s1", { name: "Refactor rail" })]]),
    codexRuntimes: [
      { threadId: "0123456789abcdef", cwd: "/repo/b", state: "approval" },
      { threadId: "fedcba9876543210", cwd: "/repo/b", state: "running" },
      { threadId: "idle-thread", cwd: "/repo/b", state: "idle" },
    ],
  });
  const grouped = groupRailActivity(result.items, workspaces);
  assert.deepEqual(grouped["/repo/a"].items.map((item) => [item.kind, item.label, item.state]), [
    ["terminal", "Dev server", "working"],
    ["pi", "Refactor rail", "working"],
  ]);
  assert.equal(grouped["/repo/a"].working, 2);
  assert.equal(grouped["/repo/a"].state, "working");
  assert.deepEqual(grouped["/repo/b"].items.map((item) => [item.kind, item.label, item.state]), [
    ["codex", "Codex chat · 01234567", "approval"],
    ["codex", "Codex chat · fedcba98", "working"],
  ]);
  assert.equal(grouped["/repo/b"].state, "approval");
  assert.equal(grouped["/repo/b"].approval, 1);
  assert.equal(result.nextExpiry, Infinity);
});

test("a Codex chat whose turn ended stays working while its sub-agents run", () => {
  const agent = (status) => ({ id: "child", name: "Mendel", status, startedAt: 0, updatedAt: 0 });
  const running = computeRailActivity({ ...empty, codexRuntimes: [{ threadId: "thread-1", cwd: "/repo/a", state: "idle", agents: [agent("running")] }] });
  assert.deepEqual(running.items.map((item) => [item.key, item.state]), [["codex:thread-1", "working"]]);
  const done = computeRailActivity({ ...empty, codexRuntimes: [{ threadId: "thread-1", cwd: "/repo/a", state: "idle", agents: [agent("completed")] }], previousRunning: running.running, completed: running.completed });
  assert.deepEqual(done.items.map((item) => [item.key, item.state, item.runtime.agents[0].status]), [["codex:thread-1", "completed", "completed"]]);
});

test("keeps finished items listed and openable for the recently-completed window", () => {
  const first = computeRailActivity({
    ...empty,
    runningSessionIds: ["s1"],
    sessionsById: new Map([["s1", session("s1")]]),
    codexRuntimes: [{ threadId: "thread-1", cwd: "/repo/a", state: "running" }],
  });
  const second = computeRailActivity({
    ...empty,
    sessionsById: new Map([["s1", session("s1")]]),
    codexRuntimes: [{ threadId: "thread-1", cwd: "/repo/a", state: "idle" }],
    previousRunning: first.running,
    completed: first.completed,
  });
  const activity = groupRailActivity(second.items, workspaces)["/repo/a"];
  assert.deepEqual(activity.items.map((item) => [item.key, item.state]), [["pi:s1", "completed"], ["codex:thread-1", "completed"]]);
  assert.equal(activity.items[0].label, "Fix the flaky test");
  assert.equal(activity.items[0].session.id, "s1");
  assert.equal(activity.items[1].runtime.state, "idle");
  assert.equal(activity.completed, 2);
  assert.equal(activity.state, "completed");
  assert.equal(second.nextExpiry, NOW + RECENTLY_COMPLETED_MS);

  // Still listed while the window lasts, gone once it lapses.
  const later = computeRailActivity({ ...empty, previousRunning: second.running, completed: second.completed, now: NOW + RECENTLY_COMPLETED_MS - 1 });
  assert.equal(later.items.length, 2);
  const expired = computeRailActivity({ ...empty, previousRunning: later.running, completed: later.completed, now: NOW + RECENTLY_COMPLETED_MS });
  assert.equal(expired.items.length, 0);
  assert.equal(expired.nextExpiry, Infinity);
});

test("drops a completed entry when the same item starts running again", () => {
  const first = computeRailActivity({ ...empty, runningSessionIds: ["s1"], sessionsById: new Map([["s1", session("s1")]]) });
  const stopped = computeRailActivity({ ...empty, sessionsById: new Map([["s1", session("s1")]]), previousRunning: first.running });
  assert.equal(stopped.items[0].state, "completed");
  const restarted = computeRailActivity({ ...empty, runningSessionIds: ["s1"], sessionsById: new Map([["s1", session("s1")]]), previousRunning: stopped.running, completed: stopped.completed });
  assert.deepEqual(restarted.items.map((item) => [item.key, item.state]), [["pi:s1", "working"]]);
});

test("a Claude or Codex terminal is listed while it works or waits for approval, and completes when it waits for the next message", () => {
  const claude = (activity, overrides = {}) => terminal("c1", { provider: "claude", title: "Claude terminal", activity, ...overrides });
  const idle = computeRailActivity({ ...empty, terminals: [claude("waiting")] });
  assert.deepEqual(idle.items, []);
  const approval = computeRailActivity({ ...empty, terminals: [claude("approval")], previousRunning: idle.running });
  assert.deepEqual(approval.items.map((item) => [item.key, item.state]), [["terminal:c1", "approval"]]);
  const working = computeRailActivity({ ...empty, terminals: [claude("working")], previousRunning: approval.running });
  assert.deepEqual(working.items.map((item) => [item.key, item.state]), [["terminal:c1", "working"]]);
  const finished = computeRailActivity({ ...empty, terminals: [claude("waiting")], previousRunning: working.running });
  assert.deepEqual(finished.items.map((item) => [item.key, item.state, item.terminal.activity]), [["terminal:c1", "completed", "waiting"]]);
  // Unknown (a shell, or a CLI that has not reported yet): working while it runs.
  assert.equal(computeRailActivity({ ...empty, terminals: [claude(null)] }).items[0].state, "working");
  assert.deepEqual(["waiting", "working", "approval", null].map((activity) => terminalIsBusy(claude(activity))), [false, true, true, true]);
  assert.equal(terminalIsBusy(claude("working", { state: "ended" })), false);
});

test("background refresh stays fast while an agent works, but not for an open shell or an idle chat", () => {
  const none = { runningSessionIds: null, terminals: null, codexRuntimes: null, claudeRuntimes: null };
  const claude = (activity) => terminal("c", { provider: "claude", activity });
  assert.equal(agentsAreWorking(none), false);
  assert.equal(agentsAreWorking({ ...none, runningSessionIds: ["s1"] }), true);
  assert.equal(agentsAreWorking({ ...none, codexRuntimes: [{ state: "running" }] }), true);
  assert.equal(agentsAreWorking({ ...none, claudeRuntimes: [{ state: "running" }] }), true);
  assert.equal(agentsAreWorking({ ...none, terminals: [claude("working")] }), true);
  assert.equal(agentsAreWorking({ runningSessionIds: [], terminals: [terminal("sh"), claude("waiting")], codexRuntimes: [{ state: "idle" }], claudeRuntimes: [{ state: "idle" }] }), false);
});

test("reports an ended terminal once, as failed or completed from its exit code", () => {
  const first = computeRailActivity({ ...empty, terminals: [terminal("ok"), terminal("bad")] });
  const endedAt = new Date(NOW).toISOString();
  const second = computeRailActivity({
    ...empty,
    terminals: [terminal("ok", { state: "ended", exitCode: 0, endedAt }), terminal("bad", { state: "ended", exitCode: 2, endedAt })],
    previousRunning: first.running,
    completed: first.completed,
  });
  const activity = groupRailActivity(second.items, workspaces)["/repo/a"];
  assert.deepEqual(activity.items.map((item) => [item.key, item.state]), [["terminal:bad", "failed"], ["terminal:ok", "completed"]]);
  assert.equal(activity.failed, 1);
  assert.equal(activity.completed, 1);
  assert.equal(activity.state, "failed");

  const old = computeRailActivity({ ...empty, terminals: [terminal("old", { state: "ended", exitCode: 1, endedAt: new Date(NOW - ENDED_TERMINAL_MS - 1).toISOString() })] });
  assert.equal(old.items.length, 0);
});

test("labels fall back like the workspace tabs and session list", () => {
  assert.equal(terminalActivityLabel({ title: "", provider: "shell" }), "Terminal");
  assert.equal(terminalActivityLabel({ provider: "codex" }), "codex terminal");
  assert.equal(sessionActivityLabel({ id: "abcdef123456", firstMessage: "" }), "abcdef12");
  assert.equal(sessionActivityLabel({ id: "x", name: "  ", firstMessage: "multi\nline   prompt" }), "multi line prompt");
});

test("activityTarget carries what the opener needs for each kind", () => {
  const result = computeRailActivity({
    ...empty,
    terminals: [terminal("t1")],
    runningSessionIds: ["s1"],
    sessionsById: new Map([["s1", session("s1")]]),
    codexRuntimes: [{ threadId: "th", cwd: "/repo/b", state: "running" }],
  });
  const targets = Object.fromEntries(result.items.map((item) => [item.kind, activityTarget(item)]));
  assert.deepEqual(targets.terminal, { kind: "terminal", id: "t1", cwd: "/repo/a" });
  assert.deepEqual(targets.codex, { kind: "codex", id: "th", cwd: "/repo/b" });
  assert.equal(targets.pi.session.path, "/sessions/s1.jsonl");
});

test("groups a terminal running in a non-active worktree onto its project's workspace via projectRoot", () => {
  const result = computeRailActivity({
    ...empty,
    terminals: [terminal("t1", { cwd: "/repo/worktrees/feature-x", projectRoot: "/repo/a" })],
  });
  const grouped = groupRailActivity(result.items, workspaces);
  const workspaceA = workspaces.find((w) => w.projectRoot === "/repo/a");
  assert.ok(workspaceA);
  assert.deepEqual(grouped[workspaceA.id].items.map((item) => item.id), ["t1"]);
  assert.equal(grouped[workspaceA.id].state, "working");
});

test("lists busy Claude chats with their title and opens them as Claude targets", () => {
  const result = computeRailActivity({
    ...empty,
    claudeRuntimes: [
      { sessionId: "c1", cwd: "/repo/b", title: "Review the parser", owner: "chat", state: "approval" },
      { sessionId: "0123456789", cwd: "/repo/b", title: null, owner: "chat", state: "running" },
      { sessionId: "idle", cwd: "/repo/b", owner: "chat", state: "idle" },
    ],
  });
  assert.deepEqual(result.items.map((item) => [item.key, item.label, item.state]), [
    ["claude:c1", "Review the parser", "approval"],
    ["claude:0123456789", "Claude chat · 01234567", "working"],
  ]);
  assert.deepEqual(activityTarget(result.items[0]), { kind: "claude", id: "c1", cwd: "/repo/b", title: "Review the parser" });
  const done = computeRailActivity({ ...empty, claudeRuntimes: [{ sessionId: "c1", cwd: "/repo/b", owner: "chat", state: "idle" }], previousRunning: result.running, completed: result.completed });
  assert.deepEqual(done.items.map((item) => [item.key, item.state]), [["claude:c1", "completed"], ["claude:0123456789", "completed"]]);
});

test("groups the items of projects not open in the rail by project, most urgent first", () => {
  const result = computeRailActivity({
    ...empty,
    terminals: [terminal("t1", { cwd: "/repo/c-worktrees/x", projectRoot: "/repo/c" })],
    codexRuntimes: [
      { threadId: "open", cwd: "/repo/a", state: "running" },
      { threadId: "c-thread", cwd: "/repo/c", projectRoot: "/repo/c", state: "running" },
      { threadId: "d-thread", cwd: "/repo/d", state: "approval" },
    ],
  });
  const closed = groupClosedProjectActivity(result.items, workspaces);
  assert.deepEqual(closed.map((project) => [project.root, project.activity.state, project.activity.items.map((item) => item.key)]), [
    ["/repo/d", "approval", ["codex:d-thread"]],
    ["/repo/c", "working", ["terminal:t1", "codex:c-thread"]],
  ]);
  assert.equal(closed[1].activity.working, 2);
  // An archived project only shows what still runs or waits.
  const finished = computeRailActivity({ ...empty, codexRuntimes: [{ threadId: "d-thread", cwd: "/repo/d", state: "idle" }], previousRunning: result.running, completed: result.completed });
  assert.deepEqual(groupClosedProjectActivity(finished.items, workspaces).map((project) => project.root), ["/repo/c", "/repo/d"]);
  assert.deepEqual(groupClosedProjectActivity(finished.items, workspaces, new Set(["/repo/c", "/repo/d"])).map((project) => project.root), []);
  assert.deepEqual(groupClosedProjectActivity(result.items, workspaces, new Set(["/repo/c", "/repo/d"])).map((project) => project.root), ["/repo/d", "/repo/c"]);
  assert.deepEqual(groupClosedProjectActivity(result.items, [...workspaces, { id: "/repo/c", projectRoot: "/repo/c", cwd: "/repo/c", label: "c", sessionId: null, lastActive: 0 }, { id: "/repo/d", projectRoot: "/repo/d", cwd: "/repo/d", label: "d", sessionId: null, lastActive: 0 }]), []);
});
