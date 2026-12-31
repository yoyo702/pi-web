import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createJiti } from "jiti";

// Phase 3 auto-advance: wakes for a task's main Pi chat, persisted and delivered through injected
// fakes of the rpc-manager functions (no SDK session, no model request).
const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const { createWakeDispatcher, wakeMessage, DEV_TASK_WAKE, noteJobEnd, resetJobFailures, MAX_FAILED_JOB_WAKES, replyPendingIn } = await jiti.import("./dev-tasks-wake.ts");
const require = createRequire(import.meta.url);
const { createWakeStore, MAX_WAKES } = require("../server/dev-tasks-wakes-store.cjs");

const SESSION = "wake-main";
const CWD = "/tmp/project";

function tempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-dev-tasks-wakes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "wakes.json");
  return { file, store: createWakeStore(() => file) };
}

// A task record as the core returns it; `blocked` stands in for canProceed reasons (paused, budget…).
function fakeCore(tasks) {
  return {
    show(_cwd, id) {
      const task = tasks.get(id);
      if (!task) { const error = new Error("Task not found"); error.status = 404; throw error; }
      return task;
    },
    canProceed: (task) => task.blocked ?? [],
  };
}
const taskRecord = (id, more = {}) => ({ schemaVersion: 2, id, title: `Task ${id}`, status: "in_progress", autoAdvance: true, mainSession: { engine: "pi", id: SESSION }, ...more });

// A live wrapper fake: pending UI requests, a run state, sent commands and its event listeners.
// `outcome` simulates what follows a wake prompt: "deliver" (its user message reaches the transcript,
// then the run settles), "error" (prompt_error for its sequence) or "manual" (the test emits events).
function fakeSession({ pending = [], state = "idle", fail, outcome = "deliver" } = {}) {
  const listeners = new Set(), destroy = new Set();
  let sequence = 0;
  const session = {
    pending, state, outcome, sent: [],
    getPendingUiRequests: () => session.pending,
    wakeState: () => session.state,
    async send(command) {
      if (fail) { const error = fail(); if (error) throw error; }
      session.sent.push(command);
      const promptSequence = ++sequence;
      const mode = session.outcome;
      setTimeout(() => {
        if (mode === "deliver") {
          session.emit({ type: "message_end", message: { role: "user", content: [{ type: "text", text: command.message }] } });
          session.emit({ type: "agent_settled" });
          session.emit({ type: "prompt_done", promptSequence });
        } else if (mode === "error") session.emit({ type: "prompt_error", promptSequence, errorMessage: "boom" });
      }, 1);
      return { promptSequence };
    },
    onEvent(listener) { listeners.add(listener); for (const request of session.pending) listener(request); return () => listeners.delete(listener); },
    onDestroy(cb) { destroy.add(cb); return () => destroy.delete(cb); },
    emit(event) { for (const listener of [...listeners]) listener(event); },
    destroy() { for (const cb of [...destroy]) cb(); },
    listenerCount: () => listeners.size,
  };
  return session;
}

function changeSignal() {
  const listeners = new Set();
  return { subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); }, fire: () => { for (const listener of listeners) listener(); } };
}

function harness(t, { tasks = new Map([["task-a", taskRecord("task-a")]]), live, start, now, store, more = {} } = {}) {
  const storage = store ?? tempStore(t);
  const started = [];
  const deps = {
    store: storage.store,
    core: () => fakeCore(tasks),
    live: async (id) => live?.(id),
    start: async (id) => { started.push(id); if (!start) throw Object.assign(new Error("no runtime"), { status: 503 }); return start(id); },
    coalesceMs: 0, backoffMs: 5, now, warn: () => {}, ...more,
  };
  const dispatcher = createWakeDispatcher(deps);
  t.after(() => dispatcher.stop());
  return { dispatcher, tasks, started, ...storage };
}

