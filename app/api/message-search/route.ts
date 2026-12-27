import { sentHistoryResponse } from "@/lib/sent-history-api";
import { searchCatalog } from "@/lib/search-catalog";
import { join } from "path";
import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/http-error";
import { searchMessages } from "@/lib/message-search";
import { messageQueryReady, MESSAGE_QUERY_MAX } from "@/lib/message-search-summary";
import { archivedPiSessionIds, archivedProjects } from "@/lib/pi-web-archive";
import { projectRootsOf, sessionRoots } from "@/lib/session-records";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const claude = require("@/server/agents/claude-session-meta.cjs") as { getAll(): Record<string,{archived?:boolean}> };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const codex = require("@/server/agents/codex-catalog.cjs") as { listThreads: Parameters<typeof searchCatalog>[0] };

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
    const hiddenPi = archivedPiSessionIds();
    const hiddenClaude = claude.getAll();
    // A raw text hit may be a stale rollout. Never surface it without
    // confirming that the active catalog still points to this very file.
    const catalog = searchCatalog(codex.listThreads, req.signal);
    const found = await searchMessages(roots, query, { signal: req.signal, accept: async (hit, deadline) => {
      if (hit.provider==="pi") return !hiddenPi.has(hit.id);
      if (hit.provider==="claude") return !hiddenClaude[hit.id]?.archived;
      if (root && process.env.PI_WEB_E2E === "1") return true; // E2E uses a separate fixture tree without a CLI.
      return catalog.accepts(hit, deadline);
    }});
    const projectRoots = await projectRootsOf(found.results.map((result) => result.cwd));
    const archivedSessions = archivedPiSessionIds();
    const archivedRoots = new Set(archivedProjects().map((project) => project.path));
    const results = found.results
      .map((result) => ({ ...result, projectRoot: projectRoots.get(result.cwd) ?? result.cwd }))
      .filter((result) => !(result.provider === "pi" && archivedSessions.has(result.id)) && !archivedRoots.has(result.projectRoot));
    return NextResponse.json({ results, truncated: found.truncated || catalog.partial() }, {headers:{"Cache-Control":"no-store"}});
  } catch (error) {
    return errorResponse(error);
  }
}
