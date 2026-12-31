import { remoteRecipients } from "@/lib/bot-delegation";
import { addMcp, availableMcp, disconnectMcp, mcpServers, probeMcp } from "@/lib/bot-mcp";
import { exportBundle, importBundle } from "@/lib/bot-bundle";
import { memoryLayers, reviewQueue, revisions, undoRevision, reviewMemory, setNote } from "@/lib/bot-memory";
import { decide, enableHubInbox, inbox, rotateHook } from "@/lib/bot-webhook";
import { botWorkspace, requireBot } from "@/lib/bot-store";
import { botsChanged, startBots } from "@/lib/bots";
import { allowFileRoot } from "@/lib/allowed-roots";
import { badRequest, errorResponse, HttpError } from "@/lib/http-error";

export async function POST(req: Request) {
  try {
    const origin = req.headers.get("origin");
    if ((origin && new URL(origin).host !== (req.headers.get("host") ?? new URL(req.url).host)) ||
      req.headers.get("sec-fetch-site") === "cross-site" || !req.headers.get("content-type")?.startsWith("application/json")) throw new HttpError(403, "Expected same-origin JSON");
    const body = await req.json();
    startBots();
    const { id } = requireBot(String(body.id));
    const answer = (value: unknown) => Response.json(value, { headers: { "Cache-Control": "no-store" } });
    switch (body.action) {
      case "recipients": {
        return answer((await remoteRecipients(body.machine)).recipients);
      }
      case "mcp-probe": return answer(await probeMcp(id, body.name, body.definition, req.signal));
      case "mcp-add": await addMcp(id,body.name,body.definition,body.version,req.signal); break;
      case "mcp-disconnect": disconnectMcp(id,body.name,body.version); break;
      case "info": return answer({ servers: mcpServers(id), mcp: availableMcp(id), inbox: inbox(id), hub: inbox(id, true), notes: memoryLayers(id, body.project), proposals: reviewQueue(id), revisions: revisions(id).map(({key,title,session,at,skill,project,workId})=>({key,title,session,at,skill,project,workId})) });
      case "undo-revision": undoRevision(id,body.key); break;
      case "review-memory": await reviewMemory(id, body.key, body.accept === true); break;
      case "note": setNote(id, body.project, String(body.title ?? ""), String(body.text ?? ""), {}, body.expected); break;
      case "hub-inbox": enableHubInbox(id, body.enable === true); break;
      case "rotate": return answer({ key: rotateHook(id, body.enable === true) });
      case "accept": case "decline": case "release": await decide(id, body.generation, body.messageId, body.action, body.hub === true); break;
      case "export": return answer(await exportBundle(id, body.parts));
      case "preview": return answer(importBundle(body.bundle));
      case "import": {
        if (!body.confirm) throw badRequest("Preview the import first");
        const saved = importBundle(body.bundle, true);
        if ("id" in saved) allowFileRoot(botWorkspace(saved.id));
        botsChanged();
        return answer(saved);
      }
      default: throw badRequest("Unknown action");
    }
    botsChanged();
    return answer({ ok: true });
  } catch (error) { return errorResponse(error); }
}