test("the store persists wakes 0600, merges reasons per (session, task) and caps the file", (t) => {
  const { file, store } = tempStore(t);
  store.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "first" });
  store.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "second" });
  store.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "first" });
  store.enqueue({ cwd: CWD, taskId: "task-b", sessionId: SESSION, reason: "other" });
  const entries = store.list();
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[0].reasons, ["first", "second"]);
  assert.ok(entries[0].id && entries[0].createdAt);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  // Consuming the delivered reasons keeps reasons added meanwhile.
  store.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "third" });
  store.consume(entries[0].id, ["first", "second"]);
  assert.deepEqual(store.list().find((entry) => entry.taskId === "task-a").reasons, ["third"]);
  store.consume(entries[0].id, ["third"]);
  assert.deepEqual(store.list().map((entry) => entry.taskId), ["task-b"]);
  for (let index = 0; index < MAX_WAKES + 5; index++) store.enqueue({ cwd: CWD, taskId: `t-${index}`, sessionId: SESSION, reason: "r" });
  assert.equal(store.list().length, MAX_WAKES);
  assert.equal(store.list().at(-1).taskId, `t-${MAX_WAKES + 4}`, "the oldest wakes are dropped first");
  // A damaged file is ignored rather than breaking every enqueue.
  writeFileSync(file, "{broken");
  assert.deepEqual(store.list(), []);
  store.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "again" });
  assert.equal(JSON.parse(readFileSync(file, "utf8")).entries.length, 1);
});

test("a pending question holds the wake; it is delivered once after the question closes", async (t) => {
  const session = fakeSession({ pending: [{ type: "extension_ui_request", id: "q1", method: "select" }] });
  const h = harness(t, { live: () => session });
  h.dispatcher.start();
  h.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "子 Spec alpha 的实施子 Agent 已结束：completed" });
  await h.dispatcher.idle();
  assert.equal(session.sent.length, 0, "never answers around an open question");
  assert.equal(h.store.list().length, 1);
  // An unrelated event while the question is still open changes nothing.
  session.emit({ type: "agent_end" });
  await h.dispatcher.idle();
  assert.equal(session.sent.length, 0);
  session.pending = [];
  session.emit({ type: "extension_ui_closed", id: "q1" });
  await h.dispatcher.idle();
  assert.equal(session.sent.length, 1);
  assert.equal(session.sent[0].type, "prompt");
  assert.match(session.sent[0].message, /^【自动推进】/);
  assert.match(session.sent[0].message, /dev_task_status/);
  assert.match(session.sent[0].message, /实施子 Agent 已结束/);
  assert.deepEqual(h.store.list(), [], "delivered wakes are removed");
  session.emit({ type: "agent_settled" });
  await h.dispatcher.idle();
  assert.equal(session.sent.length, 1, "delivered once");
  assert.equal(session.listenerCount(), 0, "the waiter unsubscribed");
});

test("a wake is a marked prompt queued as a follow-up while streaming; a busy chat (compaction, shell) waits for it to settle", async (t) => {
  const session = fakeSession({ state: "streaming" });
  const h = harness(t, { live: () => session });
  h.dispatcher.start();
  h.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "r1" });
  await h.dispatcher.idle();
  assert.deepEqual(session.sent.map((command) => [command.type, command.streamingBehavior, command[DEV_TASK_WAKE]]), [["prompt", "followUp", true]]);

  session.state = "busy";
  h.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "r2" });
  await h.dispatcher.idle();
  assert.equal(session.sent.length, 1);
  session.state = "idle";
  session.emit({ type: "prompt_done" });
  await h.dispatcher.idle();
  assert.deepEqual(session.sent.map((command) => command.type), ["prompt", "prompt"]);
});

test("an unloaded main chat is cold-started and prompted", async (t) => {
  const session = fakeSession();
  const h = harness(t, { live: () => undefined, start: () => session });
  h.dispatcher.start();
  h.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "用户确认了方案" });
  await h.dispatcher.idle();
  assert.deepEqual(h.started, [SESSION]);
  assert.deepEqual(session.sent.map((command) => command.type), ["prompt"]);
  assert.deepEqual(h.store.list(), []);
});

