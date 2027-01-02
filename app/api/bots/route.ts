import { NextResponse } from "next/server";
import { changeMcpTrust } from "@/lib/bot-mcp";
import { memoryChanges, undoRevision } from "@/lib/bot-memory";
import { unreadFailure } from "@/lib/bot-activity";
import { readWorkDiff, readWorkReview } from "@/lib/bot-work";
import { retrySchedule } from "@/lib/bots";
import { shareSkill, changeLink, setRemoteSkill } from "@/lib/bot-skill-library";
import { addBotSkill } from "@/lib/bot-skills";
import { topics, splitTopic, startTopic } from "@/lib/bot-topics";
import { cancelDelegation, delegate } from "@/lib/bot-delegation";
import { readProjectSession } from "@/lib/bot-sessions";
import { existsSync } from "node:fs";
import { allowFileRoot } from "@/lib/allowed-roots";
import { stopService, stopServices } from "@/lib/bot-commands";
import { answerBotQuestion, botInboxQuestions, botQuestions, withdrawBotQuestions } from "@/lib/bot-agents";
import { findMachine } from "@/lib/bot-peers";
import { botServices, botWork, botsChanged, handToBot, heldReports, retryBotReports, startBotService, startBots } from "@/lib/bots";
import { botView, dismissInterruptedRequest, listMemories, patchWork, readWorks, createBot, deleteBot, deleteMemory, ensureWorkspace, listBots, readHandoffs, moveBot, requireBot, saveHandoff, saveMemory, updateBot, type BotInput } from "@/lib/bot-store";
import { BOT_ENGINES, BOT_WORK_ENDED, workDependencies, botWorkDeliverable, canArchiveWork, sameGrant, type BotGrant, type BotHandoffSource, type BotMachine, type BotWork } from "@/lib/bot-types";
import { badRequest, errorResponse, HttpError } from "@/lib/http-error";

export const dynamic = "force-dynamic";
const NO_STORE = { headers: { "Cache-Control": "no-store" } };

const RECENT = 40;
/** Open work and changes to decide on always, else the newest; long texts are cut, the session has them in full. */
function shown(works: BotWork[]) {
  const required = new Set(works.filter(work => work.status === "queued").flatMap(workDependencies));
  return works.filter((work, index) => index < RECENT || work.goal || required.has(work.id) || unreadFailure(work) || !BOT_WORK_ENDED.has(work.status) || botWorkDeliverable(work))
    .map(work => ({ ...work, reviewedFiles: undefined, reviewedTree: undefined, prompt: work.prompt.slice(0, 500), inbox: undefined, result: work.result?.slice(0, 1500) }));
}
/** Under the id the Hub knows the machine by now, and whether it can be reached. */
function placed<T extends { machine?: BotMachine }>(item: T): T {
  if (!item.machine) return item;
  const { id, name, state } = findMachine(item.machine) ?? { ...item.machine, state: "offline" };
  return { ...item, machine: { id, name, ...(state === "online" ? {} : { offline: true }) } };
}
const listed = () => ({ bots: listBots().map((bot) => { const view = botView(bot); return { ...view, memoryChanges:memoryChanges(bot.id), topics: topics(bot.id), grants: view.grants.map(placed), works: shown(view.works).map(placed), services: [...botServices(bot.id), ...view.works.flatMap(w=>w.machine && !w.delivery ? w.remoteServices ?? [] : [])], questions: botInboxQuestions(bot.id), handoffs: readHandoffs(bot.id).reverse(), heldReports: heldReports(bot.id) }; }) });

/** Every Bot with its role, memory, work and why reports are kept back. Starts no session. */
export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const id = params.get("id");
    if (id) {
      const bot = requireBot(id), works = readWorks(bot.id).reverse();
      if (params.has("history")) return NextResponse.json({ works: works.map(placed).map((w) => ({ ...w, reviewedFiles: undefined, reviewedTree: undefined, inbox: undefined, prompt: w.prompt.slice(0, 500), result: w.result?.slice(0, 1500) })) }, NO_STORE);
      const work = works.find((w) => w.id === params.get("work"));
      if (work && params.has("review")) return NextResponse.json(await readWorkReview(work), NO_STORE);
      if (work && params.has("diff")) {
        const report = { result: work.result, prompt: work.prompt };
        try {
          return NextResponse.json({ ...await readWorkDiff(work, undefined, params.has("since")), ...report }, NO_STORE);
        } catch (error) {
          if (work.machine && error instanceof HttpError && error.details?.code === "remote_review_unavailable") {
            return NextResponse.json({ ...report, readOnly: true }, NO_STORE);
          }
          throw error;
        }
      }
      if (!work || work.machine || !work.cwd) throw badRequest("No local work");
      if (!work.sessionId) throw badRequest("No session");
      return NextResponse.json({ messages: await readProjectSession(work.engine, work.sessionId, work.cwd, 40) }, NO_STORE);
    }
    return NextResponse.json(listed(), NO_STORE);
  }
  catch (error) { return errorResponse(error); }
}

