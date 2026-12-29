import { sessionJson } from "@/lib/session-json";
import { NextResponse } from "next/server";
import { join } from "node:path";
import { getAgentDir, listAllSessions } from "@/lib/session-reader";
import { getRunningRpcSessionIds } from "@/lib/rpc-manager";
import { errorResponse } from "@/lib/http-error";
import type { SessionInfo } from "@/lib/types";
import { archivedPiSessionIds } from "@/lib/pi-web-archive";

export async function GET(request: Request) {
  const start = performance.now();
  try {
    // `?running=1` skips the full session scan for status pollers that only
    // need to know which sessions are currently running.
    if (new URL(request.url).searchParams.get("running") === "1") {
      return NextResponse.json({ runningSessionIds: getRunningRpcSessionIds() });
    }
    // The archive overlay is read per request, outside the cached scan.
    const archived = archivedPiSessionIds();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { withBot } = require("@/server/bot-session-index.cjs") as { withBot(session: SessionInfo): SessionInfo };
    const sessions = (await listAllSessions()).map((session) => withBot(archived.has(session.id) ? { ...session, archived: true } : session));
    const runningSessionIds = getRunningRpcSessionIds();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require("@/server/notifications.cjs").pruneMissingPi(join(getAgentDir(), "sessions"), new Set([...runningSessionIds, ...sessions.map(session => session.id)]));
    const response = await sessionJson(request, { sessions, runningSessionIds });
    response.headers.set("Server-Timing", `pi;dur=${(performance.now() - start).toFixed(1)}`);
    return response;
  } catch (error) {
    return errorResponse(error);
  }
}
