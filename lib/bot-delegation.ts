import { randomUUID } from "node:crypto";
import { botChats, handOver, stopBotChat } from "./bot-chats";
import { botMachines, callMachine, PeerUnreachable } from "./bot-peers";
import { nestedHandoffs, botIdOfCwd, botWorkspace, getBot, isDelegatedChat, listBots, machineOf, readHandoffs, readWorks, requireBot, saveHandoff } from "./bot-store";
import { BOT_HANDLE, BOT_WORK_ENDED, type BotHandoff } from "./bot-types";
import { botsChanged, botWork } from "./bots";
import { inbox, receiveHub } from "./bot-webhook";
import { badRequest, conflict } from "./http-error";

type Recipient = { id: string; name: string; handle: string; revision: number; projects: number; write: boolean; mcp: number; approval: string };

export async function remoteRecipients(machineId: string) {
  const machine = botMachines().find(m => m.id === machineId && m.state === "online");
  if (!machine) throw badRequest("Unknown machine");
  const candidates = await callMachine<Recipient[]>(machine, "delegate", { action: "list" });
  if (!Array.isArray(candidates)) throw conflict("Invalid recipients");
  const recipients = candidates.filter(r => r && typeof r.id === "string" && r.id && typeof r.name === "string" &&
    typeof r.handle === "string" && BOT_HANDLE.test(r.handle) && Number.isSafeInteger(r.revision));
  return { machine, recipients };
}

// A user can forward a reviewed result. Every hop belongs to the initial chat.
// Neither the target's project permissions nor its conversation travel with it.
export async function delegate(id: string, chatId: string, previous: string | undefined, target: string, text: string, recipient?: {id:string; machine?:string; revision:number}, objective?:string) {
  const goal=objective?.trim().slice(0,120)||undefined;
  const prior = previous && readHandoffs(id).find(h => h.id === previous && h.delegatedBy && h.status === "done");
  if (previous && !prior) throw conflict("No finished delegation");
  const source = (prior && prior.delegatedBy) || id;
  const chat = (await botChats(source, false, {find: prior ? prior.from.sessionId : chatId})).find(c => c.id === (prior ? prior.from.sessionId : chatId));
  const owner = requireBot(source);
  if (!chat || owner.paused || owner.guest || owner.disabledTools?.includes("bot_delegate")) throw conflict("Delegation unavailable");
  const from = prior ? prior.from : { cwd: botWorkspace(source), engine: chat.engine, sessionId: chat.id, title: chat.title };
  if (botIdOfCwd(from.cwd) !== source || isDelegatedChat(source, chat.id)) throw conflict("Cannot delegate an incoming request");
  const trail = prior ? prior.trail ?? [prior.botId] : [];
  const slash = target.lastIndexOf("/"), handle = target.slice(slash + 1).replace(/^@/, "");
  if (!BOT_HANDLE.test(handle) || !text.trim() || trail.length >= 4) throw badRequest("Choose a handle and a task within four hops");
  if (slash < 0) {
    const bot = listBots().find(b => b.handle === handle);
    if (!bot || (recipient && (recipient.id!==bot.id || recipient.revision!==bot.revision))) throw badRequest("Unknown or changed Bot");
    return handOver(bot.id, text, from, botsChanged, trail, goal);
  }
  const matches = botMachines().filter(m => m.name === target.slice(0, slash) && (!recipient?.machine || recipient.machine === m.id));
  if (matches.length !== 1 || matches[0].state !== "online") throw badRequest("Choose one online Hub machine");
  const { id: machineId, name } = matches[0], key = machineId + "/" + handle;
  if (trail.includes(key) || text.length > 4000) throw badRequest("Repeated target or task over 4000 characters");
  const existing = readHandoffs(source).find(h => h.remote?.machine.id === machineId && h.remote.handle === handle &&
    h.from.sessionId === chat.id && h.from.engine === chat.engine && h.text === text && h.goal === goal &&
    h.remote.recipient === recipient?.id && h.remote.revision === recipient?.revision &&
    JSON.stringify(h.trail) === JSON.stringify([...trail,key]) && h.status === "running");
  if (existing) return existing;
  const job: BotHandoff = { goal, id: "h-" + randomUUID(), botId: source, from, delegatedBy: source, trail: [...trail, key],
    text, chatId: null, engine: chat.engine, status: "running", createdAt: Date.now(), endedAt: null,
    remote: { machine: { id: machineId, name }, handle, recipient: recipient?.id, revision: recipient?.revision } };
  saveHandoff(job);
  botsChanged();
  await sync(job, "start");
  return readHandoffs(source).find(h => h.id === job.id) ?? job;
}