type Body = { updatedAt?:number; summary?:string; goal?:string; engine?: import("@/lib/bot-types").BotEngine; stamp?: string; confirm?:boolean; skillId?:string; recipient?: {id:string; machine?:string; revision:number}; version?: string; package?: string; hide?: boolean; stop?: boolean; action?: string; id?: string; workId?: string; endedAt?: number; memoryId?: string; serviceId?: string; askId?: string; allow?: boolean; projectRoot?: string; name?: string; revision?: number; bot?: BotInput; questionId?: string; option?: string; text?: string; title?: string; targetId?: string; position?: string; from?: BotHandoffSource; handoffId?: string };

function assertFolders(input: BotInput | undefined, known: BotGrant[] = []): void {
  if (!Array.isArray(input?.grants)) return;
  for (const grant of input.grants as BotGrant[]) {
    const { projectRoot } = grant;
    if (grant.machine || known.some((item) => sameGrant(item, grant))) continue;
    if (typeof projectRoot !== "string" || !existsSync(projectRoot)) throw badRequest(`Folder does not exist: ${projectRoot}`);
  }
}

/**
 * PATCH {action: create, bot} · {action: update, id, revision, bot} · {action: pause|resume|delete, id}
 *   · {action: stop-work, id, workId} · {action: merge-work|discard-work, id, workId, version, endedAt?} (the run the user looked at) · {action: move, id, targetId, position} · {action: save-memory, id, memoryId?, title, text} · {action: delete-memory, id, memoryId}
 *   · {action: answer-question, id, questionId, option} · {action: handoff, id, text, from} · {action: dismiss-handoff, id, handoffId}
 *   · {action: answer-work, id, workId, askId, allow} · {action: start-service, id, projectRoot, name, workId?} · {action: stop-service, id, serviceId}
 * → the new list, with `id` of a created Bot. Only the user's pages call it; a Bot has no path to it.
 */