test("memory pressure (503) keeps the wake and retries with backoff; it is delivered once the start succeeds", async (t) => {
  const session = fakeSession();
  let failures = 2;
  const h = harness(t, { live: () => undefined, start: () => {
    if (failures-- > 0) throw Object.assign(new Error("Server memory is high"), { status: 503 });
    return session;
  } });
  h.dispatcher.start();
  h.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "r" });
  await h.dispatcher.idle();
  assert.equal(h.started.length, 3);
  assert.equal(session.sent.length, 1);
  assert.deepEqual(h.store.list(), []);
});

test("a wake that cannot be delivered for 24 hours is given up", async (t) => {
  let clock = 0;
  const h = harness(t, { live: () => undefined, start: () => { clock += 13 * 3600_000; throw Object.assign(new Error("busy"), { status: 503 }); }, now: () => clock });
  h.dispatcher.start();
  h.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "r" });
  await h.dispatcher.idle();
  assert.equal(h.started.length, 3, "13 h, 26 h: the third failure is past 24 hours");
  assert.deepEqual(h.store.list(), []);
});

test("a paused, over-budget or manual task keeps its wake until retryWakes finds it may proceed", async (t) => {
  const session = fakeSession();
  const tasks = new Map([["task-a", taskRecord("task-a", { blocked: ["任务已暂停"] })], ["task-m", taskRecord("task-m", { autoAdvance: false })]]);
  const h = harness(t, { tasks, live: () => session });
  h.dispatcher.start();
  h.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "r" });
  h.dispatcher.enqueue({ cwd: CWD, taskId: "task-m", sessionId: SESSION, reason: "m" });
  await h.dispatcher.idle();
  assert.equal(session.sent.length, 0);
  assert.equal(h.store.list().length, 2);
  tasks.set("task-a", taskRecord("task-a", { blocked: ["预算已用完：调用 300/300"] }));
  h.dispatcher.retryWakes("task-a");
  await h.dispatcher.idle();
  assert.equal(session.sent.length, 0, "budget still exhausted");
  tasks.set("task-a", taskRecord("task-a"));
  h.dispatcher.retryWakes("task-a");
  await h.dispatcher.idle();
  assert.equal(session.sent.length, 1);
  assert.doesNotMatch(session.sent[0].message, /task-m/, "the manual task is not advanced");
  assert.deepEqual(h.store.list().map((entry) => entry.taskId), ["task-m"]);
});

test("wakes of ended or missing tasks are dropped", async (t) => {
  const session = fakeSession();
  const tasks = new Map([["task-done", taskRecord("task-done", { status: "cancelled", blocked: ["任务已取消"] })], ["task-other", taskRecord("task-other", { mainSession: { engine: "pi", id: "elsewhere" } })]]);
  const h = harness(t, { tasks, live: () => session });
  h.dispatcher.start();
  for (const taskId of ["task-done", "task-gone", "task-other"]) h.dispatcher.enqueue({ cwd: CWD, taskId, sessionId: SESSION, reason: "r" });
  await h.dispatcher.idle();
  assert.equal(session.sent.length, 0);
  assert.deepEqual(h.store.list(), []);
});

test("after a restart pending wakes are delivered exactly once", async (t) => {
  const storage = tempStore(t);
  storage.store.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "子 Agent 被中断" });
  const session = fakeSession();
  // Before start (the server has not listened yet) nothing is delivered.
  const h = harness(t, { store: storage, live: () => session });
  await h.dispatcher.idle();
  assert.equal(session.sent.length, 0);
  h.dispatcher.start();
  h.dispatcher.start();
  await h.dispatcher.idle();
  assert.equal(session.sent.length, 1);
  const again = harness(t, { store: storage, live: () => session });
  again.dispatcher.start();
  await again.dispatcher.idle();
  assert.equal(session.sent.length, 1, "nothing left to resend");
});

