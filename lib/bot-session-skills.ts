import { executionGrant } from "./bot-work-access";
import { createHash } from "node:crypto";
import { incomingSkills } from "./bot-skill-library";
import type { BotSkillStatus } from "./api-types";
import { botIdOfCwd, botWorkspace, getBot, readWorks, sessionIndex } from "./bot-store";
import { checkIncomingSkills, loadBotSkills, type BotSkill } from "./bot-skill-catalog";
import type { BotEngine, BotModel } from "./bot-types";

export type WorkOwner = { botId: string; workId: string; piModel?: BotModel };
export type SessionSkills = { botId: string; role: "chat" | "worker"; enabled: BotSkill[]; fingerprint: string };

// An internal work reference covers the interval before the engine has assigned
// a session id. Reopens use the durable index and must still match the ledger.
export async function sessionSkills(engine: BotEngine, cwd: string, id: string, initial?: WorkOwner): Promise<SessionSkills | null> {
  const index = sessionIndex();
  if (id && index.taken(id)) return null;
  const worker = initial?.botId ?? (id && index.withBot({ id }).bot?.id);
  const botId = worker || botIdOfCwd(cwd);
  if (!botId) return null;
  const bot = getBot(botId);
  const role = worker ? "worker" : "chat";
  const empty: SessionSkills = { botId, role, enabled: [], fingerprint: "none" };
  if (!bot || (bot.guest && !worker)) return empty;
  const permitted = () => {
    if (getBot(botId)?.revision !== bot.revision) return false;
    if (!worker) return true;
    const work = readWorks(worker).find(w => initial ? w.id === initial.workId : w.sessionId === id);
    if (!work || work.botId !== worker || work.adopted || work.machine || work.takeover || work.once ||
      work.engine !== engine || work.cwd !== cwd || (work.sessionId && work.sessionId !== id)) return false;
    if (work.workspace) return cwd === botWorkspace(worker) && work.projectRoot === cwd && !work.worktree;
    return !!executionGrant(bot, work);
  };
  if (!permitted()) return empty;
  if (bot.guest) {
    const work = readWorks(botId).find(w=>initial ? w.id===initial.workId : w.sessionId===id);
    if (!work?.requestedSkills?.length) return empty;
    const enabled = await incomingSkills(bot.guest.machine.id,work.projectRoot,work.requestedSkills);
    if (!permitted() || (id && index.taken(id))) return empty;
    const fingerprint = createHash("sha256").update(JSON.stringify(enabled.map(s=>[s.skillId,s.version]))).digest("hex");
    return {botId,role,enabled,fingerprint};
  }
  const catalog = await loadBotSkills(botId);
  const chatId = worker ? readWorks(worker).find(w=>initial ? w.id===initial.workId : w.sessionId===id)?.chatId : id;
  if (chatId) await checkIncomingSkills(botId,chatId,catalog);
  const { enabled, fingerprint } = catalog;
  if (!permitted() || (id && index.taken(id))) return empty;
  return { botId, role, enabled, fingerprint };
}

// Read existing process snapshots only. Opening settings must not launch an agent.
type Live = { child?: unknown; skillReport?: { botId: string; role: BotSkillStatus["role"]; fingerprint: string; state: BotSkillStatus["state"] } };
export function liveSkillStatus(id: string, fingerprint: string): BotSkillStatus[] {
  const sessions = globalThis as unknown as Record<string, Map<string, Live> | undefined>;
  const statuses: BotSkillStatus[] = [];
  const compat = !getBot(id)?.disabledTools?.includes("bot_skill");
  const engines = { pi: "__piSessions", codex: "__piWebCodexChatSessions", claude: "__piWebClaudeChatSessions" } as const;
  for (const engine of Object.keys(engines) as BotEngine[]) {
    for (const live of sessions[engines[engine]]?.values() ?? []) {
      const report = live.skillReport;
      if (report?.botId !== id || (engine !== "pi" && !live.child)) continue;
      const { role } = report;
      const state = report.fingerprint === "none" ? "unavailable" : report.fingerprint !== fingerprint ? "reload"
        : report.state === "unavailable" && role === "chat" && compat ? "compat" : report.state;
      const existing = statuses.find(s => s.engine === engine && s.role === role && s.state === state);
      if (existing) existing.count++;
      else statuses.push({ engine, role, state, count: 1 });
    }
  }
  return statuses;
}
