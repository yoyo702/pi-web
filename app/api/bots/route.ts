import { NextResponse } from "next/server";
import { existsSync } from "node:fs";
import { allowFileRoot } from "@/lib/allowed-roots";
import { stopService, stopServices } from "@/lib/bot-commands";
import { answerBotQuestion, botQuestions, withdrawBotQuestions } from "@/lib/bot-agents";
import { findMachine } from "@/lib/bot-peers";
import { botServices, botWork, botsChanged, handToBot, heldReports, retryBotReports, startBotService } from "@/lib/bots";
import { botView, createBot, deleteBot, deleteMemory, ensureWorkspace, listBots, readHandoffs, moveBot, requireBot, saveHandoff, saveMemory, updateBot, type BotInput } from "@/lib/bot-store";
import { BOT_ENGINES, BOT_WORK_ENDED, botWorkDeliverable, sameGrant, type BotGrant, type BotHandoffSource, type BotMachine, type BotWork } from "@/lib/bot-types";
import { badRequest, errorResponse, HttpError } from "@/lib/http-error";

export const dynamic = "force-dynamic";
const NO_STORE = { headers: { "Cache-Control": "no-store" } };

const RECENT = 40;
/** Open work and changes to decide on always, else the newest; long texts are cut, the session has them in full. */
const shown = (works: BotWork[]) => works.filter((work, index) => index < RECENT || !BOT_WORK_ENDED.has(work.status) || botWorkDeliverable(work))
  .map((work) => ({ ...work, prompt: work.prompt.slice(0, 500), inbox: undefined, ...(work.result ? { result: work.result.slice(0, 1500) } : {}) }));
/** Under the id the Hub knows the machine by now, and whether it can be reached. */
function placed<T extends { machine?: BotMachine }>(item: T): T {
  if (!item.machine) return item;
  const { id, name, state } = findMachine(item.machine) ?? { ...item.machine, state: "offline" };
  return { ...item, machine: { id, name, ...(state === "online" ? {} : { offline: true }) } };
}
const listed = () => ({ bots: listBots().map((bot) => { const view = botView(bot); return { ...view, grants: view.grants.map(placed), works: shown(view.works).map(placed), services: botServices(bot.id), questions: botQuestions(bot.id), handoffs: readHandoffs(bot.id).reverse(), heldReports: heldReports(bot.id) }; }) });

/** Every Bot with its role, memory, work and why reports are kept back. Starts no session. */
export async function GET() {
  try { return NextResponse.json(listed(), NO_STORE); }
  catch (error) { return errorResponse(error); }
}

type Body = { action?: string; id?: string; workId?: string; endedAt?: number; memoryId?: string; serviceId?: string; askId?: string; allow?: boolean; projectRoot?: string; name?: string; revision?: number; bot?: BotInput; questionId?: string; option?: string; text?: string; title?: string; targetId?: string; position?: string; from?: BotHandoffSource; handoffId?: string };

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
 *   · {action: stop-work, id, workId} · {action: merge-work|discard-work, id, workId, endedAt?} (the run the user looked at) · {action: move, id, targetId, position} · {action: save-memory, id, memoryId?, title, text} · {action: delete-memory, id, memoryId}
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
    if (body.action === "create") {
      assertFolders(body.bot);
      const bot = createBot(body.bot ?? {});
      allowFileRoot(ensureWorkspace(bot.id));
      botsChanged();
      return NextResponse.json({ ...listed(), id: bot.id }, NO_STORE);
    }
    const { id } = requireBot(String(body.id ?? ""));
    const workId = String(body.workId ?? ""), seen = typeof body.endedAt === "number" ? body.endedAt : undefined;
    switch (body.action) {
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
      case "answer-question": answerBotQuestion(id, String(body.questionId ?? ""), String(body.option ?? "")); break;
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
      case "stop-work": await botWork().stop(id, workId); break;
      case "answer-work": await botWork().answer(id, workId, String(body.askId ?? ""), body.allow === true); break;
      case "merge-work": await botWork().merge(id, workId, seen); break;
      case "discard-work": await botWork().discard(id, workId, seen); break;
      case "start-service": await startBotService(id, String(body.projectRoot ?? ""), String(body.name ?? ""), body.workId); break;
      case "stop-service": if (botServices(id).some((service) => service.id === body.serviceId)) await stopService(body.serviceId!); break;
      case "save-memory": saveMemory(id, { title: String(body.title ?? ""), body: body.text, ...(body.memoryId ? { id: body.memoryId } : {}) }); break;
      case "delete-memory": deleteMemory(id, String(body.memoryId ?? "")); break;
      default: throw badRequest("Unknown Bot action");
    }
    botsChanged();
    return NextResponse.json(listed(), NO_STORE);
  } catch (error) { return errorResponse(error); }
}
