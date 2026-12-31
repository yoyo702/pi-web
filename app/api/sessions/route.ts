import { sessionJson } from "@/lib/session-json";
import { NextResponse } from "next/server";
import { join } from "node:path";
import { getAgentDir, listPiSessions } from "@/lib/session-reader";
import { getRunningRpcSessionIds } from "@/lib/rpc-manager";
import { errorResponse } from "@/lib/http-error";
import type { SessionInfo } from "@/lib/types";

export async function GET(request: Request) {
  const start = performance.now();
  try {
    // `?running=1` skips the full session scan for status pollers that only
    // need to know which sessions are currently running.
    if (new URL(request.url).searchParams.get("running") === "1") {
      return NextResponse.json({ runningSessionIds: getRunningRpcSessionIds() });
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { withBot, hidden } = require("@/server/bot-session-index.cjs") as { hidden(id: string): boolean; withBot(session: SessionInfo): SessionInfo };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { isHere } = require("@/server/sessions-here.cjs") as { isHere(engine: "pi", session: SessionInfo): boolean };
    const all = await listPiSessions();
    const sessions = all.filter((s) => !hidden(s.id)).map((session) => ({ ...withBot(session), here: isHere("pi", session) }));
    const runningSessionIds = getRunningRpcSessionIds();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require("@/server/notifications.cjs").pruneMissingPi(join(getAgentDir(), "sessions"), new Set([...runningSessionIds, ...all.map(session => session.id)]));
    const response = await sessionJson(request, { sessions, runningSessionIds });
    response.headers.set("Server-Timing", `pi;dur=${(performance.now() - start).toFixed(1)}`);
    return response;
  } catch (error) {
    return errorResponse(error);
  }
}
