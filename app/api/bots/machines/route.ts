import { NextResponse } from "next/server";
import { readModelMappings, saveModelMappings } from "@/lib/bot-model-mappings";
import { errorResponse, badRequest, HttpError } from "@/lib/http-error";
import { requireBot } from "@/lib/bot-store";
import { botMachines, callMachine } from "@/lib/bot-peers";

export const dynamic = "force-dynamic";

/** The other machines of the Hub and their projects, which a Bot of this one can be given. Empty without a Hub. */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const headers = { "Cache-Control": "no-store" };
  try {
    if (params.has("mappings")) {
      const machine = params.get("mappings")!;
      requireGrant(params.get("bot"), machine);
      return NextResponse.json(readModelMappings(machine), { headers });
    }
    if (!params.has("models")) return NextResponse.json({ machines: botMachines() }, { headers });
    const id = params.get("bot") ?? "", machineId = params.get("models");
    const grants = () => requireBot(id).grants.filter(g => g.machine?.id === machineId);
    const allowed = grants(), machine = allowed[0]?.machine;
    if (!machine) throw badRequest("No project on this machine");
    const { models } = await callMachine<{ models: {provider:string;modelId:string}[] }>(machine, "pi-models",
      { roots: allowed.map(g => g.projectRoot) }, 12_000);
    if (!grants().some(g => allowed.some(a => a.projectRoot === g.projectRoot))) throw badRequest("Project access changed");
    return NextResponse.json({ models: models.slice(0,500).flatMap(({provider,modelId}) =>
      typeof provider === "string" && provider.length <= 200 && typeof modelId === "string" && modelId.length <= 200
        ? [{provider, modelId}] : []) }, { headers });
  } catch (error) { return errorResponse(error); }
}

function requireGrant(botId: unknown, machine: unknown): asserts machine is string {
  if (typeof botId !== "string" || typeof machine !== "string") throw badRequest("Invalid machine");
  const bot = requireBot(botId);
  if (bot.guest || !bot.grants.some(g => g.machine?.id === machine)) throw badRequest("No project on this machine");
}

/** User settings only. No model tools or peer calls may edit these rules. */
export async function PATCH(request: Request) {
  try {
    const origin = request.headers.get("origin");
    const host = request.headers.get("host") || new URL(request.url).host;
    if ((origin && new URL(origin).host !== host) || request.headers.get("sec-fetch-site") === "cross-site")
      throw new HttpError(403, "Cross-origin Bot changes are not allowed");
    if (!request.headers.get("content-type")?.startsWith("application/json")) throw new HttpError(415, "Expected application/json");
    const body = await request.json().catch(() => null);
    requireGrant(body?.bot, body?.machine);
    return NextResponse.json(saveModelMappings(body.machine, body.revision, body.rules), { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}
