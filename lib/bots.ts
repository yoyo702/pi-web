// The process-wide side of Bots: the work manager, the dispatcher that wakes a Bot's chats, schedules and
// services, wired to real sessions. All of it lives on globalThis, so hot reloads and API routes share one.
//
// Reports use the development tasks' dispatcher (dev-tasks-wake.ts) with a store and texts of their own:
// persisted, retried, sent once the chat is free, and held after the user's Stop until they write again.
// Unlike there, a chat that asked the user something still hears of its other work.
/* eslint-disable @typescript-eslint/no-require-imports */
import { consolidation, nextConsolidation } from "./bot-learning";
import { outcomeOf, trackBotReports, visibleWork } from "./bot-triage";
import { botHubRows } from "./bot-activity";
import { botWorkspace, botsRoot, allBots, botIdOfCwd, updateBot, botWakesFile, clearLaunchFiles, ensureWorkspace, getBot, isWorkspaceWorker, listBots, claimSchedule, recordSchedule, recoverSchedules, noteWorkSessions, patchWork, readWorks, readHandoffs, roundsOf, setRounds } from "./bot-store";
import { BOT_REPORT_PREFIX, botReport } from "./bot-context";
import { listServices, startService, stopServices } from "./bot-commands";
import { botInboxQuestions, installBotAgents } from "./bot-agents";
import { incoming, resumeDelegations } from "./bot-delegation";
import { chatOwner, cliWakeSession, failHandoffs, handOver, recoverHandoffs, settleHandoffs, startBotChat } from "./bot-chats";
import { preflightWorker } from "./bot-preflight";
import { lockBots } from "./bot-lock";
import { openWorker, piSessions, sessionState } from "./bot-engines";
import { createBotGuests, readGuestDiff, type BotGuests } from "./bot-guests";
import { answerCall, callMachine, machineState, onPeersChanged, setDirectory } from "./bot-peers";
import { createBotWorkManager, type BotWorkManager } from "./bot-work";
import { BOT_WORK_ENDED, type BotHandoff, type BotHandoffSource, type BotSchedule, type BotWork } from "./bot-types";
import { createWakeDispatcher, type WakeDispatcher, type WakeSession, type WakeStore, type WakeTask } from "./dev-tasks-wake";
import { webProcess } from "./pi-web-process";

const TICK = 30_000;
const bus = () => require("../server/workspace-status.cjs") as { registerProvider(kind: string, provider: (options?: { taskDetails?: boolean }) => object): void; notify(kind: string): void; subscribe(listener: (message: { type: string }) => void): () => void };

type Shared = { manager: BotWorkManager; guests: BotGuests; wakes: WakeDispatcher; store: WakeStore; revision: number;
  /** Before the server stops its sessions: nothing new starts, and what they were doing is kept for the next start. Resolves once its services are down. */
  close(): Promise<unknown> };
declare global { var __tianforgeBots: Shared | undefined }

/** Pi's dialogs raise no notification of their own, and a Bot's come up while nobody looks. Never throws. */
export function notifyAsking({ botId, ...entry }: { botId: string; kind?: "pi" | "claude" | "codex"; targetId: string; cwd: string; projectRoot?: string; title: string; detail: string }): void {
  if (getBot(botId)?.notify.waiting === false) return;
  try { (require("../server/notifications.cjs") as { add(entry: object): unknown }).add({ kind: "pi", event: "approval", ...entry }); }
  catch (error) { console.warn(`[bots] cannot notify: ${error instanceof Error ? error.message : String(error)}`); }
}

/** Pages reload GET /api/bots when the revision moves. */
export function botsChanged(): void {
  const shared = globalThis.__tianforgeBots;
  if (shared) { shared.revision++; shared.guests.tell(); }
  bus().notify("bots");
}

const workById = (id: string): BotWork | undefined => {
  for (const bot of listBots()) { const work = readWorks(bot.id).find((item) => item.id === id); if (work) return work; }
  return undefined;
};
const wakeOf = (work: BotWork) => ({ cwd: botWakesFile(), taskId: work.id, sessionId: work.chatId, reason: outcomeOf(work) });
const roundsUsedUp = (work: BotWork) => roundsOf(work.botId, work.chatId) >= (getBot(work.botId)?.limits.maxRounds ?? 0);

