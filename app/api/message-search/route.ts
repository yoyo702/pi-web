import { sentHistoryResponse } from "@/lib/sent-history-api";
import { join } from "path";
import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/http-error";
import { searchMessages } from "@/lib/message-search";
import { messageQueryReady, MESSAGE_QUERY_MAX } from "@/lib/message-search-summary";
import { archivedPiSessionIds, archivedProjects } from "@/lib/pi-web-archive";
import { projectRootsOf, sessionRoots } from "@/lib/session-records";

// GET /api/message-search?q=
// → MessageSearchResponse: Pi, Claude and Codex sessions whose messages contain `q`, newest first; archived ones left out.
export async function GET(req: Request) {
  try {
    const params = new URL(req.url).searchParams;
    if (params.get("sent") === "1") return sentHistoryResponse(req);
    const query = params.get("q") ?? "";
    if (!messageQueryReady(query)) return NextResponse.json({ error: `q must be 3 to ${MESSAGE_QUERY_MAX} characters (2 for non-ASCII)` }, { status: 400 });
    // PI_WEB_MESSAGE_SEARCH_ROOT (e2e) holds pi/, claude/ and codex/ in place of the real folders.
    const root = process.env.PI_WEB_MESSAGE_SEARCH_ROOT;
    const roots = root ? { pi: join(root, "pi"), claude: join(root, "claude"), codex: join(root, "codex") } : sessionRoots();
    const found = await searchMessages(roots, query, { signal: req.signal });
    const projectRoots = await projectRootsOf(found.results.map((result) => result.cwd));
    const archivedSessions = archivedPiSessionIds();
    const archivedRoots = new Set(archivedProjects().map((project) => project.path));
    const results = found.results
      .map((result) => ({ ...result, projectRoot: projectRoots.get(result.cwd) ?? result.cwd }))
      .filter((result) => !(result.provider === "pi" && archivedSessions.has(result.id)) && !archivedRoots.has(result.projectRoot));
    return NextResponse.json({ results, truncated: found.truncated });
  } catch (error) {
    return errorResponse(error);
  }
}
