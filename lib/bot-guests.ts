// Work that Bots of other machines hand to this one (bot-peers.ts, server/hub/bot-relay.cjs). Each such Bot gets
// a stand-in, a hidden Bot of its own (`saveGuest`), so that its work runs through the same manager as any
// other: order, worktrees, checks, limits, restarts. What happens to it is told to the machine of the Bot after
// every change, all of it each time, until that machine has confirmed it.
import { badRequest, conflict, notFound } from "./http-error";
import { callMachine, machineState } from "./bot-peers";
import { findProjectSession, listProjectSessions, readProjectSession } from "./bot-sessions";
import { allBots, machineOf, patchWork, readWorks, requireGuest, saveGuest, type BotInput } from "./bot-store";
import { BOT_ENGINES, BOT_LIMITS, BOT_WORK_ENDED, BOT_WORK_NEWS, type BotEngine, type BotGrant, type BotMachine, type BotWork, type BotWorkNews } from "./bot-types";
import type { BotWorkManager } from "./bot-work";
import { getProjectCatalog } from "./project-catalog";

const COLLECT = 250;
/** Ended work that is told again after a restart, as what was confirmed is only in memory. */
const RECENT = 7 * 24 * 3_600_000;

type Input = Record<string, unknown>;
export type BotGuests = ReturnType<typeof createBotGuests>;

