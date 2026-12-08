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
