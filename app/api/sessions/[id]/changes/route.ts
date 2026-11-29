import { NextResponse } from "next/server";
import { getSessionEntries, readSessionHeader, resolveSessionPath } from "@/lib/session-reader";
import { readTurnChanges } from "@/lib/turn-changes-session";
import { errorResponse } from "@/lib/http-error";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const query = new URL(req.url).searchParams;
  const entryId = query.get("entryId");
  const path = query.get("path");
  if (!entryId || entryId.length > 200 || !path || path.length > 16_384) return NextResponse.json({ error: "A reply entryId and file path are required" }, { status: 400 });
  try {
    const sessionPath = await resolveSessionPath(id);
    if (!sessionPath) return NextResponse.json({ error: "Session not found" }, { status: 404 });
    const cwd = readSessionHeader(sessionPath)?.cwd;
    const files = cwd ? readTurnChanges(getSessionEntries(sessionPath), entryId, cwd) : null;
    if (!files) return NextResponse.json({ error: "The complete history of this turn is unavailable" }, { status: 404 });
    const file = files.find((file) => file.path === path);
    if (!file) return NextResponse.json({ error: "No recorded changes to this file in this turn" }, { status: 404 });
    // Return only the requested file's saved edits, with a bounded total payload.
    let bytes = 0;
    const edits = file.edits.filter((edit, index) => {
      bytes += Buffer.byteLength(edit.patch ?? "") + 256;
      return index < 50 && bytes <= 512 * 1024;
    });
    return NextResponse.json({ file: { ...file, edits }, truncated: edits.length !== file.edits.length }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}
