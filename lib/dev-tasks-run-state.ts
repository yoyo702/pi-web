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
  tests: "实施子 Agent 正在写测试", implement: "实施子 Agent 正在实现", fix: "实施子 Agent 正在修复", merge_target: "实施子 Agent 正在合入目标分支",
  test_review: "测试审查子 Agent 正在审查测试", code_review: "代码审查子 Agent 正在审查代码", final_review: "整体审查子 Agent 正在审查整个任务",
};

/** "3 分钟" / "1 小时 5 分钟" / "刚刚"; `ms` below a minute is just now. */
export function durationText(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "不到 1 分钟";
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  return rest ? `${hours} 小时 ${rest} 分钟` : `${hours} 小时`;
}
const ago = (ms: number) => (ms < 60_000 ? "刚刚" : `${durationText(ms)}前`);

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
  if (["completed", "cancelled", "reverted"].includes(task.status)) return { kind: "ended", headline: task.status === "completed" ? "已完成" : task.status === "cancelled" ? "已取消" : "已整体撤回", parts: [], stalled: false };
  const specs = task.specs.filter((spec) => spec.status !== "dropped" && spec.status !== "cancelled");
  const done = specs.filter((spec) => spec.status === "merged" || spec.status === "completed").length;
  const steps = specs.flatMap((spec) => spec.steps ?? []);
  const stepsDone = steps.filter((step) => step.status === "completed").length;
  const progress = `子 Spec ${done}/${specs.length}${steps.length ? ` · 步骤 ${stepsDone}/${steps.length}` : ""}`;

  const jobs: Array<{ job: Job; title: string }> = [];
  for (const spec of task.specs) for (const job of (spec.jobs ?? []) as Job[]) jobs.push({ job, title: spec.title });
  const finalJob = task.finalReview?.job as Job | null | undefined;
  if (finalJob) jobs.push({ job: finalJob, title: "整个任务" });
  const times = [Date.parse(task.updatedAt), ...jobs.flatMap(({ job }) => [Date.parse(job.startedAt), job.endedAt ? Date.parse(job.endedAt) : NaN])].filter(Number.isFinite);
  const last = times.length ? Math.max(...times) : now;
  const lastActivity = `最近一次记录：${ago(now - last)}`;

  const running = jobs.filter(({ job }) => job.status === "running");
  if (task.paused) {
    // A pause stops new work; sub-agents already running finish their job (the rest of the UI says so too).
    if (running.length) return { kind: "paused", headline: `已暂停：${running.length} 个运行中的子 Agent 会跑完，之后不再派发新的`, parts: [lastActivity, progress], stalled: false };
    const why = task.paused.reason === "budget" ? "预算用完" : task.paused.reason === "revision" ? "需求修订中，确认或放弃修订草稿后继续" : "你暂停了";
    return { kind: "paused", headline: `已停下：任务已暂停（${why}）`, parts: [lastActivity, progress], stalled: false };
  }
  if (context.wakeStatus) return { kind: "held", headline: "已停下：自动推进在等你", parts: [lastActivity, progress], stalled: false };
  // Everything is merged and the final review (if any) passed: only the person's "confirm completion" is left.
  if (task.status === "review" && task.autonomy !== "hands-off" && awaitingCompletion(task)) {
    return { kind: "waiting-you", headline: "在等你确认完成", parts: [lastActivity, progress], stalled: false };
  }
  if (context.waiting > 0) return { kind: "waiting-you", headline: `在等你处理 ${context.waiting} 项`, parts: [lastActivity, progress], stalled: false };
  if (running.length) {
    const first = running.reduce((a, b) => (Date.parse(a.job.startedAt) <= Date.parse(b.job.startedAt) ? a : b));
    const text = `${JOB_TEXT[first.job.phase] ?? "子 Agent 正在工作"}（${first.title}）`;
    return { kind: "running", headline: `运行中：${text}`, parts: [`已运行 ${durationText(now - Date.parse(first.job.startedAt))}`, ...(running.length > 1 ? [`另有 ${running.length - 1} 个子 Agent 同时运行`] : []), progress], stalled: false };
  }
  if (context.mainRunning) return { kind: "running", headline: "运行中：主聊天正在处理", parts: [lastActivity, progress], stalled: false };
  const idleFor = now - last;
  const stalled = idleFor >= STALL_AFTER_MS;
  return {
    kind: "idle",
    headline: stalled ? `没有在运行：已空闲 ${durationText(idleFor)}，可能停住了` : "没有在运行",
    parts: [lastActivity, progress, ...(task.autoAdvance ? ["自动推进开着：子 Agent 结束或你操作后会继续"] : ["自动推进已关闭：需要你发送消息或点继续"])],
    stalled,
  };
}