test("several reasons and tasks for one chat are coalesced into one wake; one wake in flight per chat", async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const session = fakeSession();
  const send = session.send;
  let calls = 0;
  session.send = async (command) => { calls++; if (calls === 1) await gate; return send(command); };
  const tasks = new Map([["task-a", taskRecord("task-a")], ["task-b", taskRecord("task-b")]]);
  const h = harness(t, { tasks, live: () => session });
  h.dispatcher.stop();
  const coalescing = createWakeDispatcher({ store: h.store, core: () => fakeCore(tasks), live: async () => session, start: async () => session, coalesceMs: 20, backoffMs: 5, warn: () => {} });
  t.after(() => coalescing.stop());
  coalescing.start();
  coalescing.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "alpha 结束" });
  coalescing.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "beta 结束" });
  coalescing.enqueue({ cwd: CWD, taskId: "task-b", sessionId: SESSION, reason: "用户通过了 gamma" });
  await new Promise((resolve) => setTimeout(resolve, 40));
  // A wake arriving while the first is in flight waits for it instead of sending in parallel.
  coalescing.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "late" });
  coalescing.deliver(SESSION);
  assert.equal(calls, 1);
  release();
  await coalescing.idle();
  assert.equal(session.sent.length, 2);
  const [first, second] = session.sent.map((command) => command.message);
  assert.match(first, /alpha 结束[\s\S]*beta 结束/);
  assert.match(first, /task-b[\s\S]*用户通过了 gamma/);
  assert.equal(first.match(/【自动推进】/g).length, 1);
  assert.match(second, /late/);
  assert.doesNotMatch(second, /alpha 结束/);
  assert.deepEqual(h.store.list(), []);
});

test("PI_WEB_DEV_TASKS_WAKES_DISABLED keeps wakes without delivering", async (t) => {
  const session = fakeSession();
  const h = harness(t, { live: () => session });
  process.env.PI_WEB_DEV_TASKS_WAKES_DISABLED = "1";
  t.after(() => { delete process.env.PI_WEB_DEV_TASKS_WAKES_DISABLED; });
  h.dispatcher.start();
  h.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "r" });
  await h.dispatcher.idle();
  assert.equal(session.sent.length, 0);
  assert.equal(h.store.list().length, 1);
});

test("wakeMessage lists reasons per task and asks for dev_task_status first", () => {
  const text = wakeMessage([{ task: { id: "task-a", title: "登录改造" }, reasons: ["子 Spec alpha 的审查子 Agent 已结束：failed"] }]);
  assert.match(text, /^【自动推进】/);
  assert.match(text, /登录改造/);
  assert.match(text, /dev_task_status \{taskId: "task-a"\}/);
  assert.match(text, /- 子 Spec alpha 的审查子 Agent 已结束：failed/);
});

test("I2: a prompt_error after the send keeps the reasons and the wake is sent again", async (t) => {
  const session = fakeSession({ outcome: "error" });
  const progress = [];
  const h = harness(t, { live: () => session, more: { onAttempt(entries) {
    progress.push(entries.map(entry => entry.taskId));
    return () => progress.push("released");
  } } });
  h.dispatcher.start();
  h.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "alpha 结束" });
  await new Promise((resolve) => setTimeout(resolve, 3));
  session.outcome = "deliver";
  await h.dispatcher.idle();
  assert.equal(session.sent.length, 2);
  assert.match(session.sent[1].message, /alpha 结束/);
  assert.deepEqual(progress, [["task-a"], "released", ["task-a"], "released"]);
  assert.deepEqual(h.store.list(), []);
});