export function createBotGuests({ manager, call = callMachine, state = machineState }: { manager: BotWorkManager; call?: typeof callMachine; state?: typeof machineState }) {
  /** What the other machine has confirmed, by work. */
  const confirmed = new Map<string, string>();
  let timer: ReturnType<typeof setTimeout> | undefined, telling = false, again = false, closed = false, last = 0;

  const newsOf = (work: BotWork) => Object.fromEntries(BOT_WORK_NEWS.map((field) => [field, work[field]])) as Omit<BotWorkNews, "id" | "at">;
  /** Rises also when the clock does not, so that the order is never in doubt. */
  const stamped = (work: BotWork): BotWorkNews => ({ id: work.id, at: last = Math.max(last + 1, Date.now()), ...newsOf(work) });
  const workOf = (botId: string, id: string): BotWork => {
    const work = readWorks(botId).find((item) => item.id === id);
    if (!work) throw notFound(`这台机器上没有编号为 ${id} 的活`);
    return work;
  };

  async function tellAll(): Promise<void> {
    for (const { id, guest } of allBots()) {
      if (!guest || state(guest.machine) !== "online") continue;
      for (const work of readWorks(id)) {
        if (BOT_WORK_ENDED.has(work.status) && !work.reportPending && Date.now() - (work.endedAt ?? 0) > RECENT) continue;
        const news = JSON.stringify(newsOf(work));
        if (confirmed.get(work.id) === news) continue;
        try {
          const { stop } = await call<{ stop?: boolean }>(guest.machine, "news", { botId: guest.botId, news: stamped(work) });
          confirmed.set(work.id, news);
          const now = readWorks(id).find((item) => item.id === work.id);
          if (now?.reportPending && JSON.stringify(newsOf(now)) === news) patchWork(id, work.id, { reportPending: undefined });
          if (stop && !BOT_WORK_ENDED.has(work.status)) await manager.stop(id, work.id);
        } catch (error) {
          console.warn(`[bots] could not tell ${guest.machine.name} about ${work.id} yet: ${error instanceof Error ? error.message : String(error)}`);
          break;
        }
      }
    }
  }
  async function run(): Promise<void> {
    timer = undefined;
    if (telling) { again = true; return; }
    telling = true;
    try { await tellAll(); } catch (error) { console.error("[bots] work of other machines:", error); }
    telling = false;
    if (again) { again = false; tell(); }
  }
  /** Something may have changed. */
  function tell(): void {
    if (closed || timer) return;
    timer = setTimeout(() => { void run(); }, COLLECT);
    timer.unref?.();
  }

  /** Only what is one of this machine's own projects. */
  const projects = (roots: unknown): BotGrant[] => getProjectCatalog().projects.filter((item) => Array.isArray(roots) && roots.includes(item.projectRoot))
    .map(({ projectRoot, label }) => ({ projectRoot, label, access: "read", worktree: true }));

  function start(botId: string, input: Input): BotWork {
    const { id, title, prompt, engine, access, projectRoot, worker, model, effort, adopted, cwd, sessionId, inbox, createdAt } = (input.work ?? {}) as Partial<BotWork>;
    if (typeof id !== "string" || !/^w-[0-9a-f]{8}$/.test(id) || !title || !prompt || prompt.length > BOT_LIMITS.prompt || !BOT_ENGINES.includes(engine!) || (access !== "read" && access !== "write")) throw badRequest("看不懂派来的活：两边的 TianForge 版本可能不一样");
    const [project] = projects([projectRoot]);
    if (!project) throw notFound(`这台机器的项目里没有 ${String(projectRoot)}`);
    if (adopted && (!sessionId || !cwd)) throw badRequest("要接着用的会话不完整");
    return manager.accept({ id, botId, chatId: "", title: title.slice(0, BOT_LIMITS.workTitle), prompt, engine: engine!, access, projectRoot: project.projectRoot, projectLabel: project.label,
      ...(worker ? { worker } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(adopted ? { adopted } : {}), ...(inbox?.length ? { inbox } : {}),
      status: "queued", cwd: adopted ? cwd! : null, sessionId: adopted ? sessionId! : null, createdAt: createdAt ?? Date.now(), startedAt: null, endedAt: null });
  }

  /** A call from `from`, whose id and name the Hub vouches for. */
  async function handle(from: unknown, op: string, input: Input): Promise<unknown> {
    const machine: BotMachine = machineOf(from);
    if (op === "news") {
      const news = input.news as BotWorkNews | undefined;
      if (typeof input.botId !== "string" || typeof news?.id !== "string") throw badRequest("news is required");
      return manager.follow(input.botId, news.id, news);
    }
    if (op === "sessions") return { sessions: await listProjectSessions(projects(input.roots), { engine: input.engine as BotEngine | undefined, query: typeof input.query === "string" ? input.query : undefined }) };
    if (op === "session") {
      const { grant, ...session } = await findProjectSession(projects(input.roots), input.engine as BotEngine, String(input.id));
      return { session: { ...session, projectRoot: grant.projectRoot }, messages: input.messages === 0 ? [] : await readProjectSession(session.engine, session.id, session.cwd, typeof input.messages === "number" ? input.messages : undefined) };
    }
    const { id: botId, ...settings } = (input.bot ?? {}) as { id?: string } & Pick<BotInput, "name" | "approvals" | "limits" | "notify">;
    const workId = String(input.workId ?? "");
    if (typeof botId !== "string") throw badRequest("bot is required");
    if (op !== "start") requireGuest(botId);
    const { id } = saveGuest(botId, machine, settings, input.grant as BotGrant);
    switch (op) {
      case "start": return stamped(workOf(id, start(id, input).id));
      case "message": await manager.message(id, workId, String(input.text ?? ""), { id: "", engine: "pi" }, input.interrupt === true); break;
      case "stop": await manager.stop(id, workId); break;
      case "permit": await manager.answer(id, workId, String(input.askId ?? ""), input.allow === true); break;
      case "merge": case "discard": {
        const { delivery } = workOf(id, workId);
        // Asked again because the answer got lost.
        if (delivery?.state !== (op === "merge" ? "merged" : "discarded")) await manager[op](id, workId, typeof input.seen === "number" ? input.seen : undefined);
        break;
      }
      default: throw conflict(`这台机器的 TianForge 还不支持「${op}」：更新它`);
    }
    return stamped(workOf(id, workId));
  }

  return { handle, tell, close() { closed = true; clearTimeout(timer); } };
}
