// Auto-advance for development tasks (phase 3): when a task's pipeline sub-agent ends or the user acts
// on its card, the server wakes the task's main Pi chat so it continues the pipeline. Wakes are
// persisted (server/dev-tasks-wakes-store.cjs) and delivered through the chat's wrapper.send — never
// the extension's pi.sendMessage(triggerTurn), which bypasses before_agent_start and wrapper state.
//
// Delivery rules: a task with autoAdvance off, or one the core's canProceed refuses (paused, over
// budget, cancelled…), keeps its wake for later (retryWakes after resume/budget changes; ended tasks
// drop it). A chat whose last reply asks the user something (replyPending notification) holds its
// wakes until that reminder is resolved or dismissed. A main chat with an open question waits until
// the question closes; a chat busy without a streaming turn (compaction, user shell, context
// recovery, prompt preparation) waits until it settles. Waiting resumes on the chat's events, on
// the process-wide running/notification change signal, and on a bounded 30 s re-check (20 times).
//
// A wake is a prompt with streamingBehavior followUp and the DEV_TASK_WAKE marker: while a turn
// streams the SDK queues it; otherwise it starts a run (an unloaded chat is cold-started first). It
// is consumed only once the wake's user message reached the transcript and the run settled without a
// prompt_error (an assistant errorMessage — a provider failure the user sees — counts as delivered).
// The wake's user message is recognized by its text prefix or, when an input extension rewrote the
// text, by the wake's prompt sequence the wrapper marks on the run's first user message.
// A failed start/send/run keeps the wake and retries with backoff up to 5 minutes, giving up after
// 24 hours of consecutive failures; a 404 (the chat no longer exists) drops it. Failed attempts that
// started a run (the send was accepted) cost model calls: after MAX_WAKE_ATTEMPTS of them the entry
// is parked until a user action (a card action, the user's next ordinary prompt, or retryWakes).
// One wake in flight per chat; all pending reasons for the chat go into one message.
//
// Lifecycle: the server entry (CJS) cannot import this module. After listen it marks
// globalThis.__piDevTaskWakesEnabled and, when the wakes file holds entries, sends one internal
// loopback POST to /api/development-tasks/wakes, whose handler loads this module and starts the
// dispatcher, so wakes persisted before a restart are delivered without a browser. Any other first
// Next-side load after listen also starts it. Shutdown clears the flag and stops it.
//
// Single process: the store has no cross-process lock; only this server process delivers wakes.
/* eslint-disable @typescript-eslint/no-require-imports */

import { webProcess } from "./pi-web-process";

/** Process-local marker of a wake prompt (lib/rpc-manager.ts uses the same Symbol.for key). */
export const DEV_TASK_WAKE = Symbol.for("pi-web.dev-task-wake");