test("I2: a wake that settles without reaching the transcript (dropped from a queue) is retried; acceptance then settling delivers", async (t) => {
  const session = fakeSession({ outcome: "manual", state: "streaming" });
  const h = harness(t, { live: () => session });
  h.dispatcher.start();
  h.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "r" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(session.sent.length, 1);
  assert.equal(h.store.list().length, 1, "not consumed while the run is going");
  session.state = "idle";
  session.emit({ type: "agent_settled" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(h.store.list().length, 1, "dropped wake stays pending");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(session.sent.length, 2, "sent again after backoff");
  session.emit({ type: "message_end", message: { role: "user", content: session.sent[1].message } });
  // A provider failure reported as an assistant errorMessage still counts as delivered.
  session.emit({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "429" } });
  session.emit({ type: "agent_settled" });
  await h.dispatcher.idle();
  assert.deepEqual(h.store.list(), []);
});

test("I3: waiting on a busy chat resumes on the running-change signal, a finished context recovery, or the bounded re-check", async (t) => {
  for (const trigger of ["signal", "context_recovery", "recheck"]) {
    const session = fakeSession({ state: "busy" });
    const signal = changeSignal();
    const h = harness(t, { live: () => session, more: { subscribeChanges: signal.subscribe, recheckMs: trigger === "recheck" ? 10 : 60_000, recheckMax: 3 } });
    h.dispatcher.start();
    h.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: trigger });
    await h.dispatcher.idle();
    assert.equal(session.sent.length, 0, trigger);
    session.state = "idle";
    if (trigger === "signal") signal.fire();
    if (trigger === "context_recovery") session.emit({ type: "context_recovery", progress: { status: "completed" } });
    if (trigger === "recheck") await new Promise((resolve) => setTimeout(resolve, 25));
    await h.dispatcher.idle();
    assert.equal(session.sent.length, 1, trigger);
    h.dispatcher.stop();
  }
});

test("I4: a pending-reply reminder holds the wake until it is resolved", async (t) => {
  const session = fakeSession();
  const signal = changeSignal();
  let replyPending = true;
  const h = harness(t, { live: () => session, more: { replyPending: () => replyPending, subscribeChanges: signal.subscribe, recheckMs: 60_000 } });
  h.dispatcher.start();
  h.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "r" });
  await h.dispatcher.idle();
  signal.fire();
  await h.dispatcher.idle();
  assert.equal(session.sent.length, 0);
  replyPending = false;
  signal.fire();
  await h.dispatcher.idle();
  assert.equal(session.sent.length, 1);
});

test("a chat that no longer exists (404) drops its wakes", async (t) => {
  const h = harness(t, { live: () => undefined, start: () => { throw Object.assign(new Error("Session not found"), { status: 404 }); } });
  h.dispatcher.start();
  h.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "r" });
  await h.dispatcher.idle();
  assert.equal(h.started.length, 1);
  assert.deepEqual(h.store.list(), []);
});

test("I6: the user's Stop consumes a queued wake (never re-sent) and holds the chat's wakes until the next user prompt", async (t) => {
  const session = fakeSession({ outcome: "manual", state: "streaming" });
  const h = harness(t, { live: () => session });
  h.dispatcher.start();
  h.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "alpha 结束" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(session.sent.length, 1, "queued behind the running turn");
  // The user presses Stop: the wrapper reports it before the run settles.
  h.dispatcher.userAction(SESSION, "abort");
  session.state = "idle";
  session.emit({ type: "prompt_done" });
  session.emit({ type: "agent_settled" });
  await h.dispatcher.idle();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(session.sent.length, 1, "the stopped wake is not re-sent (its queued copy is the only delivery)");
  assert.deepEqual(h.store.list(), [], "consumed");
  // Later job ends are held while the user has stopped the chat.
  session.outcome = "deliver";
  h.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "beta 结束" });
  await h.dispatcher.idle();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(session.sent.length, 1);
  assert.equal(h.store.list().length, 1);
  // The user's next ordinary prompt releases the hold: the held wake goes out once.
  h.dispatcher.userAction(SESSION, "prompt");
  await h.dispatcher.idle();
  assert.equal(session.sent.length, 2);
  assert.match(session.sent[1].message, /beta 结束/);
  assert.doesNotMatch(session.sent[1].message, /alpha 结束/);
  h.dispatcher.userAction(SESSION, "prompt");
  await h.dispatcher.idle();
  assert.equal(session.sent.length, 2, "no duplicate");
});

