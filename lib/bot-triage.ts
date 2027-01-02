// Only a live main-chat turn can own a report. Never persist this flag: a crash,
// a paused Bot or a later run must immediately put unresolved work back in view.
import { botWorkRunning, botWorkFailed, type BotWork } from "./bot-types";

type Entry = { taskId: string; sessionId: string; reasons: string[] };
declare global {
  var __botReportsInFlight: Set<Entry> | undefined;
}

export function trackBotReports(entries: Entry[], changed: () => void) {
  const active = (globalThis.__botReportsInFlight ??= new Set<Entry>());
  for (const entry of entries) active.add(entry);
  changed();
  return () => {
    for (const entry of entries) active.delete(entry);
    changed();
  };
}

export const outcomeOf = (work: BotWork) => work.deliveryNotice ? "delivery " + work.deliveryNotice.id : work.memoryRetry ? "memory "+work.memoryRetry.at : work.inspection && botWorkRunning(work)
  ? `inspection ${work.inspection.at}` : work.quietSince ? `quiet ${work.quietSince}` : `${work.status} ${work.endedAt}`;

export function activeReports(session: string) {
  return [...(globalThis.__botReportsInFlight ?? [])].filter(entry => entry.sessionId === session);
}

export function visibleWork(works: BotWork[], paused: boolean): BotWork[] {
  const active = globalThis.__botReportsInFlight;
  if (paused || !active?.size) return works;
  const entries = [...active];
  return works.map(work => {
    if (!work.reportPending || work.takeover || work.delivery || !entries.some(entry =>
      entry.taskId === work.id && entry.sessionId === work.chatId && entry.reasons.includes(outcomeOf(work)))) return work;
    if (botWorkFailed(work)) return { ...work, triaging: true };
    if (botWorkRunning(work) && work.inspection) return { ...work, inspecting: true };
    return work;
  });
}