export type WakeEntry = { id: string; cwd: string; taskId: string; sessionId: string; reasons: string[]; createdAt: string; attempts?: number; parkedAt?: string };
/** `userAction`: the user acted on the task's card (releases a Stop hold on the chat). */
export type WakeInput = { cwd: string; taskId: string; sessionId: string; reason: string; userAction?: boolean };
export type WakeStore = {
  list(): WakeEntry[];
  enqueue(input: WakeInput): WakeEntry;
  consume(id: string, reasons: string[]): void;
  /** One more failed attempt that started a run; parks the entry at `max`. */
  noteFailedAttempt(id: string, max: number): WakeEntry | null;
  /** A user action: unparks the chat's entries (only `taskId`'s when given); returns how many were parked. */
  unpark(sessionId: string, taskId?: string): number;
  remove(id: string): void;
  /** The user's Stop on a chat, persisted: held chats get no wakes until release(). */
  hold(sessionId: string): void;
  release(sessionId: string): boolean;
  isHeld(sessionId: string): boolean;
};
export type WakeTask = { id: string; title?: string; status?: string; autoAdvance?: boolean; mainSession?: { id?: string } };
export type WakeCore = { show(cwd: string, id: string): unknown; canProceed(task: unknown): string[] };
type WakeEvent = { type: string; closed?: boolean; promptSequence?: number; message?: { role?: string; content?: unknown }; [DEV_TASK_WAKE]?: unknown };
/** The part of a live AgentSessionWrapper the dispatcher uses. */
export type WakeSession = {
  getPendingUiRequests(): unknown[];
  /** streaming: a model turn is running (a wake queues behind it); busy: running otherwise. */
  wakeState(): "idle" | "streaming" | "busy";
  /** Wake prompts resolve to `{promptSequence}`, matching their prompt_done/prompt_error events. */
  send(command: Record<PropertyKey, unknown>): Promise<unknown>;
  onEvent(listener: (event: WakeEvent) => void): () => void;
  onDestroy(cb: () => void): () => void;
};
export type WakeDeps = {
  store: WakeStore;
  core(): WakeCore;
  /** The live wrapper, never starting one. */
  live(sessionId: string): Promise<WakeSession | undefined>;
  /** Cold-starts the chat (may throw 404, or 503 under memory pressure). */
  start(sessionId: string): Promise<WakeSession>;
  /** Whether the chat has an unresolved pending-reply reminder. */
  replyPending?(sessionId: string): boolean;
  /** Process-wide change signal (running sessions, notifications); returns the unsubscribe. */
  subscribeChanges?(listener: () => void): (() => void) | Promise<() => void>;
  /** Delay that lets near-simultaneous events share one wake (default 1.5 s). */
  coalesceMs?: number;
  /** First retry delay after a failed start/send (default 5 s), doubled up to 5 minutes. */
  backoffMs?: number;
  /** Re-check interval while waiting on a busy chat (default 30 s), at most `recheckMax` (20) times. */
  recheckMs?: number;
  recheckMax?: number;
  /** Longest wait for a sent wake's run to settle (default 30 minutes). */
  outcomeTimeoutMs?: number;
  /** Keep per-attempt permissions until a live run settles. */
  trackUntilIdle?: boolean;
  now?(): number;
  warn?(message: string): void;
  // Another owner of wakes (lib/bot-wakes.ts) replaces what is specific to development tasks.
  /** Start of every wake message, by which its user message is recognized (default WAKE_PREFIX). */
  prefix?: string;
  /** The wake message, given each entry's record from `core().show` (default wakeMessage). */
  message?(groups: { task: WakeTask; reasons: string[] }[]): string;
  /** Holds every delivery while true (default PI_WEB_DEV_TASKS_WAKES_DISABLED=1). */
  disabled?(): boolean;
  /** Optional progress observation. Always release it, including on send failure or cancellation. */
  onAttempt?(entries: WakeEntry[]): () => void;
  /** The message with these entries reached the chat and its run settled. */
  delivered?(sessionId: string, entries: WakeEntry[]): void;
  /** Given up: the chat is gone, or could not be woken for a day. */
  dropped?(sessionId: string, entries: WakeEntry[], reason: "gone" | "failed"): void;
};
export type WakeDispatcher = {
  enqueue(input: WakeInput): void;
  deliver(sessionId: string): Promise<void>;
  /** After the user acted on the task; also releases their Stop, unless `keepHold`. */
  retryWakes(taskId: string, keepHold?: boolean): void;
  start(): void;
  stop(): void;
  /** Resolves when no delivery is scheduled or in flight (tests and diagnostics). */
  idle(): Promise<void>;
  /**
   * Reported by the chat's wrapper. "abort" (the user's Stop) consumes an in-flight wake — its queued
   * copy, if any, stays the only delivery — and holds the chat's wakes; "prompt" (an ordinary user
   * prompt, steer or follow-up) releases that hold. A card action (enqueue with userAction) or
   * retryWakes also releases it.
   */
  userAction(sessionId: string, kind: "abort" | "prompt"): void;
};

export const WAKE_PREFIX = "【自动推进】";
/** Failed delivery attempts that started a run, per wake entry, before it is parked. */
export const MAX_WAKE_ATTEMPTS = 3;
const MAX_BACKOFF = 5 * 60_000;
const GIVE_UP = 24 * 3600_000;
const ENDED = ["completed", "cancelled", "reverted"];
// Events after which a waiting chat may have become free (an answered question, a settled run,
// a finished context recovery).
const RESUME = new Set(["extension_ui_closed", "agent_settled", "agent_end", "prompt_done", "prompt_error", "compaction_end", "auto_compaction_end", "context_recovery"]);
const statusOf = (error: unknown) => Number((error as { status?: unknown } | null)?.status) || 0;
const describe = (error: unknown) => error instanceof Error ? error.message : String(error);
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => block && typeof block === "object" && (block as { type?: string }).type === "text" ? String((block as { text?: unknown }).text ?? "") : "").join("");
}