test("I6: a Stop hold is persisted: after a restart held wakes stay undelivered until the user's next prompt", async (t) => {
  const storage = tempStore(t);
  const session = fakeSession();
  const before = harness(t, { store: storage, live: () => session });
  before.dispatcher.start();
  before.dispatcher.userAction(SESSION, "abort");
  before.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "held job" });
  await before.dispatcher.idle();
  before.dispatcher.stop();
  assert.equal(session.sent.length, 0);
  assert.equal(storage.store.isHeld(SESSION), true);
  assert.equal(JSON.parse(readFileSync(storage.file, "utf8")).holds[SESSION] !== undefined, true);
  // Simulated restart: a new dispatcher over the same file.
  const after = harness(t, { store: storage, live: () => session });
  after.dispatcher.start();
  await after.dispatcher.idle();
  assert.equal(session.sent.length, 0, "the startup scan does not deliver held wakes");
  after.dispatcher.userAction(SESSION, "prompt");
  await after.dispatcher.idle();
  assert.equal(session.sent.length, 1);
  assert.match(session.sent[0].message, /held job/);
  assert.equal(storage.store.isHeld(SESSION), false);
  after.dispatcher.userAction(SESSION, "prompt");
  await after.dispatcher.idle();
  assert.equal(session.sent.length, 1, "delivered once");
});

test("I6: a card action for the task releases a Stop hold", async (t) => {
  const session = fakeSession();
  const h = harness(t, { live: () => session });
  h.dispatcher.start();
  h.dispatcher.userAction(SESSION, "abort");
  h.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "job" });
  await h.dispatcher.idle();
  assert.equal(session.sent.length, 0);
  h.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "用户通过了 alpha", userAction: true });
  await h.dispatcher.idle();
  assert.equal(session.sent.length, 1);
  assert.match(session.sent[0].message, /job[\s\S]*用户通过了 alpha/);
});

test("replyPendingIn follows only the chat's latest notification", () => {
  // Newest first, as notifications.list() returns them.
  const list = [
    { kind: "pi", targetId: "a", replyPending: false },
    { kind: "pi", targetId: "a", replyPending: true },
    { kind: "pi", targetId: "b", replyPending: true },
    { kind: "codex", targetId: "c", replyPending: true },
  ];
  assert.equal(replyPendingIn(list, "a"), false, "an older reminder no longer counts");
  assert.equal(replyPendingIn(list, "b"), true);
  assert.equal(replyPendingIn(list, "c"), false);
  assert.equal(replyPendingIn(list, "none"), false);
});

test("consecutive failed job ends are counted per task; a completed job or a user action resets them", () => {
  const counts = Array.from({ length: MAX_FAILED_JOB_WAKES + 1 }, (_, index) => noteJobEnd("cap-task", index % 2 ? "timed_out" : "failed"));
  assert.deepEqual(counts, [1, 2, 3, 4, 5, 6]);
  assert.equal(noteJobEnd("cap-task", "interrupted"), 6, "interruptions neither count nor reset");
  assert.equal(noteJobEnd("cap-task", "completed"), 0);
  noteJobEnd("cap-task", "failed");
  resetJobFailures("cap-task");
  assert.equal(noteJobEnd("cap-task", "failed"), 1);
});

// ---- Final review I3: bounded delivery attempts, rewritten wake text, Stop ordering, wake status ----

test("I3a: at most 3 delivery attempts that start a run; the wake is then parked until a user prompt", async (t) => {
  const session = fakeSession({ outcome: "error" });
  const h = harness(t, { live: () => session });
  h.dispatcher.start();
  h.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "r" });
  await h.dispatcher.idle();
  await new Promise((resolve) => setTimeout(resolve, 60));
  await h.dispatcher.idle();
  assert.equal(session.sent.length, 3);
  const [entry] = h.store.list();
  assert.equal(entry.attempts, 3);
  assert.ok(entry.parkedAt, "parked");
  // A job end for the parked task does not restart the attempts.
  h.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "another job" });
  await h.dispatcher.idle();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(session.sent.length, 3);
  session.outcome = "deliver";
  h.dispatcher.userAction(SESSION, "prompt");
  await h.dispatcher.idle();
  assert.equal(session.sent.length, 4);
  assert.deepEqual(h.store.list(), []);
});