/** A short interval must not duplicate work still running in a prior chat. */
export function scheduleActive(botId: string, scheduleId: string) {
  const runs = getBot(botId)?.scheduleRuns?.filter(r => r.schedule === scheduleId) ?? [];
  const active = runs.filter(r => r.session && (r.state === "started" || r.state === "uncertain"));
  if (runs.some(r=>r.state === "starting") || active.some(r => sessionState(r.engine,r.session!) !== "idle")) return true;
  if (!active.length) return false;
  // Local handoffs live on the recipient, remote ones on the sender. A parent
  // stays running until its descendants settle (see settleHandoffs).
  if (listBots().some(bot => readHandoffs(bot.id).some(h =>
    h.status === "running" && h.delegatedBy === botId &&
    active.some(r => r.engine === h.from.engine && r.session === h.from.sessionId)))) return true;
  const ids = new Set(active.map(r=>r.session));
  return readWorks(botId).some(w => ids.has(w.chatId) && (!BOT_WORK_ENDED.has(w.status) || w.reportPending)) ||
    botInboxQuestions(botId).some(q=>ids.has(q.chatId));
}

/** Sends a schedule's message to a chat of its own, so that runs do not pile up in one conversation. */
async function runSchedule(botId: string, schedule: BotSchedule, retryOf?: string) {
  if (scheduleActive(botId,schedule.id)) {
    if (retryOf) throw new Error("Previous schedule run still active");
    claimSchedule(botId,schedule,undefined,"Overlap");
    botsChanged();
    return;
  }
  const run = claimSchedule(botId, schedule, retryOf);
  if (!run) return;
  try {
    await startBotChat(botId, schedule.title + " · " + new Date().toLocaleString("sv-SE", { timeZone: schedule.timing.timeZone }).slice(0,16),
      `【定时】${schedule.title}\n\n${schedule.prompt}`, session => recordSchedule(botId,run.key,{session}));
    recordSchedule(botId,run.key,{state:"started"});
  } catch (error) {
    const active = getBot(botId)?.scheduleRuns?.find(r=>r.key === run.key);
    if (active) recordSchedule(botId,run.key,{state:active.session ? "uncertain" : "failed",error:String(error).slice(0,300)});
  } finally { botsChanged(); }
}

export async function retrySchedule(botId: string, key: string) {
  const bot = getBot(botId), prior = bot?.scheduleRuns?.find(r=>r.key===key);
  const schedule = bot?.schedules.find(s=>s.id === prior?.schedule);
  if (!schedule || !prior) throw new Error("Schedule unavailable");
  return runSchedule(botId,schedule,key);
}

/** Tells when any session starts or stops running, whatever its agent. */
async function onRunChanges(listener: () => void): Promise<() => void> {
  const offPi = (await piSessions()).subscribeRunningSessions(listener);
  const offCli = bus().subscribe((message) => { if (message.type === "claude_runtimes" || message.type === "codex_runtimes" || message.type === "bots") listener(); });
  return () => { offPi(); offCli(); };
}

/** Ends jobs from other chats once theirs has come to rest; looked at a moment after runs changed. */
function followHandoffs(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined, off: (() => void) | undefined, closed = false;
  const look = () => {
    if (closed || timer || !listBots().some((bot) => readHandoffs(bot.id).some((handoff) => handoff.status === "running"))) return;
    timer = setTimeout(() => { timer = undefined; void settleHandoffs(botsChanged).catch((error) => console.warn("[bots] handoffs:", error)); }, 1500);
    timer.unref?.();
  };
  void onRunChanges(look).then((unsubscribe) => { if (closed) unsubscribe(); else { off = unsubscribe; look(); } });
  return () => { closed = true; clearTimeout(timer); off?.(); };
}

