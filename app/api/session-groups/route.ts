import { NextResponse } from "next/server";
import { assignSessionsToGroup, deleteSessionGroup, saveSessionGroup, sessionGroups } from "@/lib/pi-web-archive";
import { sessionForkSubtree } from "@/lib/session-groups";
import { badRequest, errorResponse, notFound } from "@/lib/http-error";
import { listAllSessions } from "@/lib/session-reader";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";

export const dynamic = "force-dynamic";

export async function GET() {
  try { return NextResponse.json({ groups: sessionGroups() }); }
  catch (error) { return errorResponse(error); }
}

export async function PATCH(request: Request) {
  try {
    const body = await request.json().catch(() => { throw badRequest("Invalid JSON request"); });
    if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("Invalid request");
    if (body.action === "delete") {
      if (typeof body.id !== "string" || !Number.isSafeInteger(body.revision)) throw badRequest("Group id and revision are required");
      deleteSessionGroup(body.id, body.revision);
    } else if (body.action === "assign") {
      if (typeof body.sessionId !== "string" || (body.groupId !== null && typeof body.groupId !== "string")) throw badRequest("Session id and group id are required");
      if (body.includeDescendants !== undefined && typeof body.includeDescendants !== "boolean") throw badRequest("includeDescendants must be a boolean");
      const sessions = await listAllSessions();
      const session = sessions.find((session) => session.id === body.sessionId);
      if (!session) throw notFound("Session no longer exists");
      const ids = body.includeDescendants ? sessionForkSubtree(sessions, session.id).map((item) => item.id) : [session.id];
      assignSessionsToGroup(ids, session.projectRoot ?? session.cwd, body.groupId);
    } else if (body.action === "save") {
      if (typeof body.projectRoot !== "string" || typeof body.name !== "string"
        || !Array.isArray(body.sessionIds) || body.sessionIds.length > 10000 || !body.sessionIds.every((id: unknown) => typeof id === "string")
        || (body.id !== undefined && (typeof body.id !== "string" || !body.id))
        || (body.id !== undefined && !Number.isSafeInteger(body.revision))) throw badRequest("Invalid session group");
      const roots = await getAllowedFileRoots();
      if (!isExistingFilePathAllowed(body.projectRoot, roots)) throw badRequest("Select an accessible project first");
      const members = new Set(body.sessionIds);
      const sessions = (await listAllSessions()).filter((session) => members.has(session.id));
      if (sessions.length !== members.size) throw notFound("Some sessions no longer exist. Reopen the group and try again.");
      if (sessions.some((session) => (session.projectRoot ?? session.cwd) !== body.projectRoot)) throw badRequest("All sessions must belong to the group's project");
      saveSessionGroup({ id: body.id, revision: body.revision, name: body.name, projectRoot: body.projectRoot, sessionIds: body.sessionIds });
    } else throw badRequest("Unknown group action");
    return NextResponse.json({ groups: sessionGroups() });
  } catch (error) { return errorResponse(error); }
}
