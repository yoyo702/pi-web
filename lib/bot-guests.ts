// Work that Bots of other machines hand to this one (bot-peers.ts, server/hub/bot-relay.cjs). Each such Bot gets
// a stand-in, a hidden Bot of its own (`saveGuest`), so that its work runs through the same manager as any
// other: order, worktrees, checks, limits, restarts. What happens to it is told to the machine of the Bot after
// every change, all of it each time, until that machine has confirmed it.
import { grantOf } from "./bot-work-access";
import { botDiff, validCheckoutDirectory } from "./bot-git";
import { incomingSkills } from "./bot-skill-library";
import { createHash } from "node:crypto";
import { listServices, serviceLog, startService, stopService, stopServices } from "./bot-commands";
import { badRequest, conflict, HttpError, notFound } from "./http-error";
import { callMachine, machineState } from "./bot-peers";
import { findProjectSession, listProjectSessions, readProjectSession } from "./bot-sessions";
import { allBots, getBot, getGuest, grantsOf, machineOf, patchWork, readWorks, saveGuest, type BotInput } from "./bot-store";
import { botWorkDeliverable, BOT_ENGINES, BOT_LIMITS, BOT_WORK_ENDED, BOT_WORK_NEWS, sameMachine, type Bot, type BotEngine, type BotGrant, type BotMachine, type BotWork, type BotWorkNews, type PortableSkill } from "./bot-types";
import { readWorkReview, type BotWorkManager } from "./bot-work";
import { getProjectCatalog } from "./project-catalog";

const COLLECT = 250;
/** Ended work that is told again after a restart, as what was confirmed is only in memory. */
const RECENT = 7 * 24 * 3_600_000;

type Input = Record<string, unknown>;

const validDigest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
function validRequest(ref: PortableSkill) {
  return ref && Object.keys(ref).length === 4 &&
    typeof ref.name === "string" && /^[a-z0-9-]{1,64}$/.test(ref.name) &&
    typeof ref.source === "string" && ref.source.length <= 256 && /^[\w.-]+\/[\w.-]+@[a-z0-9-]+$/.test(ref.source) &&
    validDigest(ref.version) && validDigest(ref.id);
}
// Read-only calls must not rely on the manager or guest dispatcher cached
// before a dev reload. They must not change the guest's grants or settings.
export function readGuestDiff(from: unknown, input: Input) {
  const machine = machineOf(from);
  const botId = (input.bot as { id?: unknown } | undefined)?.id;
  if (typeof botId !== "string") throw badRequest("bot is required");
  const guest = getGuest(botId);
  if (!guest?.guest || !sameMachine(guest.guest.machine, machine)) throw new HttpError(403, "This work belongs to another machine");
  const work = readWorks(guest.id).find(item => item.id === input.workId);
  if (!work || work.machine || work.adopted || !botWorkDeliverable(work)) throw notFound("No worktree to review");
  return botDiff(work, input.since === true);
}

export type BotGuests = ReturnType<typeof createBotGuests>;