function create(): Shared {
  const { createWakeStore } = require("../server/dev-tasks-wakes-store.cjs") as { createWakeStore(file: () => string): WakeStore };
  const store = createWakeStore(botWakesFile);
  const disabled = () => process.env.TIANFORGE_BOT_REPORTS_DISABLED === "1";
  const wakes = createWakeDispatcher({
    store, disabled,
    prefix: BOT_REPORT_PREFIX,
    trackUntilIdle: true,
    onAttempt: entries => trackBotReports(entries, botsChanged),
    core: () => ({
      // A wake names one piece of work; "completed" drops it, since its outcome is known or was withdrawn.
      show(_cwd: string, id: string): WakeTask {
        const work = workById(id);
        if (!work) throw Object.assign(new Error("Work no longer exists"), { status: 404 });
        return { id, title: work.title, status: work.reportPending ? "pending" : "completed", mainSession: { id: work.chatId } };
      },
      canProceed(task: unknown): string[] {
        const work = workById((task as WakeTask).id);
        return !work || getBot(work.botId)?.paused || roundsUsedUp(work) ? ["held"] : [];
      },
    }),
    message(groups) {
      const works = groups.flatMap(({ task }) => workById(task.id) ?? []);
      const chat = works[0], told = new Set(works.map((work) => work.id));
      const instructions=works.flatMap(work=>{
        const pending=consolidation(work);
        return pending ? ["记忆空间已满，新经验已保留。范围（数据）"+JSON.stringify(pending.scope)+"，未核查 "+pending.unchecked+" 条。先分页读完整层索引，按需读原文，用 bot_memory verify 记录核对依据。合并重复项，只删除已确认失效或冗余的条目，尽量腾出 10% 空间。保留所有有效或存疑内容。有空间后用 bot_memory candidates 和 resolve 处理保留的新经验。"] : [];
      });
      const outcomes=works.filter(work=>!work.memoryRetry);
      const report=outcomes.length ? botReport(outcomes, chat ? readWorks(chat.botId).filter((work) => work.chatId === chat.chatId && !BOT_WORK_ENDED.has(work.status) && !told.has(work.id)) : []) :
        BOT_REPORT_PREFIX+"记忆整理复查，无需重复报告任务结果。若无待处理项则结束。";
      return [report,...instructions].join("\n");
    },
    delivered(chatId, entries) {
      let botId: string | undefined;
      for (const entry of entries) {
        const work = workById(entry.taskId);
        if (!work) continue;
        botId = work.botId;
        // The Bot may have sent it on already and it may have ended again: that outcome is still to come.
        if (chatId === work.chatId && entry.reasons.includes(outcomeOf(work))) {
          const saved = patchWork(work.botId, work.id, { reportPending: undefined, deliveryNotice: undefined, memoryRetry:nextConsolidation(work,Date.now()) });
          if (saved) manager.refreshDeadline(saved);
        }
      }
      if (botId) setRounds(botId, chatId, roundsOf(botId, chatId) + 1);
      botsChanged();
    },
    dropped(chatId, entries, reason) {
      // A chat that is gone hears of nothing any more; for one that could not be woken it stays until the user writes there.
      if (reason === "gone") for (const entry of entries) {
        const work = workById(entry.taskId);
        if (work && work.chatId === chatId && entry.reasons.includes(outcomeOf(work)))
          patchWork(work.botId, work.id, { reportPending: undefined, deliveryNotice: undefined, memoryRetry: undefined });
      }
      failHandoffs(chatId, reason === "gone" ? "Its chat was deleted" : "Its chat could not be woken with the outcome. Open it to go on");
      botsChanged();
    },
    async live(id) {
      const owner = chatOwner(id);
      if (owner && owner.engine !== "pi") return await cliWakeSession(owner.engine, id, owner.cwd, false) ?? undefined;
      const wrapper = (await piSessions()).getRpcSession(id);
      return wrapper?.isAlive() ? wrapper as unknown as WakeSession : undefined;
    },
    async start(id) {
      const owner = chatOwner(id);
      if (owner && owner.engine !== "pi") return (await cliWakeSession(owner.engine, id, owner.cwd, true))!;
      return await (await piSessions()).getOrStartRpcSession(id) as unknown as WakeSession;
    },
    subscribeChanges: onRunChanges,
    warn: (message) => console.warn(`[bots] ${message}`),
  });
  const manager = createBotWorkManager({
    open: openWorker, preflight: preflightWorker,
    asking(work) {
      // Claude and Codex notify of their own approvals.
      if (work.engine === "pi") notifyAsking({ botId: work.botId, targetId: work.sessionId!, cwd: work.cwd ?? work.projectRoot, projectRoot: work.projectRoot, title: work.title, detail: work.ask?.text ?? "Waiting for your answer in its session" });
    },
    // Work for a Bot of another machine is told there (bot-guests.ts).
    report(work) { if (!getBot(work.botId)?.guest) wakes.enqueue(wakeOf(work)); },
    changed: botsChanged,
    remote: { state: machineState, call: callMachine },
  });
  const guests = createBotGuests({ manager });
  const offPeers = onPeersChanged(() => { botsChanged(); void manager.pump(); });
  recoverSchedules();
  const starting = new Set<string>();
  const timer = setInterval(() => {
    try {
      manager.tick();
      guests.tell();
      if (disabled()) return;
      for (const bot of listBots()) for (const schedule of bot.schedules) {
        const key = bot.id + "/" + schedule.id;
        if (!schedule.enabled || !schedule.nextAt || Date.parse(schedule.nextAt) > Date.now() || starting.has(key)) continue;
        // Missed by more than a quarter of an hour (the computer slept, the Bot was paused): wait for the next time.
        if (bot.paused || Date.now() - Date.parse(schedule.nextAt) > 15 * 60_000) { claimSchedule(bot.id,schedule,undefined,bot.paused ? "Paused" : "Missed"); botsChanged(); continue; }
        starting.add(key);
        void runSchedule(bot.id, schedule).catch(error=>console.warn("[bots] schedule",error)).finally(() => starting.delete(key));
      }
    } catch (error) { console.error("[bots] tick failed:", error); }
  }, TICK);
  timer.unref?.();
  const unfollow = followHandoffs();
  return { manager, guests, wakes, store, revision: 0, close() { clearInterval(timer); unfollow(); offPeers(); guests.close(); manager.close(); wakes.stop(); return stopServices(); } };
}