export async function incoming(grant: string, body: Record<string, unknown>) {
  const peer = machineOf(body.from);
  const { handle, key, action, text, recipient, revision } = (body.input ?? {}) as Record<string, unknown>;
  if (action === "list") return listBots().filter(b=>!b.paused && inbox(b.id,true).enabled).map(b=>({
    id:b.id, handle:b.handle, name:b.name, revision:b.revision, projects:b.grants.length, write:b.grants.some(g=>g.access==="write"),
    mcp:b.mcp?.length ?? 0, approval:b.approvals,
  }));
  const bot = listBots().find(b => recipient ? b.id===recipient : b.handle === handle);
  if (action === "start" && recipient && (bot?.handle!==handle || bot?.revision!==revision)) throw conflict("Recipient changed");
  if (!bot || typeof key !== "string" || !/^h-[a-f0-9-]{36}$/.test(key) ||
      typeof action !== "string" || !["start", "status", "cancel"].includes(action)) throw badRequest("Unknown Hub request");
  const answer = await receiveHub(bot.id, grant, peer, key, action, typeof text === "string" ? text : undefined);
  if (action !== "status") botsChanged();
  return answer;
}

type Action = "start" | "status" | "cancel";
const pending = new Set<string>();
async function sync(job: BotHandoff, action: Action) {
  const { machine, handle } = job.remote!;
  // Never resend the text after an uncertain delivery, or fall back to a namesake.
  const current = () => getBot(job.botId) && readHandoffs(job.botId).find(h => h.id === job.id && h.status === "running");
  if (!current()) return;
  let state: string, result: string | undefined, error: string | undefined;
  try {
    if (!botMachines().some(m => m.id === machine.id && m.state === "online")) throw new PeerUnreachable("Machine offline", false);
    const response = await callMachine<{ status: string; reply?: string }>(machine, "delegate", {
      handle, recipient: job.remote?.recipient, revision: job.remote?.revision, key: job.id, action, ...(action === "start" ? { text: job.text } : {}),
    });
    state = response.status;
    if (state === "replied" && typeof response.reply === "string") result = response.reply;
    else if (state !== "pending" && state !== "started") error = action === "cancel" ? "Cancelled" : "Request declined or failed";
  } catch (cause) {
    if (action === "cancel") throw cause;
    state = "offline";
    if (!(cause instanceof PeerUnreachable) || (action === "start" && !cause.sent)) error = String(cause);
  }
  const fresh = current();
  if (!fresh) return;
  const status = error ? "failed" : result ? "done" : "running";
  if (status !== "running" || state !== fresh.remote?.state) {
    saveHandoff({ ...fresh, status, result, error, endedAt: status === "running" ? null : Date.now(), remote: { ...job.remote!, machine, handle, state } });
    botsChanged();
  }
  if (status === "running") watch(job);
}

function watch(job: BotHandoff) {
  if (pending.has(job.id)) return;
  pending.add(job.id);
  setTimeout(() => {
    pending.delete(job.id);
    void sync(job, "status").catch(e => console.warn("[bots] delegation", e));
  }, 6000).unref();
}

export function resumeDelegations() {
  for (const { id } of listBots()) for (const job of readHandoffs(id)) if (job.remote && job.status === "running") watch(job);
}

export async function cancelDelegation(job: BotHandoff) {
  if (job.remote) return sync(job, "cancel");
  const current = readHandoffs(job.botId).find(h => h.id === job.id && h.status === "running");
  if (!current) return;
  saveHandoff({ ...current, status: "failed", error: "Cancelled", endedAt: Date.now() });
  for (const child of nestedHandoffs(current)) if (child.status==="running") await cancelDelegation(child);
  if (current.chatId) {
    await stopBotChat(current.engine, current.chatId);
    for (const work of readWorks(job.botId)) if (work.chatId === current.chatId && !BOT_WORK_ENDED.has(work.status)) await botWork().stop(job.botId, work.id);
  }
  botsChanged();
}
