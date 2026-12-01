// Validate recovery against saved server-side checkpoints.
import { NextResponse } from "next/server";
import { getSessionEntries, readSessionHeader, resolveSessionPath } from "@/lib/session-reader";
import { getAllowedFileRoots, isFilePathAllowed } from "@/lib/file-access";
import { readTurnChanges } from "@/lib/turn-changes-session";
import { previewTurnFileRevert, revertTurnFile } from "@/lib/turn-change-revert";
import { HttpError, errorResponse } from "@/lib/http-error";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { isSameOrigin } = require("@/server/auth.cjs") as { isSameOrigin(req: Request): boolean };
type Params = { params: Promise<{ id: string }> };
const json = (body: object) => NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });

async function reference(id: string, entryId: unknown, path: unknown) {
  if (typeof entryId !== "string" || !entryId || entryId.length > 200 || typeof path !== "string" || !path || path.length > 16384) throw new HttpError(400, "A reply entryId and file path are required");
  const sessionPath = await resolveSessionPath(id);
  if (!sessionPath) throw new HttpError(404, "Session not found");
  const cwd = readSessionHeader(sessionPath)?.cwd;
  if (!cwd || !isFilePathAllowed(cwd, await getAllowedFileRoots())) throw new HttpError(403, "Workspace access denied");
  const load = () => {
    if (readSessionHeader(sessionPath)?.cwd !== cwd) throw new HttpError(409, "The session workspace changed; reload its review");
    const file = readTurnChanges(getSessionEntries(sessionPath), entryId, cwd)?.find((file) => file.path === path);
    if (!file) throw new HttpError(404, "The complete recorded changes for this file are unavailable");
    return file;
  };
  const busy = () => !!globalThis.__piSessions?.get(id)?.isRunning() || !!globalThis.__piStartLocks?.has(id) || !!globalThis.__piStopLocks?.has(id);
  return { cwd, load, busy };
}

export async function GET(req: Request, { params }: Params) {
  try {
    const { id } = await params, query = new URL(req.url).searchParams;
    const ref = await reference(id, query.get("entryId"), query.get("path"));
    return json(previewTurnFileRevert(ref.cwd, ref.load(), ref.busy()));
  } catch (error) { return errorResponse(error); }
}

export async function POST(req: Request, { params }: Params) {
  try {
    if (!isSameOrigin(req)) throw new HttpError(403, "Cross-origin request rejected");
    if (!req.headers.get("content-type")?.includes("application/json")) throw new HttpError(400, "JSON is required");
    const text = await req.text();
    if (Buffer.byteLength(text) > 32 * 1024) throw new HttpError(400, "Revert request is too large");
    let body;
    try { body = JSON.parse(text); } catch { throw new HttpError(400, "Invalid JSON"); }
    if (!body || typeof body.expectedHash !== "string" || !/^[a-f0-9]{64}$/.test(body.expectedHash)) throw new HttpError(400, "A version hash from the revert preview is required");
    const ref = await reference((await params).id, body.entryId, body.path);
    return json(await revertTurnFile(ref.cwd, ref.load, body.expectedHash, ref.busy));
  } catch (error) { return errorResponse(error); }
}
