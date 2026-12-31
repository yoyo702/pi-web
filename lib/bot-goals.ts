import { BOT_WORK_ENDED, type BotHandoff, type BotWork } from "./bot-types";

export type GoalMember = {
  id: string;
  name: string;
  chat: string;
  engine: string;
  goal?: string;
  done: boolean;
  failed: boolean;
  result?: string;
};
/** A label is private to a single origin. Pending batches never return partial results to an agent. */
export function goalGroups(work: BotWork[], jobs: { name: string; job: BotHandoff }[]) {
  const groups = new Map<string, GoalMember[]>();
  function append(item: GoalMember) {
    if (!item.goal) return;
    const key = JSON.stringify([item.chat, item.engine, item.goal]);
    const group = groups.get(key) ?? [];
    if (!group.some((row) => row.id === item.id)) group.push(item);
    groups.set(key, group);
  }
  for (const w of work)
    append({
      id: w.id,
      name: w.title,
      chat: w.chatId,
      engine: w.chatEngine ?? "pi",
      goal: w.goal,
      done: BOT_WORK_ENDED.has(w.status),
      failed: BOT_WORK_ENDED.has(w.status) && w.status !== "done",
      result: w.error || w.result,
    });
  for (const { name, job } of jobs)
    append({
      id: job.id,
      name: job.remote ? job.remote.machine.name + "/@" + job.remote.handle : name,
      chat: job.from.sessionId,
      engine: job.from.engine,
      goal: job.goal,
      done: job.status !== "running",
      failed: job.status === "failed",
      result: job.status === "done" ? job.result : job.error,
    });
  return [...groups].map(([key, items]) => {
    const done = items.filter((i) => i.done).length;
    const complete = done === items.length;
    return {
      key,
      goal: items[0].goal!,
      done,
      total: items.length,
      failed: items.filter((i) => i.failed).length,
      complete,
      items,
      summary: complete
        ? items.map((item) => item.name + " · " + (item.failed ? "✕" : "✓") + "\n" + (item.result ?? "")).join("\n\n")
        : undefined,
    };
  });
}