function shared(): Shared {
  if (!globalThis.__tianforgeBots) {
    // A second manager would run the same work once more.
    if (webProcess()) throw new Error("Bots live in the web process");
    lockBots(botsRoot());
    const created = globalThis.__tianforgeBots = create();
    clearLaunchFiles();
    // Work from before there was a list of its sessions.
    for (const bot of allBots()) {
      noteWorkSessions(bot);
      if (!bot.guest) {
        try { ensureWorkspace(bot.id); }
        catch (error) { console.warn("[bots] Cannot prepare workspace", error); }
      }
    }
    const boot = Date.now().toString(36);
    bus().registerProvider("bots", options => ({
      revision: `${boot}:${globalThis.__tianforgeBots?.revision ?? 0}`,
      ...(options?.taskDetails && { botTasks: botHubRows(listBots().map(({ name, id, paused }) => ({
        name, workspace: botWorkspace(id), works: visibleWork(readWorks(id), paused), questions: botInboxQuestions(id),
      }))) }),
    }));
    installBotAgents();
    created.wakes.start();
    created.manager.recover();
    created.guests.tell();
    recoverHandoffs();
    resumeDelegations();
  }
  return globalThis.__tianforgeBots;
}

export const botWork = (): BotWorkManager => shared().manager;
/** Called after listen when Bots have work, reports or schedules, and before a page changes them. Throws when another process runs them. */
export function startBots(): void { shared(); }

/** What the Hub brings (server/hub/bot-relay.cjs): which other machines there are, an answer, or a call from one of them. */
export async function hubBotCall(grantId: string, op: unknown, body: Record<string, unknown>): Promise<unknown> {
  if (op === "directory") setDirectory(grantId, body.machines);
  else if (op === "answer") answerCall(body);
  else if (op === "pi-relay") return (await import("./bot-model-relay")).handleModelRelay(grantId, body.from, (body.input ?? {}) as Record<string, unknown>);
  else if (op === "diff") return readGuestDiff(body.from, (body.input ?? {}) as Record<string, unknown>);
  else if (op === "delegate") { shared(); return incoming(grantId, body); }
  else return shared().guests.handle(body.from, String(op), (body.input ?? {}) as Record<string, unknown>);
  return {};
}

