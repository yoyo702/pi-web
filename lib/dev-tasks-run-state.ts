// "Is the task running, waiting for me, or stopped, and how far along is it?" One line the card and the task
// tab show, computed from what the browser already has (the task record, the pushed list of running chats and
// the wake status): no polling and no new request. Pure (client-safe).
import type { DevTaskWakeStatus, TaskV2Record } from "./dev-tasks-types";

export type RunStateKind = "running" | "waiting-you" | "paused" | "held" | "idle" | "ended";

export interface RunState {
  kind: RunStateKind;
  /** The headline: what is happening, or why it stopped. */
  headline: string;
  /** Details after the headline (what is running and since when, last activity, progress). */
  parts: string[];
  /** Idle for long enough with work left and nothing that explains it: offer to nudge. */
  stalled: boolean;
}

export const STALL_AFTER_MS = 10 * 60_000;

const JOB_TEXT: Record<string, string> = {
  tests: "Implementer writing tests", implement: "Implementer coding", fix: "Implementer fixing issues", merge_target: "Implementer merging the target branch",
  test_review: "Reviewer checking tests", code_review: "Reviewer checking code", final_review: "Reviewer checking the entire task",
};

/** "3 分钟" / "1 小时 5 分钟" / "刚刚"; `ms` below a minute is just now. */
export function durationText(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "Less than a minute";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}
const ago = (ms: number) => (ms < 60_000 ? "Just now" : `${durationText(ms)} ago`);

type Job = { phase: string; status: string; startedAt: string; endedAt?: string };

/** No final review gate (older tasks), an accepted one, or the current cycle's latest round passed. */
function awaitingCompletion(task: TaskV2Record): boolean {
  const review = task.finalReview as { cycleStart?: number; rounds?: Array<{ round?: number; verdict?: string }>; acceptedHead?: string } | null | undefined;
  if (!review || review.acceptedHead) return true;
  const latest = (review.rounds ?? []).filter((item) => (item.round ?? 0) >= (review.cycleStart ?? 1)).at(-1);
  return latest?.verdict === "can_complete";
}

export function devTaskRunState(task: TaskV2Record, context: { now: number; mainRunning: boolean; waiting: number; wakeStatus?: DevTaskWakeStatus }): RunState {
  const { now } = context;
  if (["completed", "cancelled", "reverted"].includes(task.status)) return { kind: "ended", headline: task.status === "completed" ? "Completed" : task.status === "cancelled" ? "Cancelled" : "Reverted", parts: [], stalled: false };
  const specs = task.specs.filter((spec) => spec.status !== "dropped" && spec.status !== "cancelled");
  const done = specs.filter((spec) => spec.status === "merged" || spec.status === "completed").length;
  const steps = specs.flatMap((spec) => spec.steps ?? []);
  const stepsDone = steps.filter((step) => step.status === "completed").length;
  const progress = `Spec ${done}/${specs.length}${steps.length ? ` · Steps ${stepsDone}/${steps.length}` : ""}`;

  const jobs: Array<{ job: Job; title: string }> = [];
  for (const spec of task.specs) for (const job of (spec.jobs ?? []) as Job[]) jobs.push({ job, title: spec.title });
  const finalJob = task.finalReview?.job as Job | null | undefined;
  if (finalJob) jobs.push({ job: finalJob, title: "Entire task" });
  const times = [Date.parse(task.updatedAt), ...jobs.flatMap(({ job }) => [Date.parse(job.startedAt), job.endedAt ? Date.parse(job.endedAt) : NaN])].filter(Number.isFinite);
  const last = times.length ? Math.max(...times) : now;
  const lastActivity = `Last update · ${ago(now - last)}`;

  const running = jobs.filter(({ job }) => job.status === "running");
  if (task.paused) {
    // A pause stops new work; sub-agents already running finish their job (the rest of the UI says so too).
    if (running.length) return { kind: "paused", headline: `Paused. ${running.length} running ${running.length === 1 ? "subagent" : "subagents"} will finish. No new jobs will start.`, parts: [lastActivity, progress], stalled: false };
    const why = task.paused.reason === "budget" ? "Budget exhausted" : task.paused.reason === "revision" ? "revision in progress, confirm or discard to continue" : "paused by you";
    return { kind: "paused", headline: `Paused (${why})`, parts: [lastActivity, progress], stalled: false };
  }
  if (context.wakeStatus) return { kind: "held", headline: "Auto-advance needs your input", parts: [lastActivity, progress], stalled: false };
  // Everything is merged and the final review (if any) passed: only the person's "confirm completion" is left.
  if (task.status === "review" && task.autonomy !== "hands-off" && awaitingCompletion(task)) {
    return { kind: "waiting-you", headline: "Awaiting completion confirmation", parts: [lastActivity, progress], stalled: false };
  }
  if (context.waiting > 0) return { kind: "waiting-you", headline: `Needs attention · ${context.waiting} ${context.waiting === 1 ? "item" : "items"}`, parts: [lastActivity, progress], stalled: false };
  if (running.length) {
    const first = running.reduce((a, b) => (Date.parse(a.job.startedAt) <= Date.parse(b.job.startedAt) ? a : b));
    const text = `${JOB_TEXT[first.job.phase] ?? "Subagent working"} (${first.title})`;
    return { kind: "running", headline: `Running · ${text}`, parts: [`Elapsed ${durationText(now - Date.parse(first.job.startedAt))}`, ...(running.length > 1 ? [`Plus ${running.length - 1} other active ${running.length === 2 ? "subagent" : "subagents"}`] : []), progress], stalled: false };
  }
  if (context.mainRunning) return { kind: "running", headline: "Main chat running", parts: [lastActivity, progress], stalled: false };
  const idleFor = now - last;
  const stalled = idleFor >= STALL_AFTER_MS;
  return {
    kind: "idle",
    headline: stalled ? `Idle for ${durationText(idleFor)}. May be stalled.` : "Idle",
    parts: [lastActivity, progress, ...(task.autoAdvance ? ["Auto-advance resumes after a subagent finishes or you take action"] : ["Auto-advance off. Send a message or select Continue."])],
    stalled,
  };
}
