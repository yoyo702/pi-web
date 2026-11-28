import { NextResponse } from "next/server";
import { statSync } from "node:fs";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { badRequest, errorResponse } from "@/lib/http-error";
import { createGroupedSession } from "@/lib/session-group-session";
import { cacheSessionPath, invalidateSessionListCache } from "@/lib/session-reader";
import { sessionGroups } from "@/lib/pi-web-archive";

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => { throw badRequest("Invalid JSON request"); });
    if (!body || typeof body.cwd !== "string" || typeof body.groupId !== "string" || !body.groupId) throw badRequest("cwd and groupId are required");
    if (!isExistingFilePathAllowed(body.cwd, await getAllowedFileRoots())) throw badRequest("Select an accessible workspace first");
    if (!statSync(body.cwd).isDirectory()) throw badRequest("Select a workspace directory");
    const session = await createGroupedSession(body.cwd, body.groupId);
    cacheSessionPath(session.id, session.path);
    invalidateSessionListCache();
    return NextResponse.json({ session, groups: sessionGroups() });
  } catch (error) { return errorResponse(error); }
}
