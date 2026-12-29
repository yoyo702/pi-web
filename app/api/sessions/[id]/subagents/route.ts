import { NextResponse } from "next/server";
import { resolveSessionPath, readSessionHeader } from "@/lib/session-reader";
import { getAllowedFileRoots, isFilePathAllowed } from "@/lib/file-access";
import { getRpcSession } from "@/lib/rpc-manager";
import { interruptedPiSubagents } from "@/lib/pi-subagent-store";
import { piSubagentSummary } from "@/lib/pi-subagent-types";
import { HttpError, errorResponse } from "@/lib/http-error";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { isSameOrigin } = require("@/server/auth.cjs") as { isSameOrigin(req: Request): boolean };
type Params = { params: Promise<{ id: string }> };
const json = (value: object) => NextResponse.json(value, { headers: { "Cache-Control": "no-store" } });

async function owner(id: string) {
  const file = await resolveSessionPath(id);
  if (!file) throw new HttpError(404, "Session not found");
  const cwd = readSessionHeader(file)?.cwd;
  if (!cwd || !isFilePathAllowed(cwd, await getAllowedFileRoots())) throw new HttpError(403, "Workspace access denied");
  return getRpcSession(id)?.subagents;
}
export async function GET(req: Request, { params }: Params) {
  try {
    const { id } = await params, runtime = await owner(id);
    const jobId = new URL(req.url).searchParams.get("jobId");
    if (jobId) {
      const job = (runtime && await getRpcSession(id)?.jobResult?.(jobId)) ?? runtime?.get(jobId) ?? interruptedPiSubagents(id).find((item) => item.id === jobId);
      if (!job) throw new HttpError(404, "Sub-agent result is no longer available");
      return json({ job });
    }
    return json({ agents: runtime?.list() ?? interruptedPiSubagents(id).map(piSubagentSummary) });
  } catch (error) { return errorResponse(error); }
}
export async function POST(req: Request, { params }: Params) {
  try {
    if (!isSameOrigin(req)) throw new HttpError(403, "Cross-origin request rejected");
    if (!req.headers.get("content-type")?.includes("application/json")) throw new HttpError(400, "JSON is required");
    const text = await req.text();
    if (Buffer.byteLength(text) > 4096) throw new HttpError(400, "Request is too large");
    let body; try { body = JSON.parse(text); } catch { throw new HttpError(400, "Invalid JSON"); }
    if (body?.action !== "cancel" || typeof body.id !== "string" || !/^[a-f0-9-]{36}$/.test(body.id)) throw new HttpError(400, "A task id and cancel action are required");
    const runtime = await owner((await params).id);
    if (!runtime?.get(body.id)) throw new HttpError(409, "This task has no live owner; refresh its saved state");
    return json({ job: await runtime.cancel(body.id), agents: runtime.list() });
  } catch (error) { return errorResponse(error); }
}
