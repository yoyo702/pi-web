import { NextResponse } from "next/server";
import { resolveSessionPath, invalidateSessionPathCache, invalidateSessionListCache } from "@/lib/session-reader";
import { getRpcSession, stopRpcSession } from "@/lib/rpc-manager";
import { errorResponse } from "@/lib/http-error";
import { invalidateSessionFileCache } from "@/lib/session-file-cache";
import { checkSessionFile, repairSessionFile, SessionRepairConflict } from "@/lib/session-file-repair";

// GET /api/sessions/[id]/diagnose — what is wrong with the session file, without changing it.
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const filePath = await resolveSessionPath(id);
    if (!filePath) return NextResponse.json({ error: "Session not found" }, { status: 404 });
    return NextResponse.json(checkSessionFile(filePath));
  } catch (error) {
    return errorResponse(error);
  }
}

// POST /api/sessions/[id]/diagnose — repair the file, keeping the original as a backup next to it.
export async function POST(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const filePath = await resolveSessionPath(id);
    if (!filePath) return NextResponse.json({ error: "Session not found" }, { status: 404 });
    // A running agent appends to the file; rewriting it now could lose entries.
    if (getRpcSession(id)?.isRunning()) {
      return NextResponse.json({ error: "Stop the running agent before repairing this session" }, { status: 409 });
    }
    const result = repairSessionFile(filePath);
    // An idle wrapper holds the old entries in memory; the next prompt reopens the file.
    await stopRpcSession(id);
    invalidateSessionFileCache(filePath);
    invalidateSessionPathCache(id);
    invalidateSessionListCache();
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof SessionRepairConflict) return NextResponse.json({ error: error.message }, { status: 409 });
    return errorResponse(error);
  }
}