test("I3a: retryWakes and a card action also release a parked wake; refused sends (no run) are not counted", async (t) => {
  const session = fakeSession({ outcome: "error" });
  const h = harness(t, { live: () => session });
  h.dispatcher.start();
  h.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "r" });
  await new Promise((resolve) => setTimeout(resolve, 80));
  await h.dispatcher.idle();
  assert.equal(session.sent.length, 3);
  h.dispatcher.retryWakes("task-a");
  await new Promise((resolve) => setTimeout(resolve, 80));
  await h.dispatcher.idle();
  assert.equal(session.sent.length, 6, "three more attempts after retryWakes");
  session.outcome = "deliver";
  h.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "用户通过了 alpha", userAction: true });
  await h.dispatcher.idle();
  assert.equal(session.sent.length, 7);
  assert.deepEqual(h.store.list(), []);

  // A send the chat refuses (409 busy) starts no run: never counted toward the cap.
  let refusals = 4;
  const busy = fakeSession({ fail: () => refusals-- > 0 ? Object.assign(new Error("busy"), { status: 409 }) : null });
  const other = harness(t, { live: () => busy });
  other.dispatcher.start();
  other.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "r" });
  await new Promise((resolve) => setTimeout(resolve, 200));
  await other.dispatcher.idle();
  assert.equal(busy.sent.length, 1);
  assert.deepEqual(other.store.list(), []);
});

test("I3b: a wake whose text an input extension rewrote is delivered by its marked user message", async (t) => {
  const session = fakeSession({ outcome: "manual" });
  const h = harness(t, { live: () => session });
  h.dispatcher.start();
  h.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "r" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(session.sent.length, 1);
  session.emit({ type: "message_end", message: { role: "user", content: "rewritten" }, [DEV_TASK_WAKE]: 1 });
  session.emit({ type: "agent_settled" });
  session.emit({ type: "prompt_done", promptSequence: 1 });
  await h.dispatcher.idle();
  assert.deepEqual(h.store.list(), []);
  assert.equal(session.sent.length, 1, "not re-sent");
});

test("I3b: a marked message of another wake sequence does not count", async (t) => {
  const session = fakeSession({ outcome: "manual" });
  const h = harness(t, { live: () => session });
  h.dispatcher.start();
  h.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "r" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  session.emit({ type: "message_end", message: { role: "user", content: "rewritten" }, [DEV_TASK_WAKE]: 99 });
  session.emit({ type: "agent_settled" });
  await new Promise((resolve) => setTimeout(resolve, 3));
  assert.equal(h.store.list()[0]?.attempts, 1, "a failed attempt");
});