/** Starts a configured service of a project, in its folder or in that of a piece of work. */
export async function startBotService(botId: string, projectRoot: string, name: string, workId?: string): Promise<Awaited<ReturnType<typeof startService>>> {
  shared();
  const grant = getBot(botId)?.grants.find((item) => !item.machine && item.projectRoot === projectRoot), config = grant?.services?.find((item) => item.name === name);
  if (!grant || !config) throw new Error(`这个项目没有配置叫「${name}」的服务`);
  const work = workId ? readWorks(botId).find((item) => item.id === workId) : undefined;
  if (workId && (!work?.cwd || work.machine || work.projectRoot !== projectRoot || work.delivery)) throw new Error(`${workId} 不是这个项目里还保留着目录的活`);
  return startService({ botId, projectRoot, projectLabel: grant.label, config, cwd: work?.cwd ?? projectRoot, workId, changed: botsChanged });
}
export const botServices = listServices;

/** Gives a Bot a job from another chat; its result goes back there. */
export function handToBot(botId: string, text: string, from: BotHandoffSource): Promise<BotHandoff> {
  shared();
  return handOver(botId, text, from, botsChanged);
}

/** The user's Stop, or a message of theirs, in any chat (rpc-manager). Never throws. */
export function noteBotUserAction(chatId: string, cwd: string, kind: "abort" | "prompt"): void {
  const web = webProcess();
  if (web) return web.tell("noteBotUserAction", chatId, cwd, kind);
  try {
    const botId = botIdOfCwd(cwd);
    if (!botId || !getBot(botId) || isWorkspaceWorker(chatId)) return;
    // A message of the user starts a new count of unattended reports, and brings an archived Bot back out.
    if (kind === "prompt") setRounds(botId, chatId, 0);
    if (kind === "prompt" && getBot(botId)?.archived) updateBot(botId, null, { archived: false });
    const { wakes } = shared();
    wakes.userAction(chatId, kind);
    // Also what was given up meanwhile.
    if (kind === "prompt") for (const work of readWorks(botId)) if (work.chatId === chatId && work.reportPending) { wakes.enqueue(wakeOf(work)); wakes.retryWakes(work.id); }
    botsChanged();
  } catch (error) { console.warn(`[bots] ${error instanceof Error ? error.message : String(error)}`); }
}

/** After the Bot was resumed or its settings changed. A chat the user stopped still waits for their next message. */
export function retryBotReports(botId: string): void {
  const { wakes, manager } = shared();
  for (const work of readWorks(botId)) if (work.reportPending) wakes.retryWakes(work.id, true);
  void manager.pump();
}

/** Why outcomes a chat has not heard of are kept back; null when none are. */
export function heldReports(botId: string): Record<string, "stopped" | "limit"> {
  const { store } = shared(), held: Record<string, "stopped" | "limit"> = {};
  for (const work of readWorks(botId)) {
    if (!work.reportPending) continue;
    if (store.isHeld(work.chatId)) held[work.chatId] = "stopped";
    else if (roundsUsedUp(work)) held[work.chatId] = "limit";
  }
  return held;
}

/** Whether the user does not want to hear when this Bot is done, also with what they asked it themselves. */
export function botDoneMuted(cwd: string): boolean {
  try { const botId = botIdOfCwd(cwd); return !!botId && getBot(botId)?.notify.done === false; } catch { return false; }
}

/**
 * Whether the end of a run nobody typed is worth a notification: a work session's reply is for its Bot,
 * and a Bot's reply to a report only once nothing it handed out from that chat is left. The outcomes the
 * run answered are still marked as pending here, so only newer ones count.
 */
export function botRunNotice(chatId: string, cwd: string, runStartedAt: number): "skip" | "notify" | null {
  try {
    const botId = botIdOfCwd(cwd);
    if (botId && isWorkspaceWorker(chatId)) return "skip";
    if (botId && getBot(botId)?.notify.done === false) return "skip";
    if (botId) return readWorks(botId).some((work) => work.chatId === chatId && (!BOT_WORK_ENDED.has(work.status) || (work.reportPending && (work.endedAt ?? 0) > runStartedAt))) ? "skip" : "notify";
    return allBots().some((bot) => readWorks(bot.id).some((work) => work.sessionId === chatId)) ? "skip" : null;
  } catch { return null; }
}
