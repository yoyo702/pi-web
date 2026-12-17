// A main agent working through a task without a pipeline (no Git target) records its progress itself
// with dev_task_spec_update; the card and the task tab show that record. Models tend to work for a long
// stretch and then update everything at once (a real task showed no change for 49 minutes, then three
// specs completed within 90 seconds), so the panel looks frozen. The turn-start note cannot help in
// the middle of a long turn, so the extension appends a short reminder to a tool result once enough
// work has passed without a record. Pipeline tasks are recorded by the server and need none.
export const NUDGE_AFTER_CALLS = Number(process.env.PI_WEB_DEV_TASKS_NUDGE_CALLS) || 15;
export const NUDGE_AFTER_MS = Number(process.env.PI_WEB_DEV_TASKS_NUDGE_MS) || 8 * 60_000;

export interface NudgeState { calls: number; since: number }
declare global { var __devTaskProgressNudge: Map<string, NudgeState> | undefined }
const states = () => (globalThis.__devTaskProgressNudge ??= new Map());

/** Counts one finished tool call of a chat; true when a reminder is due (and restarts the count). */
export function countToolCall(chat: string, now = Date.now()): boolean {
  const all = states();
  const state = all.get(chat) ?? { calls: 0, since: now };
  state.calls += 1;
  if (all.size >= 200 && !all.has(chat)) all.delete(all.keys().next().value!);
  all.set(chat, state);
  if (state.calls < NUDGE_AFTER_CALLS && now - state.since < NUDGE_AFTER_MS) return false;
  all.set(chat, { calls: 0, since: now });
  return true;
}
/** A progress record was just written (or the chat has nothing to record): start counting again. */
export function resetToolCalls(chat: string, now = Date.now()): void {
  const all = states();
  if (all.size >= 200 && !all.has(chat)) all.delete(all.keys().next().value!);
  all.set(chat, { calls: 0, since: now });
}

export function progressNudgeText(open: Array<{ id: string; title?: string }>): string {
  const names = open.map((spec) => spec.id).join("、");
  return `【任务进度提醒】已经做了不少工作却没有记录进度${names ? `（进行中的子 Spec：${names}）` : ""}。用户在任务卡片上看到的就是 dev_task_spec_update 记录的内容：现在把已经完成的开发步骤标为完成，把有运行证据的验收项勾上（没有证据的不要勾），再继续。以后每完成一个步骤就记一次，不要攒到最后。`;
}

// ---- Pipeline tasks: the main chat coordinates, the sub-agents do the work ----
// A real pipeline task burned its budget with the main chat doing 73 of its 129 calls by hand (reading files, running
// shell experiments to debug the environment, editing notes) while the pipeline waited, and 50 more in other plugins'
// housekeeping tools. The contract says the main agent only coordinates; this reminds it, in the middle of a long
// turn, after a run of hands-on calls without a single pipeline step.
export const COORDINATOR_AFTER_CALLS = Number(process.env.PI_WEB_DEV_TASKS_COORD_CALLS) || 6;
declare global { var __devTaskCoordinatorRuns: Map<string, number> | undefined }
const runs = () => (globalThis.__devTaskCoordinatorRuns ??= new Map());
/** The chat made a pipeline step (a dev_task_* or sub-agent tool call): the run of hands-on calls ends. */
export function resetCoordinatorRun(chat: string): void { runs().delete(chat); }
/** Counts one hands-on tool call; true when a reminder is due (and the run restarts). */
export function countHandsOnCall(chat: string): boolean {
  const all = runs();
  const next = (all.get(chat) ?? 0) + 1;
  if (next < COORDINATOR_AFTER_CALLS) { if (all.size >= 200 && !all.has(chat)) all.delete(all.keys().next().value!); all.set(chat, next); return false; }
  all.delete(chat);
  return true;
}
export function coordinatorNudgeText(taskId: string): string {
  return `【流水线提醒】任务 ${taskId} 走子 Agent 流水线：测试、实施、审查都由子 Agent 做，你只协调。你已经连续 ${COORDINATOR_AFTER_CALLS} 次自己动手（读文件、改文件、跑命令）而没有推进流水线。先看 dev_task_status 的 next：能派发就派发；子 Spec 受阻、冲突、审查未通过就停下，把原因告诉用户，不要自己排查环境或改代码；需要的信息交给子 Agent 去查。如果你现在做的是和这个任务无关的事，忽略这条提醒。`;
}