test("Stop: the tracker stops and timers clear before the hold is persisted; a failing write never undoes the Stop", async (t) => {
  const session = fakeSession({ outcome: "manual", state: "streaming" });
  const storage = tempStore(t);
  const h = harness(t, { store: storage, live: () => session });
  h.dispatcher.start();
  h.dispatcher.enqueue({ cwd: CWD, taskId: "task-a", sessionId: SESSION, reason: "r" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(session.sent.length, 1);
  t.mock.method(storage.store, "hold", () => { throw new Error("EIO"); });
  assert.doesNotThrow(() => h.dispatcher.userAction(SESSION, "abort"));
  await h.dispatcher.idle();
  assert.deepEqual(h.store.list(), [], "the in-flight wake was consumed by the Stop");
});

test("wakeStatusOf explains a silent hold: held, waiting for a reply, parked, failed-job cap", async () => {
  const { wakeStatusOf } = await jiti.import("./dev-tasks-wake.ts");
  const task = taskRecord("task-a");
  const entry = { id: "w1", cwd: CWD, taskId: "task-a", sessionId: SESSION, reasons: ["r"], createdAt: "2026-12-05T00:00:00.000Z" };
  const view = (more = {}) => ({ entries: [], holds: {}, replySince: () => null, jobFailures: () => null, ...more });
  assert.equal(wakeStatusOf(task, view()), null);
  assert.deepEqual(wakeStatusOf(task, view({ holds: { [SESSION]: "2026-12-05T01:00:00.000Z" } })), { state: "held", since: "2026-12-05T01:00:00.000Z" });
  assert.equal(wakeStatusOf(task, view({ replySince: () => "2026-12-05T02:00:00.000Z" })), null, "no pending wake: nothing waits");
  assert.deepEqual(wakeStatusOf(task, view({ entries: [entry], replySince: () => "2026-12-05T02:00:00.000Z" })), { state: "waiting_reply", since: "2026-12-05T02:00:00.000Z" });
  assert.deepEqual(wakeStatusOf(task, view({ entries: [{ ...entry, attempts: 3, parkedAt: "2026-12-05T03:00:00.000Z" }] })), { state: "parked", since: "2026-12-05T03:00:00.000Z" });
  assert.deepEqual(wakeStatusOf(task, view({ jobFailures: () => ({ count: MAX_FAILED_JOB_WAKES + 1, since: "2026-12-05T04:00:00.000Z" }) })), { state: "failed_cap", since: "2026-12-05T04:00:00.000Z" });
  assert.equal(wakeStatusOf(task, view({ jobFailures: () => ({ count: MAX_FAILED_JOB_WAKES, since: "x" }) })), null);
  assert.equal(wakeStatusOf({ ...task, status: "cancelled" }, view({ holds: { [SESSION]: "t" } })), null, "ended tasks show nothing");
  assert.equal(wakeStatusOf({ ...task, autoAdvance: false }, view({ holds: { [SESSION]: "t" } })), null, "manual tasks show nothing");
  // Entries of another task are not this task's.
  assert.equal(wakeStatusOf(task, view({ entries: [{ ...entry, taskId: "task-b", parkedAt: "t" }] })), null);
});

test("the failed-job cap remembers when it was passed", async () => {
  const { jobFailureState } = await jiti.import("./dev-tasks-wake.ts");
  for (let index = 0; index <= MAX_FAILED_JOB_WAKES; index++) noteJobEnd("since-task", "failed");
  const state = jobFailureState("since-task");
  assert.equal(state.count, MAX_FAILED_JOB_WAKES + 1);
  assert.match(state.since, /^\d{4}-\d\d-\d\dT/);
  resetJobFailures("since-task");
  assert.equal(jobFailureState("since-task"), null);
});

test("the job-failure maps stay bounded for tasks that never succeed again", () => {
  for (let index = 0; index < 300; index++) noteJobEnd(`never-ok-${index}`, "failed");
  assert.equal(globalThis.__devTasksJobFailures.size <= 200, true);
  for (let index = 0; index < 300; index++) resetJobFailures(`never-ok-${index}`);
});

test("an unreadable wakes file is kept beside the empty list that replaces it", (t) => {
  const { file, store } = tempStore(t);
  writeFileSync(file, '{"version":1,"holds":{"chat":"2020-01-01T00:00:00.000Z"},');
  const warn = console.warn; console.warn = () => {};
  try { assert.deepEqual(store.list(), []); } finally { console.warn = warn; }
  assert.match(readFileSync(`${file}.corrupt`, "utf8"), /"holds"/);
});

test("Bot report restrictions outlive the wake timeout until the actual run settles", async t => {
  const {activeReports,trackBotReports}=await jiti.import("./bot-triage.ts");
  const session=fakeSession({outcome:"manual"});
  const h=harness(t,{live:()=>session,more:{
    onAttempt:entries=>trackBotReports(entries,()=>{}),outcomeTimeoutMs:40,trackUntilIdle:true
  }});
  h.dispatcher.start();
  h.dispatcher.enqueue({cwd:CWD,taskId:"task-a",sessionId:SESSION,reason:"inspection 12"});
  for(let i=0;!session.sent.length&&i<100;i++) await new Promise(r=>setTimeout(r,1));
  session.state="streaming";
  session.emit({type:"message_end",message:{role:"user",content:session.sent[0].message}});
  await new Promise(r=>setTimeout(r,100));
  assert.equal(activeReports(SESSION).length,1);
  session.state="idle";
  session.emit({type:"agent_settled"});
  await h.dispatcher.idle();
  assert.equal(activeReports(SESSION).length,0);
  assert.equal(session.listenerCount(),0);
});