export function createBotGuests({ manager, call = callMachine, state = machineState }: { manager: BotWorkManager; call?: typeof callMachine; state?: typeof machineState }) {
  /** What the other machine has confirmed: a hash by work, for each stand-in. */
  const confirmed = new Map<string, Map<string, string>>();
  /** Stand-ins that are telling right now, and whether something changed meanwhile. */
  const telling = new Map<string, boolean>();
  let timer: ReturnType<typeof setTimeout> | undefined, closed = false, last = 0;

  const newsOf = (work: BotWork) => Object.fromEntries(BOT_WORK_NEWS.map((field) => [field, field==="remoteServices" ? listServices(work.botId).filter(s=>s.workId===work.id) : work[field]])) as Omit<BotWorkNews, "id" | "at">;
  const hashOf = (work: BotWork) => createHash("sha256").update(JSON.stringify(newsOf(work))).digest("base64");
  /** Rises also when the clock does not, so that the order is never in doubt. */
  const stamped = (work: BotWork): BotWorkNews => ({ id: work.id, at: last = Math.max(last + 1, Date.now()), ...newsOf(work) });
  const workOf = (botId: string, id: string): BotWork => {
    const work = readWorks(botId).find((item) => item.id === id);
    if (!work) throw notFound(`这台机器上没有编号为 ${id} 的活`);
    return work;
  };

  async function tellOne({ id, guest }: Bot): Promise<void> {
    const works = readWorks(id), before = confirmed.get(id), known = new Map<string, string>();
    // Without the works that are gone.
    for (const work of works) { const hash = before?.get(work.id); if (hash) known.set(work.id, hash); }
    confirmed.set(id, known);
    for (const work of works) {
      if (BOT_WORK_ENDED.has(work.status) && !work.reportPending && Date.now() - (work.endedAt ?? 0) > RECENT) continue;
      const hash = hashOf(work);
      if (known.get(work.id) === hash) continue;
      const tell = () => call<{ stop?: boolean; behind?: number }>(guest!.machine, "news", { botId: guest!.botId, news: stamped(work) });
      let answer = await tell();
      if (answer.behind) { last = Math.max(last, answer.behind); answer = await tell(); }
      known.set(work.id, hash);
      const now = readWorks(id).find((item) => item.id === work.id);
      if (now?.reportPending && hashOf(now) === hash) patchWork(id, work.id, { reportPending: undefined });
      if (answer.stop && !BOT_WORK_ENDED.has(work.status)) await manager.stop(id, work.id);
    }
  }
  /** Each Bot by itself: a machine that does not answer never holds up what others wait for. */
  async function run(bot: Bot): Promise<void> {
    if (telling.has(bot.id)) { telling.set(bot.id, true); return; }
    telling.set(bot.id, false);
    try { await tellOne(bot); }
    catch (error) { console.warn(`[bots] could not tell ${bot.guest!.machine.name} about its work yet: ${error instanceof Error ? error.message : String(error)}`); }
    const again = telling.get(bot.id);
    telling.delete(bot.id);
    if (again) tell();
  }
  /** Something may have changed. */
  function tell(): void {
    if (closed || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      for (const bot of allBots()) if (bot.guest && state(bot.guest.machine) === "online") void run(bot);
    }, COLLECT);
    timer.unref?.();
  }

  /** Only what is one of this machine's own projects. */
  const projects = (roots: unknown): BotGrant[] => getProjectCatalog().projects.filter((item) => Array.isArray(roots) && roots.includes(item.projectRoot))
    .map(({ projectRoot, label }) => ({ projectRoot, label, access: "read", worktree: true }));

  async function start(botId: string, input: Input, relay: boolean): Promise<BotWork> {
    const { id, title, prompt, engine, access, projectRoot, worker, model, effort, adopted, of, sessionId, inbox, createdAt, rules } = (input.work ?? {}) as Partial<BotWork>;
    if (typeof id !== "string" || !/^w-[0-9a-f]{8}$/.test(id) || !title || !prompt || prompt.length > BOT_LIMITS.prompt || !BOT_ENGINES.includes(engine!) || (access !== "read" && access !== "write")) throw badRequest("看不懂派来的活：两边的 TianForge 版本可能不一样");
    if (relay && (engine !== "pi" || !model?.provider || !model.modelId || adopted || sessionId || (input.work as BotWork).once)) throw refused();
    const [guestGrant] = grantsOf([input.grant]);
    if (guestGrant.machine || guestGrant.projectRoot !== projectRoot || guestGrant.access !== access) throw refused();
    const [project] = projects([projectRoot]);
    if (!project) throw notFound(`这台机器的项目里没有 ${String(projectRoot)}`);
    // The user agreed to a session of this project, and only this machine knows where it runs.
    const own = adopted ? await findProjectSession([project], engine!, String(sessionId)) : null;
    const refs = (input.work as BotWork).requestedSkills ?? [];
    if (!Array.isArray(refs) || refs.length > 500 || !refs.every(validRequest)) throw badRequest("Invalid skill request");
    const machine = getBot(botId)?.guest?.machine;
    const skills = !adopted && machine ? await incomingSkills(machine.id,project.projectRoot,refs) : [];
    const missingSkills = refs.filter(r=>!skills.some(s=>s.name===r.name && s.version===r.version && s.skillPackage===r.source)).map(r=>r.source);
    return manager.accept({ guestGrant, ...((input.work as BotWork).once === true ? {once:true} : {}), ...(refs.length ? {requestedSkills:refs,missingSkills} : {}), id, botId, chatId: "", title: title.slice(0, BOT_LIMITS.workTitle), prompt, engine: engine!, access, projectRoot: project.projectRoot, projectLabel: project.label,
      ...(typeof rules === "string" ? { rules: rules.slice(0, 12000) } : {}), ...(worker ? { worker } : {}), ...(relay ? {modelSource: "relay" as const} : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(adopted ? { adopted } : {}), ...(of && access === "read" ? { of } : {}), ...(inbox?.length ? { inbox } : {}),
      status: "queued", cwd: own?.cwd ?? null, sessionId: own?.id ?? null, createdAt: createdAt ?? Date.now(), startedAt: null, endedAt: null });
  }

  /** Whether what belongs to `owner` is none of this machine's business. One that left the Hub and came back under another name is let in. */
  const isOthers = (owner: BotMachine | undefined, machine: BotMachine) => !!owner && !sameMachine(owner, machine);
  const refused = () => new HttpError(403, "这不是这台机器派的活");

  /** A call from `from`, whose id and name the Hub vouches for. */
  async function handle(from: unknown, op: string, input: Input): Promise<unknown> {
    if (op === "diff") return readGuestDiff(from, input);
    const machine: BotMachine = machineOf(from);
    if (op === "news") {
      const news = input.news as BotWorkNews | undefined;
      if (typeof input.botId !== "string" || typeof news?.id !== "string") throw badRequest("news is required");
      if (getBot(input.botId) && isOthers(readWorks(input.botId).find((work) => work.id === news.id)?.machine, machine)) throw refused();
      return manager.follow(input.botId, news.id, news);
    }
    if (op === "pi-models") {
      if (!projects(input.roots).length) throw refused();
      // Local snapshot only. No project extensions, credentials, URLs, or model configuration cross the Hub.
      const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
      const { installAccountModelDiscovery } = await import("./account-model-discovery");
      const runtime = await ModelRuntime.create({ refreshOnCreate: false });
      await runtime.refresh({ allowNetwork: false });
      await installAccountModelDiscovery(runtime);
      return { models: runtime.getAvailableSnapshot().slice(0, 500).map(({ provider, id }) => ({ provider, modelId: id })) };
    }
    if (op === "sessions") return { sessions: await listProjectSessions(projects(input.roots), { engine: input.engine as BotEngine | undefined, query: typeof input.query === "string" ? input.query : undefined }) };
    if (op === "session") {
      const { grant, ...session } = await findProjectSession(projects(input.roots), input.engine as BotEngine, String(input.id), () => {
        if (typeof input.botId !== "string" || typeof input.workId !== "string" || input.messages === 0) return;
        const guest = getGuest(input.botId);
        if (!guest?.guest || guest.guest.botId !== input.botId || isOthers(guest.guest.machine, machine)) return;
        const work = readWorks(guest.id).find(w => w.id === input.workId);
        if (work && grantOf(guest, work)) return { ...work, recentTools: manager.stepsOf(work) };
      });
      return { session: { ...session, projectRoot: grant.projectRoot }, messages: input.messages === 0 || session.transcript === "pending" ? [] : await readProjectSession(session.engine, session.id, session.cwd, typeof input.messages === "number" ? input.messages : undefined) };
    }
    const { id: botId, ...settings } = (input.bot ?? {}) as { id?: string } & Pick<BotInput, "name" | "approvals" | "limits" | "notify" | "paused">;
    const workId = String(input.workId ?? "");
    if (typeof botId !== "string") throw badRequest("bot is required");
    const guest = getGuest(botId);
    if (isOthers(guest?.guest?.machine, machine)) throw refused();
    if (op === "service") {
      const work = guest && readWorks(guest.id).find(w=>w.id===workId);
      if (!guest || !work || work.machine || work.adopted || work.once || work.access!=="write" || !work.worktree)
        throw refused();
      const services = listServices(guest.id).filter(s=>s.workId===work.id);
      const service = services.find(s=>s.id===input.id);
      if (input.action==="stop" && service) {
        await stopService(service.id);
        tell();
        return {stopped:service.id,news:stamped(workOf(guest.id,workId))};
      }
      const grant = grantOf(guest, work);
      if (guest.paused || work.delivery || work.takeover || !grant?.worktree || grant.access!=="write" ||
          !projects([work.projectRoot]).length) throw refused();
      if (input.action==="list") return {services};
      if (input.action==="logs" && service) return {service,log:serviceLog(service.id)};
      // The caller may select an existing configuration, never supply a command or a cwd.
      const config=grant.services?.find(s=>s.name===input.name);
      if (input.action!=="start" || !config || input.expected!==JSON.stringify(config) ||
          !work.cwd || !validCheckoutDirectory(work) || work.status!=="done") throw refused();
      const started=await startService({botId:guest.id,projectRoot:work.projectRoot,projectLabel:grant.label,
        config,cwd:work.cwd,workId,changed:tell});
      return {...started,news:stamped(workOf(guest.id,workId))};
    }
    if (op === "review") {
      const work = guest && readWorks(guest.id).find(w => w.id === workId);
      if (!work && input.inspect === true) return {missing:workId};
      if (!work || work.machine || work.adopted) throw notFound("No worktree to review");
      return readWorkReview(work);
    }
    if (!guest && op !== "start" && op !== "start-relay" && op !== "start-checked") throw notFound("没有这个 Bot 派来的活");
    const { id } = saveGuest(botId, machine, settings);
    // A later task for this project must never change another task's capabilities.
    const executing = ["correct", "message", "rework", "reply"].includes(op) ||
      (op === "control" && input.action !== "pause") || (op === "permit" && input.allow === true);
    if (executing) {
      if (!input.grant) throw refused();
      const work = workOf(id, workId);
      const [grant] = grantsOf([input.grant]);
      if (grant.machine || grant.projectRoot !== work.projectRoot || grant.access !== work.access) throw refused();
      patchWork(id, workId, { guestGrant: grant });
    }
    switch (op) {
      case "start-checked":
      case "start-relay":
      case "start": return stamped(workOf(id, (await start(id, input, op === "start-relay" || (op === "start-checked" && input.viaBot === true))).id));
      case "settings": void manager.pump(); return {};
      case "control":
        if(input.action!=="pause" && input.action!=="resume" && input.action!=="switch") throw badRequest("Invalid task control");
        await manager.control(id,workId,input.action,String(input.stamp),input.engine as BotEngine);
        break;
      case "rework":
        if (typeof input.seen !== "number" || typeof input.version !== "string" || typeof input.text !== "string") throw badRequest("Invalid review feedback");
        await manager.rework(id, workId, input.text, input.seen, input.version);
        break;
      case "correct": {
        if (typeof input.stamp !== "string") throw badRequest("Missing task version");
        const corrected = await manager.message(id, workId, String(input.text ?? ""), { id: "", engine: "pi" }, false, false, input.stamp);
        return { ...stamped(workOf(id, workId)), correction: corrected.inbox?.length ? "queued" : "steered" };
      }
      case "message": await manager.message(id, workId, String(input.text ?? ""), { id: "", engine: "pi" }, input.interrupt === true, input.renew === true); break;
      case "stop": await manager.stop(id, workId); break;
      case "reply": await manager.reply(id, workId, String(input.askId ?? ""), String(input.answer ?? "")); break;
      case "permit": await manager.answer(id, workId, String(input.askId ?? ""), input.allow === true); break;
      case "merge": case "discard": {
        const { delivery } = workOf(id, workId);
        // Asked again because the answer got lost.
        if (delivery?.state !== (op === "merge" ? "merged" : "discarded")) {
          if (typeof input.version !== "string" || !validDigest(input.version)) throw conflict("Update the sender and verify the current changes");
          await manager[op](id, workId, typeof input.seen === "number" ? input.seen : undefined, input.version);
          await stopServices(s=>s.botId!==id || s.workId!==workId);
        }
        break;
      }
      default: throw conflict(`这台机器的 TianForge 还不支持「${op}」：更新它`);
    }
    return stamped(workOf(id, workId));
  }

  return { handle, tell, close() { closed = true; clearTimeout(timer); } };
}
