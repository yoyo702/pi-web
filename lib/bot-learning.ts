// One engine-neutral result format, without giving child sessions the owner's tools.
import { getBot, requiresMemoryReview, listMemories } from "./bot-store";
import { canLearnFromWork, memoryProposals, proposeMemory, sharedNotes, writeAgentNote } from "./bot-memory";
import { memoryKey } from "./bot-memory-policy";
import { BOT_LIMITS, memoryHealth, memoryProject, type BotWork } from "./bot-types";

const prefix = "TIANFORGE_MEMORY ";
function eligible(work: BotWork, dispatch = false) {
  const bot = getBot(work.botId);
  return bot && canLearnFromWork(bot,work,dispatch);
}

export function learningInstruction(work: BotWork) {
  if (!eligible(work,true)) return "";
  const project = !work.workspace && !getBot(work.botId)?.disabledTools?.includes("bot_notes");
  return [
    "只在有新发现且经本轮验证时，才在最终报告末尾另起一行写一条长期记忆。系统会保存可撤销的内部经验，已有条目需要纠正时写明新依据。不要写密钥、任务流水、临时状态或未经证实的猜测。不要重复已有事实。",
    project ? "本项目构建、测试、架构经验用 project，跨项目协作习惯用 bot。" : "仅记录跨项目协作习惯，用 bot。",
    prefix + JSON.stringify({scope:project ? "project" : "bot",title:"简短标题",summary:"一句话摘要",body:"可复用的事实和使用条件",evidence:"验证方式及结果"}),
  ].join("\n");
}

export function collectLearning(work: BotWork, accept = true): string | undefined {
  if (!work.result || !work.result.includes(prefix)) return work.result;
  const lines = work.result.trimEnd().split("\n");
  const last = lines.at(-1)!;
  if (!last.startsWith(prefix)) return work.result;
  const report = lines.slice(0,-1).join("\n").trimEnd();
  try {
    if (!accept || work.status!=="done" || !report || !eligible(work) || work.checks?.some(c => !c.ok)) return report;
    const {scope,title,summary,body,evidence} = JSON.parse(last.slice(prefix.length));
    if (!["project","bot"].includes(scope) || ![title,body,evidence].every(v=>typeof v==="string" && v.trim()) ||
        (summary !== undefined && typeof summary !== "string")) return report;
    if (scope === "project" && (work.workspace || getBot(work.botId)?.disabledTools?.includes("bot_notes"))) return report;
    const project = scope === "project" ? memoryProject(work) : undefined;
    const notes = project ? sharedNotes(work.botId,project) : listMemories(work.botId);
    const before = notes.find(n=>memoryKey(n.title)===memoryKey(title));
    const text = body.trim()+"\n\n"+evidence.trim();
    if (before?.body === text || before?.body === body.trim()) return report;
    const draft = {
      project, id:before?.id, title:before?.title ?? title, summary, body:text, workId:work.id, engine:work.engine,
    };
    // Worker output can add a fact, never blindly replace another author's text.
    // The owner model reconciles collisions and full layers against current evidence.
    if (requiresMemoryReview(work.botId,work.chatId,work)) {
      proposeMemory(work.botId,work.sessionId!,"save",draft);
    } else if (before || notes.length >= BOT_LIMITS.memories) {
      proposeMemory(work.botId,work.sessionId!,"save",draft,"candidate");
    } else {
      writeAgentNote(work.botId,work.sessionId!,"save",draft);
    }
  } catch {
    // No model payload in logs. A malformed or rejected suggestion cannot fail the task.
    console.warn("[bots] Worker memory suggestion skipped");
  }
  return report;
}

// Only a worker suggestion that still needs space can trigger a follow-up.
// Never recreate a finished job, act on behalf of an incoming chat or evict a fact.
export function consolidation(work: BotWork) {
  if (work.status!=="done" || !eligible(work) || requiresMemoryReview(work.botId,work.chatId,work)) return;
  try {
    const pending=memoryProposals(work.botId);
    const item=pending.find(p=>p.handling!=="human" && p.workId===work.id && p.session===work.sessionId && !p.before && p.action==="save" && !p.skill);
    if (!item || (item.project && (item.project!==memoryProject(work) || getBot(work.botId)?.disabledTools?.includes("bot_notes"))) ||
        pending.some(p=>p.project===item.project && (p.action==="delete" || p.check))) return;
    const notes=item.project ? sharedNotes(work.botId,item.project) : listMemories(work.botId);
    const health=memoryHealth(notes);
    if (health.state!=="check" && health.state!=="review") return;
    return {key:item.key,scope:item.project ? work.projectLabel : "Bot",unchecked:health.unchecked};
  } catch { return; }
}

export function nextConsolidation(work:BotWork,now:number) {
  const pending=consolidation(work);
  if (!pending) return;
  const attempts=work.memoryRetry?.key===pending.key ? work.memoryRetry.attempts+1 : 1;
  if (attempts>2) return;
  return {key:pending.key,attempts,at:now+(attempts===1?5:30)*60_000};
}
