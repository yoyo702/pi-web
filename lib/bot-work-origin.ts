import { BOT_ENGINES, type BotEngine, type BotView, type BotWork } from "./bot-types";

// A remote worker is owned by a hidden guest and has no chatId on that
// machine. Keep the return address in the Hub tab that opened the session.
const storageKey = "tianforge:bot-work-origins:v1";
const key = (machine: string | undefined, engine: BotEngine, id: string) => JSON.stringify([machine ?? "", engine, id]);
const listeners = new Set<() => void>();
type Origin = { machine?: string; workspace: string; name: string; title: string; engine: BotEngine; chatId: string; workId: string; updatedAt: number };
let origins: Map<string, Origin> | undefined;
function saved() {
  if (origins) return origins;
  origins = new Map();
  try {
    const entries = JSON.parse(sessionStorage.getItem(storageKey) ?? "[]");
    for (const [id, item] of entries.slice(-100)) {
      if (typeof id === "string" && Number.isFinite(item?.updatedAt) && BOT_ENGINES.includes(item?.engine) &&
        [item.name, item.workspace, item.chatId, item.workId, item.title].every(v => typeof v === "string" && v) &&
        (item.machine === undefined || typeof item.machine === "string")) origins.set(id, item);
    }
  } catch { /* Storage can be disabled. */ }
  return origins;
}

export function followWorkOrigins(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function origin(machine: string | undefined, bot: BotView, work: BotWork): Origin {
  return { machine, workspace: bot.workspace, name: bot.name, title: work.title, engine: work.chatEngine ?? "pi", chatId: work.chatId, workId: work.id, updatedAt: work.endedAt ?? work.createdAt };
}

export function rememberWorkOrigin(machine: string | undefined, bot: BotView, work: BotWork) {
  if (!work.sessionId || !work.chatId) return;
  const id = key(work.machine?.id ?? machine, work.engine, work.sessionId);
  const records = saved();
  records.delete(id);
  records.set(id, origin(machine, bot, work));
  if (records.size > 100) records.delete(records.keys().next().value!);
  try { sessionStorage.setItem(storageKey, JSON.stringify([...records])); } catch { /* Keep in memory. */ }
  for (const listener of listeners) listener();
}

export function rememberedOrigin(machine: string | undefined, engine: BotEngine, sessionId: string | null) {
  return sessionId ? saved().get(key(machine, engine, sessionId)) : undefined;
}

export function workOrigin(machine: string | undefined, engine: BotEngine, sessionId: string | null, bots: BotView[], remembered?: Origin) {
  if (!sessionId) return;
  if (remembered && remembered.machine !== machine) return remembered;
  for (const bot of bots) {
    const work = bot.works.find(w => !w.machine && w.engine === engine && w.sessionId === sessionId && w.chatId &&
      (!remembered || (remembered.workspace === bot.workspace && remembered.workId === w.id)));
    if (work) return origin(machine, bot, work);
  }
  // Older, already merged work may only be in the history page.
  if (remembered && bots.some(b => b.workspace === remembered.workspace)) return remembered;
}