/** The wake prompt: reasons grouped per task, asking for dev_task_status before anything else. */
export function wakeMessage(groups: { task: { id: string; title?: string }; reasons: string[] }[]): string {
  const lines = [`${WAKE_PREFIX}以下开发任务有新进展（服务器自动发送，不是用户输入）：`];
  for (const { task, reasons } of groups) {
    lines.push("", `任务「${task.title ?? task.id}」（${task.id}）：`, ...reasons.map((reason) => `- ${reason}`));
  }
  const first = groups[0]?.task.id ?? "";
  lines.push("", `请先调用 dev_task_status {taskId: "${first}"}${groups.length > 1 ? "（每个任务各一次）" : ""} 查看最新状态，再按流水线继续下一步；需要用户决定的事项请停下来说明，不要替用户决定。`);
  return lines.join("\n");
}

export function createWakeDispatcher(deps: WakeDeps): WakeDispatcher {
  const coalesceMs = deps.coalesceMs ?? 1500, backoffMs = deps.backoffMs ?? 5000;
  const recheckMs = deps.recheckMs ?? 30_000, recheckMax = deps.recheckMax ?? 20, outcomeTimeoutMs = deps.outcomeTimeoutMs ?? 30 * 60_000;
  const now = () => deps.now?.() ?? Date.now();
  const warn = (message: string) => (deps.warn ?? console.warn)(`[dev-tasks wakes] ${message}`);
  const disabled = deps.disabled ?? (() => process.env.PI_WEB_DEV_TASKS_WAKES_DISABLED === "1");
  const prefix = deps.prefix ?? WAKE_PREFIX;
  const timers = new Map<string, { handle: ReturnType<typeof setTimeout>; at: number }>();
  const inflight = new Map<string, Promise<void>>();
  const again = new Set<string>();
  const waiters = new Map<string, { ready(): boolean; cleanup(): void }>();
  const failures = new Map<string, { count: number; since: number }>();
  // Chats whose user pressed Stop: their wakes wait for the user's next prompt or card action.
  // Persisted in the store, so a restart keeps the hold.
  const held = { has: (id: string) => deps.store.isHeld(id), add: (id: string) => deps.store.hold(id), delete: (id: string) => deps.store.release(id) };
  // The wake currently followed per chat (see track()).
  const tracking = new Map<string, { stopped(): void; cancel(): void }>();
  let started = false;
  let unsubscribeChanges: (() => void) | undefined;

  function schedule(sessionId: string, delay: number) {
    if (!started || disabled()) return;
    const at = Date.now() + delay, current = timers.get(sessionId);
    if (current && current.at <= at) return;
    if (current) clearTimeout(current.handle);
    const handle = setTimeout(() => { timers.delete(sessionId); void deliver(sessionId); }, delay);
    handle.unref?.();
    timers.set(sessionId, { handle, at });
  }
  function unwait(sessionId: string) {
    const waiter = waiters.get(sessionId);
    waiters.delete(sessionId);
    waiter?.cleanup();
  }
  function resumeIfReady(sessionId: string) {
    const waiter = waiters.get(sessionId);
    let ready = false;
    try { ready = !!waiter?.ready(); } catch { ready = true; }
    if (!ready) return;
    unwait(sessionId); schedule(sessionId, 0);
  }
  /**
   * Holds the chat's wakes until `ready()`: re-checked on the chat's events, the process-wide change
   * signal and a bounded re-check timer; a destroyed chat retries later (cold start, or 404 → drop).
   */
  function waitFor(sessionId: string, ready: () => boolean, session?: WakeSession) {
    if (waiters.has(sessionId)) return;
    const off: (() => void)[] = [];
    waiters.set(sessionId, { ready, cleanup: () => { for (const unsubscribe of off.splice(0)) unsubscribe(); } });
    let checks = 0;
    const interval = setInterval(() => { if (++checks >= recheckMax) clearInterval(interval); resumeIfReady(sessionId); }, recheckMs);
    interval.unref?.();
    off.push(() => clearInterval(interval));
    if (session) {
      off.push(session.onEvent((event) => {
        if (RESUME.has(event.type) || (event.type === "extension_ui_request" && event.closed)) resumeIfReady(sessionId);
      }));
      off.push(session.onDestroy(() => { unwait(sessionId); schedule(sessionId, backoffMs); }));
    }
    if (!waiters.has(sessionId)) for (const unsubscribe of off.splice(0)) unsubscribe();
  }
  /** Unparks after a user action; returns how many entries were parked (never throws). */
  function unpark(sessionId: string, taskId?: string): number {
    try { return deps.store.unpark(sessionId, taskId); } catch (error) { warn(describe(error)); return 0; }
  }
  const sessionFree = (session: WakeSession) => () => !session.getPendingUiRequests().length && session.wakeState() !== "busy";
  function failed(sessionId: string, entries: WakeEntry[], error: unknown) {
    if (statusOf(error) === 404) {
      failures.delete(sessionId);
      for (const entry of entries) deps.store.remove(entry.id);
      warn(`dropped wakes for chat ${sessionId}: the chat no longer exists`);
      deps.dropped?.(sessionId, entries, "gone");
      return;
    }
    const record = failures.get(sessionId) ?? { count: 0, since: now() };
    record.count++; failures.set(sessionId, record);
    if (now() - record.since > GIVE_UP) {
      failures.delete(sessionId);
      for (const entry of entries) deps.store.remove(entry.id);
      warn(`gave up waking chat ${sessionId} after 24 hours (${entries.map((entry) => entry.taskId).join(", ")}): ${describe(error)}`);
      deps.dropped?.(sessionId, entries, "failed");
      return;
    }
    schedule(sessionId, Math.min(MAX_BACKOFF, backoffMs * 2 ** (record.count - 1)));
  }

  /**
   * Follows a sent wake: delivered once its user message is in the transcript and the run settled
   * without a prompt_error; failed on its prompt_error, when the run settles without it, when the
   * chat is destroyed first, or on timeout. Subscribed before the send so no event is missed.
   */
  function track(session: WakeSession) {
    let accepted = false, sequence: number | undefined, done = false, settled = false;
    const errors: (number | undefined)[] = [];
    // Wake sequences the wrapper marked on a user message (the text may have been rewritten).
    const marked: unknown[] = [];
    const markedOurs = () => sequence !== undefined && sequence >= 0 && marked.includes(sequence);
    let resolve: (result: { ok: boolean; error?: string }) => void = () => {};
    const promise = new Promise<{ ok: boolean; error?: string }>((settle) => { resolve = settle; });
    const off: (() => void)[] = [];
    const finish = (ok: boolean, error?: string) => {
      if (done) return;
      done = true;
      for (const unsubscribe of off.splice(0)) unsubscribe();
      resolve({ ok, ...(error ? { error } : {}) });
    };
    const evaluate = (terminal: boolean) => {
      if (sequence === undefined) return;
      if (markedOurs()) accepted = true;
      if (errors.includes(sequence)) return finish(false, "the wake prompt failed");
      if (!terminal) return;
      if (accepted) return finish(true);
      // Settled without the wake reaching the transcript (dropped from a queue): retry.
      if (session.wakeState() === "idle") finish(false, "the wake was not delivered");
    };
    off.push(session.onEvent((event) => {
      if (event.type === "message_end" && event.message?.role === "user") {
        if (textOf(event.message.content).startsWith(prefix)) accepted = true;
        else if (event[DEV_TASK_WAKE] !== undefined) { marked.push(event[DEV_TASK_WAKE]); if (markedOurs()) accepted = true; }
      }
      if (event.type === "prompt_error") {
        errors.push(event.promptSequence);
        if (accepted) return finish(false, "the run failed after the wake was accepted");
      }
      const terminal = event.type === "agent_settled" || event.type === "prompt_done";
      // A run may settle before send() returned its sequence; remembered for sent().
      if (terminal && (accepted || marked.length)) settled = true;
      evaluate(terminal);
    }));
    off.push(session.onDestroy(() => finish(accepted, accepted ? undefined : "the chat closed before the wake was delivered")));
    const timer = setTimeout(() => {
      if (deps.trackUntilIdle && session.wakeState() !== "idle") {
        timer.refresh();
        return;
      }
      finish(accepted, "timed out waiting for the wake's run");
    }, outcomeTimeoutMs);
    timer.unref?.();
    off.push(() => clearTimeout(timer));
    return {
      promise,
      sent(value: unknown) {
        const reported = (value as { promptSequence?: unknown } | null)?.promptSequence;
        // Older wrappers (HMR) report no sequence: only acceptance and settling decide.
        sequence = typeof reported === "number" ? reported : -1;
        evaluate(settled);
      },
      cancel() { finish(false); },
      // The user stopped the chat: the wake counts as consumed. pi has no single-item dequeue (and
      // clear+requeue races the agent loop), so a copy still queued in the SDK stays the only delivery.
      stopped() { finish(true); },
    };
  }

  async function attempt(sessionId: string) {
    const ready: { entry: WakeEntry; task: WakeTask }[] = [];
    for (const entry of deps.store.list()) {
      if (entry.sessionId !== sessionId) continue;
      let task: WakeTask;
      try { task = deps.core().show(entry.cwd, entry.taskId) as WakeTask; }
      catch (error) {
        // A missing task (or project) never wakes anything; other failures retry on the next event.
        if ([400, 404].includes(statusOf(error)) || (error as { code?: string } | null)?.code === "ENOENT") deps.store.remove(entry.id);
        continue;
      }
      if (task.mainSession?.id !== sessionId || ENDED.includes(task.status ?? "")) { deps.store.remove(entry.id); continue; }
      // Paused, over budget or manual: kept until retryWakes finds the task may proceed.
      if (task.autoAdvance === false || deps.core().canProceed(task).length) continue;
      // Parked after MAX_WAKE_ATTEMPTS failed runs: waits for a user action.
      if (entry.parkedAt) continue;
      ready.push({ entry, task });
    }
    if (!ready.length) return;
    // The user stopped this chat: nothing restarts it until the user acts again.
    if (held.has(sessionId)) return;
    // The chat asked the user something: never talk over that question.
    if (deps.replyPending?.(sessionId)) { waitFor(sessionId, () => !deps.replyPending?.(sessionId)); return; }
    const entries = ready.map((item) => item.entry);
    let session: WakeSession;
    try {
      const live = await deps.live(sessionId);
      if (live && !sessionFree(live)()) { waitFor(sessionId, sessionFree(live), live); return; }
      session = live ?? await deps.start(sessionId);
    } catch (error) { failed(sessionId, entries, error); return; }
    if (!sessionFree(session)()) { waitFor(sessionId, sessionFree(session), session); return; }
    if (held.has(sessionId)) return;
    const outcome = track(session);
    tracking.set(sessionId, outcome);
    const finishAttempt = deps.onAttempt?.(entries);
    let result: { ok: boolean; error?: string };
    try {
      try {
        outcome.sent(await session.send({ type: "prompt", streamingBehavior: "followUp", [DEV_TASK_WAKE]: true,
          message: (deps.message ?? wakeMessage)(ready.map(({ entry, task }) => ({ task: { ...task, id: task.id ?? entry.taskId }, reasons: entry.reasons }))) }));
      } catch (error) { outcome.cancel(); failed(sessionId, entries, error); return; }
      result = await outcome.promise;
      if (!started) return;
    } finally { tracking.delete(sessionId); finishAttempt?.(); }
    if (!result.ok) {
      // The send was accepted, so this attempt may have cost a model run: counted, and parked at the cap.
      const open: WakeEntry[] = [];
      for (const entry of entries) {
        let noted: WakeEntry | null = entry;
        try { noted = deps.store.noteFailedAttempt(entry.id, MAX_WAKE_ATTEMPTS); } catch (error) { warn(describe(error)); }
        if (noted && !noted.parkedAt) open.push(entry);
        else if (noted) warn(`parked the wake of task ${entry.taskId} for chat ${sessionId} after ${MAX_WAKE_ATTEMPTS} failed runs: ${result.error ?? "not delivered"}`);
      }
      if (open.length) failed(sessionId, open, new Error(result.error ?? "not delivered"));
      else failures.delete(sessionId);
      return;
    }
    failures.delete(sessionId);
    for (const entry of entries) deps.store.consume(entry.id, entry.reasons);
    deps.delivered?.(sessionId, entries);
  }

  function deliver(sessionId: string): Promise<void> {
    if (!started || disabled()) return Promise.resolve();
    const running = inflight.get(sessionId);
    if (running) { again.add(sessionId); return running; }
    const work = attempt(sessionId).catch((error) => { warn(`waking chat ${sessionId} failed: ${describe(error)}`); })
      .finally(() => {
        inflight.delete(sessionId);
        if (again.delete(sessionId)) schedule(sessionId, 0);
      });
    inflight.set(sessionId, work);
    return work;
  }

  return {
    enqueue(input) {
      deps.store.enqueue({ cwd: input.cwd, taskId: input.taskId, sessionId: input.sessionId, reason: input.reason });
      if (input.userAction) { held.delete(input.sessionId); unpark(input.sessionId); }
      schedule(input.sessionId, coalesceMs);
    },
    deliver,
    retryWakes(taskId, keepHold = false) {
      let entries: WakeEntry[] = [];
      try { entries = deps.store.list(); } catch (error) { warn(describe(error)); }
      // Called after the user's resume/budget actions: those also release a Stop hold.
      for (const sessionId of new Set(entries.filter((entry) => entry.taskId === taskId).map((entry) => entry.sessionId))) {
        if (!keepHold) held.delete(sessionId);
        unpark(sessionId, taskId); unwait(sessionId); schedule(sessionId, 0);
      }
    },
    userAction(sessionId, kind) {
      if (kind === "abort") {
        // Stop first, persist second: a failing write must not let the wake go out again.
        unwait(sessionId);
        const timer = timers.get(sessionId);
        if (timer) { clearTimeout(timer.handle); timers.delete(sessionId); }
        tracking.get(sessionId)?.stopped();
        try { held.add(sessionId); } catch (error) { warn(`could not persist the Stop hold of chat ${sessionId}: ${describe(error)}`); }
        return;
      }
      let released = false;
      try { released = held.delete(sessionId); } catch (error) { warn(describe(error)); }
      if (unpark(sessionId) || released) schedule(sessionId, coalesceMs);
    },
    start() {
      if (started) return;
      started = true;
      if (deps.subscribeChanges) {
        const onChange = () => { for (const sessionId of [...waiters.keys()]) resumeIfReady(sessionId); };
        Promise.resolve(deps.subscribeChanges(onChange)).then((unsubscribe) => {
          if (started && !unsubscribeChanges) unsubscribeChanges = unsubscribe; else unsubscribe();
        }, (error) => warn(`change signal unavailable: ${describe(error)}`));
      }
      let entries: WakeEntry[] = [];
      try { entries = deps.store.list(); } catch (error) { warn(describe(error)); }
      for (const sessionId of new Set(entries.map((entry) => entry.sessionId))) schedule(sessionId, 0);
    },
    stop() {
      started = false;
      if (deps.trackUntilIdle) for (const attempt of tracking.values()) attempt.cancel();
      unsubscribeChanges?.(); unsubscribeChanges = undefined;
      for (const { handle } of timers.values()) clearTimeout(handle);
      timers.clear();
      for (const sessionId of [...waiters.keys()]) unwait(sessionId);
      failures.clear();
    },
    async idle() {
      while (timers.size || inflight.size) {
        await Promise.race([...inflight.values(), new Promise((resolve) => setTimeout(resolve, 2))]);
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Consecutive failed jobs: after MAX_FAILED_JOB_WAKES failed/timed-out job ends in a row a task's
// job ends stop waking its chat, until a completed job or a user action on the card resets the count.

declare global {
  var __devTasksJobFailures: Map<string, number> | undefined;
  /** When each task passed the cap (the wake status's `since`). */
  var __devTasksJobFailuresCapped: Map<string, string> | undefined;
}
export const MAX_FAILED_JOB_WAKES = 5;
const MAX_TRACKED_TASKS = 200;
/** Sets a key, dropping the oldest entries past the cap: a task that never succeeds again cannot grow the map forever. */
function setBounded<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_TRACKED_TASKS) map.delete(map.keys().next().value as string);
}
/** Counts a job end; returns how many failed/timed-out ends in a row the task has now (0 after a success). */
export function noteJobEnd(taskId: string, status: string): number {
  const failures = globalThis.__devTasksJobFailures ??= new Map();
  if (status === "completed") { resetJobFailures(taskId); return 0; }
  if (status !== "failed" && status !== "timed_out") return failures.get(taskId) ?? 0;
  const count = (failures.get(taskId) ?? 0) + 1;
  setBounded(failures, taskId, count);
  const capped = globalThis.__devTasksJobFailuresCapped ??= new Map();
  if (count > MAX_FAILED_JOB_WAKES && !capped.has(taskId)) setBounded(capped, taskId, new Date().toISOString());
  return count;
}
export function resetJobFailures(taskId: string): void { globalThis.__devTasksJobFailures?.delete(taskId); globalThis.__devTasksJobFailuresCapped?.delete(taskId); }
/** The task's consecutive failed job ends, with when it passed the cap (null when none counted). */
export function jobFailureState(taskId: string): { count: number; since: string } | null {
  const count = globalThis.__devTasksJobFailures?.get(taskId);
  if (!count) return null;
  return { count, since: globalThis.__devTasksJobFailuresCapped?.get(taskId) ?? new Date().toISOString() };
}

// ---------------------------------------------------------------------------------------------
// Wake status (read-only, for the task list): why auto-advance is silently waiting on the user.

export type WakeStatus = { state: "held" | "waiting_reply" | "parked" | "failed_cap"; since: string };
export type WakeStatusView = {
  entries: WakeEntry[];
  holds: Record<string, string>;
  /** When the chat's pending-reply reminder was posted (ISO), null without one. */
  replySince(sessionId: string): string | null;
  jobFailures(taskId: string): { count: number; since: string } | null;
};
type StatusTask = { id?: string; schemaVersion?: number; legacy?: boolean; status?: string; autoAdvance?: boolean; mainSession?: { engine?: string; id?: string } };
/**
 * Why an open auto-advancing task's main chat gets no wakes right now: the user's Stop (held), an
 * unanswered reply reminder with a wake pending (waiting_reply), a wake parked after failed runs
 * (parked), or too many failed sub-agents in a row (failed_cap). Null when nothing holds it.
 */
export function wakeStatusOf(task: StatusTask, view: WakeStatusView): WakeStatus | null {
  const sessionId = task.mainSession?.id;
  if (task.schemaVersion !== 2 || task.legacy || !task.id || !sessionId || (task.mainSession?.engine ?? "pi") !== "pi") return null;
  if (task.autoAdvance === false || ENDED.includes(task.status ?? "")) return null;
  const held = view.holds[sessionId];
  if (held) return { state: "held", since: held };
  const entries = view.entries.filter((entry) => entry.sessionId === sessionId && entry.taskId === task.id);
  const reply = entries.some((entry) => !entry.parkedAt) ? view.replySince(sessionId) : null;
  if (reply) return { state: "waiting_reply", since: reply };
  const parked = entries.find((entry) => entry.parkedAt)?.parkedAt;
  if (parked) return { state: "parked", since: parked };
  const failures = view.jobFailures(task.id);
  if (failures && failures.count > MAX_FAILED_JOB_WAKES) return { state: "failed_cap", since: failures.since };
  return null;
}

// ---------------------------------------------------------------------------------------------
// Process-wide dispatcher (on globalThis, so HMR copies and the API routes share one).

type RpcWrapper = WakeSession & { isAlive(): boolean; isRunning(): boolean; wakeState?(): "idle" | "streaming" | "busy" };
type RpcModule = {
  getRpcSession(id: string): RpcWrapper | undefined;
  getOrStartRpcSession(id: string): Promise<RpcWrapper>;
  subscribeRunningSessions(listener: (ids: string[]) => void): () => void;
};
function adapt(wrapper: RpcWrapper): WakeSession {
  return {
    getPendingUiRequests: () => wrapper.getPendingUiRequests(),
    // Wrappers created before wakeState existed (HMR) are treated as busy while running.
    wakeState: () => typeof wrapper.wakeState === "function" ? wrapper.wakeState() : wrapper.isRunning() ? "busy" : "idle",
    send: (command) => wrapper.send(command),
    onEvent: (listener) => wrapper.onEvent(listener as never),
    onDestroy: (cb) => wrapper.onDestroy(cb),
  };
}
type NotificationEntry = { kind?: string; targetId?: string; replyPending?: boolean; source?: string; createdAt?: number };
type Notifications = { list(): NotificationEntry[] };
/**
 * Whether the chat's latest Pi notification (list newest first) asks for a reply — the same rule as
 * the session sidebar and the chat's reply notice: a newer outcome supersedes an older reminder.
 */
export function replyPendingIn(list: NotificationEntry[], sessionId: string): boolean {
  return replySinceIn(list, sessionId) !== null;
}
/** When the chat's latest Pi notification asked for a reply (ISO), null when it does not. */
export function replySinceIn(list: NotificationEntry[], sessionId: string): string | null {
  const latest = list.find((entry) => entry.kind === "pi" && entry.targetId === sessionId && entry.source !== "dev-task");
  if (latest?.replyPending !== true) return null;
  return typeof latest.createdAt === "number" ? new Date(latest.createdAt).toISOString() : new Date(0).toISOString();
}
type WorkspaceStatus = { subscribe(listener: (message: { type?: string }) => void): () => void };
function defaultDeps(): WakeDeps {
  const rpc = () => import("./rpc-manager") as unknown as Promise<RpcModule>;
  return {
    store: require("@/server/dev-tasks-wakes-store.cjs") as WakeStore,
    core: () => require("@/server/dev-tasks/index.cjs") as WakeCore,
    async live(sessionId) {
      const wrapper = (await rpc()).getRpcSession(sessionId);
      return wrapper?.isAlive() ? adapt(wrapper) : undefined;
    },
    async start(sessionId) { return adapt(await (await rpc()).getOrStartRpcSession(sessionId)); },
    replyPending(sessionId) { return replyPendingIn((require("@/server/notifications.cjs") as Notifications).list(), sessionId); },
    async subscribeChanges(listener) {
      const offRunning = (await rpc()).subscribeRunningSessions(() => listener());
      const offStatus = (require("@/server/workspace-status.cjs") as WorkspaceStatus).subscribe((message) => { if (message.type === "notifications") listener(); });
      return () => { offRunning(); offStatus(); };
    },
  };
}
declare global {
  var __piDevTaskWakes: WakeDispatcher | undefined;
  /** Set by server/pi-web-server.js after listen, cleared before shutdown. */
  var __piDevTaskWakesEnabled: boolean | undefined;
}
function dispatcher(): WakeDispatcher {
  if (!globalThis.__piDevTaskWakes) {
    globalThis.__piDevTaskWakes = createWakeDispatcher(defaultDeps());
    if (globalThis.__piDevTaskWakesEnabled) globalThis.__piDevTaskWakes.start();
  }
  return globalThis.__piDevTaskWakes;
}
/** Persists a wake for the task's main chat and schedules its delivery. Never throws. */
export function enqueueWake(input: WakeInput): void {
  try { dispatcher().enqueue(input); }
  catch (error) { console.warn(`[dev-tasks wakes] could not record a wake for ${input.taskId}: ${describe(error)}`); }
}
/**
 * A sub-agent of a task ended: wakes its chat, unless too many failed in a row. `last` is added to the
 * reason of the last failure that still wakes it. Never throws.
 */
export function wakeAfterJob(input: WakeInput, status: string, last = ""): void {
  const web = webProcess();
  if (web) return web.tell("wakeAfterJob", input, status, last);
  const failures = noteJobEnd(input.taskId, status);
  if (failures > MAX_FAILED_JOB_WAKES) return console.warn(`[dev-tasks wakes] task ${input.taskId}: ${failures} failed sub-agents in a row, not waking its chat until the user acts or a job completes`);
  enqueueWake(failures === MAX_FAILED_JOB_WAKES ? { ...input, reason: input.reason + last } : input);
}
/** The chat's wrapper reports the user's Stop ("abort") and ordinary prompts. Never throws. */
export function noteWakeUserAction(sessionId: string, kind: "abort" | "prompt"): void {
  const web = webProcess();
  if (web) return web.tell("noteWakeUserAction", sessionId, kind);
  try {
    if (kind === "prompt") (require("../server/sessions-here.cjs") as { noteHere(id: string): void }).noteHere(sessionId);
    globalThis.__piDevTaskWakes?.userAction?.(sessionId, kind);
  } catch { /* Never disturbs the chat. */ }
}
/**
 * Each task's wake status (see wakeStatusOf), keyed by task id: one read of the wakes file and the
 * notification list, never starting a runtime. Never throws (an unreadable store shows nothing).
 */
export function devTaskWakeStatuses(tasks: StatusTask[]): Map<string, WakeStatus> {
  const statuses = new Map<string, WakeStatus>();
  try {
    const store = require("@/server/dev-tasks-wakes-store.cjs") as { snapshot(): { entries: WakeEntry[]; holds: Record<string, string> } };
    const { entries, holds } = store.snapshot();
    let list: NotificationEntry[] | null = null;
    const view: WakeStatusView = {
      entries, holds,
      replySince: (sessionId) => replySinceIn(list ??= (require("@/server/notifications.cjs") as Notifications).list(), sessionId),
      jobFailures: jobFailureState,
    };
    for (const task of tasks) {
      const status = wakeStatusOf(task, view);
      if (status && task.id) statuses.set(task.id, status);
    }
  } catch (error) { console.warn(`[dev-tasks wakes] wake status unavailable: ${describe(error)}`); }
  return statuses;
}
/** Re-evaluates a task's kept wakes (after resume or a budget change). */
export function retryWakes(taskId: string): void {
  try { dispatcher().retryWakes(taskId); } catch { /* Kept wakes stay for the next event. */ }
}
export function startDevTaskWakes(): void { globalThis.__piDevTaskWakesEnabled = true; dispatcher().start(); }
export function stopDevTaskWakes(): void { globalThis.__piDevTaskWakesEnabled = false; globalThis.__piDevTaskWakes?.stop(); }
// A dispatcher loaded after listen delivers wakes persisted before a restart.
if (globalThis.__piDevTaskWakesEnabled) dispatcher();