export async function PATCH(request: Request) {
  try {
    const origin = request.headers.get("origin");
    const host = request.headers.get("host") || new URL(request.url).host;
    if ((origin && new URL(origin).host !== host) || request.headers.get("sec-fetch-site") === "cross-site") throw new HttpError(403, "Cross-origin Bot changes are not allowed");
    if (!request.headers.get("content-type")?.startsWith("application/json")) throw new HttpError(415, "Expected application/json");
    const body = await request.json().catch(() => { throw badRequest("Invalid JSON request"); }) as Body;
    startBots();
    if (body.action === "create") {
      assertFolders(body.bot);
      const bot = createBot(body.bot ?? {});
      allowFileRoot(ensureWorkspace(bot.id));
      botsChanged();
      return NextResponse.json({ ...listed(), id: bot.id }, NO_STORE);
    }
    const { id } = requireBot(String(body.id ?? ""));
    if ((body.action === "save-memory" || body.action === "delete-memory") && body.memoryId &&
        body.updatedAt !== undefined && listMemories(id).find(n=>n.id===body.memoryId)?.updatedAt !== body.updatedAt)
      throw new HttpError(409,"Memory changed");
    const workId = String(body.workId ?? ""), seen = typeof body.endedAt === "number" ? body.endedAt : undefined;
    if ((body.action==="merge-work" || body.action==="discard-work") && (typeof body.version!=="string" || !body.version))
      throw new HttpError(409,"Review the current changes before deciding");
    switch (body.action) {
      case "retry-schedule": await retrySchedule(id, String(body.targetId)); break;
      case "share-skill": await shareSkill(id, String(body.targetId), String(body.skillId), String(body.version)); break;
      case "remote-skill": await setRemoteSkill(id, String(body.targetId ?? ""), String(body.skillId), String(body.version), body.allow === true); break;
      case "unlink-skill":
      case "rollback-skill":
      case "uninstall-skill": changeLink(id, String(body.skillId), String(body.version), body.action==="rollback-skill" ? "rollback" : body.action==="unlink-skill" ? "unlink" : "uninstall"); break;
      case "add-skill": await addBotSkill(id, body); break;
      case "split-topic":
      case "start-topic": {
        const topic = body.action === "split-topic"
          ? await splitTopic(id, String(body.targetId ?? ""), String(body.title ?? ""), String(body.text ?? ""))
          : await startTopic(id, String(body.targetId ?? ""), body.text);
        botsChanged();
        return NextResponse.json({ ...listed(), id: topic.id }, NO_STORE);
      }
      case "delegate": {
        const job = await delegate(id, String(body.targetId ?? ""), body.handoffId, String(body.name ?? "").trim(), String(body.text ?? "").trim(),body.recipient,body.goal);
        return NextResponse.json({ ...listed(), id: job.id }, NO_STORE);
      }
      case "cancel-handoff": {
        const job = readHandoffs(id).find((h) => h.id === body.handoffId && h.delegatedBy && h.status === "running");
        if (!job) throw badRequest("Delegation is not running");
        await cancelDelegation(job);
        break;
      }
      case "handoff": {
        const { engine, sessionId, cwd, title } = body.from ?? {} as Partial<BotHandoffSource>;
        if (!engine || !BOT_ENGINES.includes(engine) || typeof cwd !== "string") throw badRequest("from is required");
        const { id: handoffId } = await handToBot(id, String(body.text ?? ""), { engine, cwd, sessionId: String(sessionId ?? ""), title: String(title ?? "") });
        return NextResponse.json({ ...listed(), id: handoffId }, NO_STORE);
      }
      case "dismiss-handoff": {
        const handoff = readHandoffs(id).find((item) => item.id === body.handoffId);
        if (handoff) saveHandoff({ ...handoff, dismissed: true });
        break;
      }
      case "dismiss-interrupted-request": dismissInterruptedRequest(id, String(body.questionId ?? "")); break;
      case "answer-question": {
        const questionId = String(body.questionId ?? ""), option = String(body.option ?? "");
        if (questionId.startsWith("d-")) {
          const work = readWorks(id).find(w => w.pendingDelivery?.id === questionId);
          if (!work) throw new HttpError(409, "Refresh this review");
          if (option !== "reject" && botServices(id).some(s => s.workId === work.id && (s.state === "ready" || s.state === "starting")))
            throw new HttpError(409, "Stop the preview first");
          await botWork().answerDelivery(id, work.id, questionId, option, body.version);
        } else answerBotQuestion(id, questionId, option, body.version);
        break;
      }
      // Single fields save by themselves and leave out the revision; only the role is a longer edit.
      case "update":
        assertFolders(body.bot, requireBot(id).grants);
        updateBot(id, body.revision ?? null, body.bot ?? {});
        retryBotReports(id);
        break;
      case "move":
        if (body.position !== "before" && body.position !== "after") throw badRequest("position is required");
        moveBot(id, String(body.targetId ?? ""), body.position);
        break;
      // Also tells the machines where work of it waits.
      case "pause": updateBot(id, null, { paused: true }); void botWork().pump(); break;
      case "resume": updateBot(id, null, { paused: false }); retryBotReports(id); break;
      case "delete": deleteBot(id); withdrawBotQuestions(id); await stopServices((service) => service.botId !== id); break;
      case "visibility":
        if (typeof body.hide !== "boolean") throw badRequest("Choose a visibility");
        botWork().visibility(id, workId, body.hide);
        break;
      case "takeover": await botWork().takeover(id, workId, body.stop === true); break;
      case "reply-work": await botWork().reply(id, workId, String(body.askId ?? ""), String(body.text ?? "")); break;
      case "read-failure": {
        const work = readWorks(id).find(w => w.id === workId);
        if (!work || !unreadFailure(work) || seen !== work.endedAt) throw new HttpError(409, "Refresh this task");
        patchWork(id, workId, { seenFailureAt: seen });
        break;
      }
      case "archive-work":
      case "restore-work": {
        const work = readWorks(id).find((item) => item.id === workId);
        if (!work || !canArchiveWork(work) || seen !== work.endedAt) throw new HttpError(409, "Refresh this task and check for pending changes");
        patchWork(id, workId, { archivedRun: body.action === "archive-work" ? seen : undefined });
        break;
      }
      case "request-changes": {
        if (seen == null || typeof body.version !== "string" || typeof body.text !== "string") throw badRequest("Missing review feedback");
        const pending = botInboxQuestions(id).filter(q => q.delivery?.workId === workId);
        if (pending.some(q => q.id !== body.questionId || q.delivery?.version !== body.version) || (body.questionId && !pending.length))
          throw new HttpError(409, "Refresh this review");
        if (botServices(id).some(s => s.workId === workId && (s.state === "ready" || s.state === "starting")))
          throw new HttpError(409, "Stop the preview first");
        await botWork().rework(id, workId, body.text, seen, body.version);
        for (const q of botQuestions(id)) if (q.delivery?.workId === workId && q.delivery.version === body.version)
          answerBotQuestion(id, q.id, "reject");
        break;
      }
      case "continue-work":
      case "redo-work": {
        const work = readWorks(id).find((w) => w.id === workId);
        if (!work || !BOT_WORK_ENDED.has(work.status) || work.endedAt !== seen || work.once || work.takeover) throw badRequest("Refresh this task and check its permissions");
        if (body.action === "continue-work") {
          if (!work.sessionId) throw badRequest("No original session");
          await botWork().message(id, workId, String(body.text ?? ""), { id: work.chatId, engine: work.chatEngine ?? "pi" });
        } else {
          if (readWorks(id).some((w) => w.retryOf === workId && !BOT_WORK_ENDED.has(w.status))) throw badRequest("A retry is still running");
          botWork().start({ botId: id, retryOf: work.id, expectedMinutes: work.expectedMinutes, goal: work.goal, chatId: work.chatId, chatEngine: work.chatEngine, title: work.title, prompt: work.prompt,
            project: work.workspace ? null : work, of: work.of, access: work.access, engine: work.engine, effort: work.effort, worker: work.worker,
            model: work.mappedFrom ? { ...work.model, ...work.mappedFrom } : work.model,
            modelSource: work.mappedFrom ? "worker" : work.modelSource, relayWorkerId: work.relayWorkerId });
          if (canArchiveWork(work)) patchWork(id, workId, { archivedRun: seen });
        }
        break;
      }
      case "pause-work": case "resume-work": case "switch-work": {
        if (!body.stamp || (body.action==="switch-work" && body.confirm!==true)) throw badRequest("Confirm the current task");
        await botWork().control(id,workId,body.action==="pause-work"?"pause":body.action==="resume-work"?"resume":"switch",body.stamp,body.engine);
        break;
      }
      case "hold-merge": case "resume-merge":
        botWork().holdMerge(id, workId, String(body.stamp), body.action === "hold-merge");
        break;
      case "stop-work": await botWork().stop(id, workId); break;
      case "answer-work": await botWork().answer(id, workId, String(body.askId ?? ""), body.allow === true); break;
      case "merge-work": await botWork().merge(id, workId, seen, body.version); break;
      case "forget-missing-work": await botWork().forgetMissing(id, workId, seen); break;
      case "discard-work": await botWork().discard(id, workId, seen, body.version); break;
      case "start-service":
        if (workId && readWorks(id).some(w=>w.id===workId && w.machine)) await botWork().remoteService(id,workId,"start",body.name);
        else await startBotService(id, String(body.projectRoot ?? ""), String(body.name ?? ""), body.workId);
        break;
      case "stop-service":
        if (workId && readWorks(id).some(w=>w.id===workId && w.machine)) await botWork().remoteService(id,workId,"stop",undefined,body.serviceId);
        else if (botServices(id).some(service=>service.id===body.serviceId && (!workId || workId===service.workId))) await stopService(body.serviceId!);
        break;
      case "mcp-trust": changeMcpTrust(id,String(body.targetId),String(body.version),body.revision ?? -1,body.allow===true); break;
      case "undo-memory": undoRevision(id, String(body.targetId)); break;
      case "save-memory": saveMemory(id, { summary:body.summary, title: String(body.title ?? ""), body: body.text, ...(body.memoryId ? { id: body.memoryId } : {}) }); break;
      case "delete-memory": deleteMemory(id, String(body.memoryId ?? "")); break;
      default: throw badRequest("Unknown Bot action");
    }
    botsChanged();
    return NextResponse.json(listed(), NO_STORE);
  } catch (error) { return errorResponse(error); }
}
