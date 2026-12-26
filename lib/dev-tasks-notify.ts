import { taskStatusMessage } from "./task-status-message";
// Notifies devices (server/notifications.cjs → web push) when a dev task needs the user.
// Newly entered states only; one notice per (task, spec | "task", state).
type Event = "approval" | "failed" | "completed";
type Notice = { event: Event; detail: string };
type NotifyOptions = { cwd?: string };
type Log = { add(entry: { kind: "pi"; event: Event; targetId: string; cwd: string; title: string; detail: string; source: "dev-task" }): unknown };

type SpecLike = { id?: string; title?: string; status?: string; blockedReason?: string; merge?: unknown };
type TaskLike = {
  autonomy?: string;
  id?: string; title?: string; status?: string; mainSession?: { engine?: string; id?: string }; paused?: { reason?: string } | null; specs?: SpecLike[];
  revert?: { commits?: { specId?: string; revertSha?: string; empty?: boolean }[] } | null;
  /** The whole-task final review (phase 4); tasks without it have no final review gate. */
  finalReview?: { cycleStart?: number; rounds?: { round?: number; verdict?: string }[]; blockedReason?: string; acceptedHead?: string } | null;
};
type DraftLike = { id?: string; title?: string; state?: string; mainSession?: { engine?: string; id?: string } };

declare global {
  var __devTasksNotified: Map<string, true> | undefined;
}
const MAX_KEYS = 2000;
const active = () => (globalThis.__devTasksNotified ??= new Map());

// eslint-disable-next-line @typescript-eslint/no-require-imports
function notifications(): Log { return require("@/server/notifications.cjs") as Log; }

const FAILED_REASONS: Record<string, string> = {
  blocked: " is blocked and needs attention", conflict: " has a merge conflict", review_failed: " failed review and needs attention", interrupted: " was interrupted and needs attention",
};

function specNotices(spec: SpecLike, handsOff: boolean): Notice | null {
  const label = `Spec ${spec.id}${spec.title ? ` “${spec.title}”` : ""}`;
  // Hands-off: the server approves a passed one-way door itself, so nobody is waited for.
  if (spec.status === "awaiting_approval") return handsOff ? null : { event: "approval", detail: `${label} needs one-way approval` };
  const reason = FAILED_REASONS[spec.status ?? ""];
  if (!reason) return null;
  const why = spec.status === "blocked" && spec.blockedReason ? ` · ${taskStatusMessage(spec.blockedReason)}` : "";
  return { event: "failed", detail: `${label}${reason}${why}` };
}

/** State key → notice for everything in `task` that asks for the user. */
function statesOf(task: TaskLike): Map<string, Notice> {
  const states = new Map<string, Notice>();
  const prefix = `${task.id}|`;
  const reverted = new Set((task.revert?.commits ?? []).filter((item) => item.revertSha || item.empty).map((item) => item.specId));
  for (const spec of task.specs ?? []) {
    const notice = specNotices(spec, task.autonomy === "hands-off");
    if (notice) states.set(`${prefix}${spec.id}|${spec.status}`, notice);
    // A revision removed a spec that had already merged: its code stays on the target until the user reverts it.
    if (spec.status === "dropped" && spec.merge && !reverted.has(spec.id ?? "")) {
      states.set(`${prefix}${spec.id}|dropped`, { event: "approval", detail: `Spec ${spec.id}${spec.title ? ` “${spec.title}”` : ""} was removed after merge. Decide whether to revert the task.` });
    }
  }
  if (task.paused?.reason === "budget") states.set(`${prefix}task|budget`, { event: "approval", detail: "Budget exhausted. Increase the budget to resume." });
  // A task with a final review asks for the user's completion only once the review passed.
  if (task.status === "review" && finalPassed(task) && task.autonomy !== "hands-off") states.set(`${prefix}task|review`, { event: "completed", detail: completedDetail(task) });
  if (task.status === "blocked") states.set(`${prefix}task|blocked`, { event: "failed", detail: `Final review blocked the task${task.finalReview?.blockedReason ? ` — ${taskStatusMessage(task.finalReview.blockedReason)}` : ""}` });
  return states;
}

/** A review the user accepted over a failing verdict is not one that passed. */
function completedDetail(task: TaskLike): string {
  if (!task.finalReview) return "All specs complete. Confirm completion.";
  return task.finalReview.acceptedHead ? "Final review accepted. Confirm completion." : "Final review passed. Confirm completion.";
}

/** No final review record (older tasks, tasks without a target), or the current cycle's latest round passed. */
function finalPassed(task: TaskLike): boolean {
  const review = task.finalReview;
  if (!review || review.acceptedHead) return true;
  const latest = (review.rounds ?? []).filter((item) => (item.round ?? 0) >= (review.cycleStart ?? 1)).at(-1);
  return latest?.verdict === "can_complete";
}

function emit(prefix: string, before: Map<string, Notice> | null, after: Map<string, Notice>, send: (notice: Notice) => void) {
  const seen = active();
  // Keys this record is no longer in were left, so entering them again notifies again.
  for (const key of [...seen.keys()]) if (key.startsWith(prefix) && !after.has(key)) seen.delete(key);
  for (const [key, notice] of after) {
    if (before?.has(key)) continue;
    if (seen.has(key)) { seen.delete(key); seen.set(key, true); continue; }
    seen.set(key, true);
    while (seen.size > MAX_KEYS) seen.delete(seen.keys().next().value as string);
    send(notice);
  }
}

function deliver(targetId: string | undefined, title: string | undefined, cwd: string | undefined, notice: Notice) {
  if (!targetId) return;
  // source: a dev-task notice must not clear a chat's pending reply hint (it would release held wakes).
  notifications().add({ kind: "pi", event: notice.event, targetId, cwd: cwd ?? "", title: (title || "Development task").slice(0, 120), detail: notice.detail.slice(0, 300), source: "dev-task" });
}

/** Call after a task changed; `before` is the record before the change (null when unknown). Never throws. */
export function notifyTaskChange(before: TaskLike | null, after: TaskLike | null, options: NotifyOptions = {}): void {
  try {
    if (!after?.id || after.mainSession?.engine !== "pi" || !after.mainSession.id) return;
    emit(`${after.id}|`, before ? statesOf(before) : null, statesOf(after), (notice) => deliver(after.mainSession?.id, after.title, options.cwd, notice));
  } catch { /* a notification must never break the caller */ }
}

/** A draft entering awaiting_confirmation needs the user's confirmation. Never throws. */
export function notifyDraftChange(before: DraftLike | null, after: DraftLike | null, options: NotifyOptions = {}): void {
  try {
    if (after?.mainSession?.engine !== "pi") return;
    if (!after?.id || after.state !== "awaiting_confirmation") { if (after?.id) emit(`${after.id}|`, null, new Map(), () => {}); return; }
    const key = `${after.id}|draft|awaiting_confirmation`;
    const states = new Map<string, Notice>([[key, { event: "approval", detail: "Plan reviewed. Confirm to begin." }]]);
    const prior = before ? (before.state === "awaiting_confirmation" ? states : new Map<string, Notice>()) : null;
    emit(`${after.id}|`, prior, states, (notice) => deliver(after.mainSession?.id, after.title, options.cwd, notice));
  } catch { /* a notification must never break the caller */ }
}

export function _resetNotifyForTests(): void { globalThis.__devTasksNotified = undefined; }
