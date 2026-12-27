import { NextResponse } from "next/server";
import { getRpcSession, getRunningRpcSessionIds } from "@/lib/rpc-manager";
import "@/lib/project-catalog";
import { errorResponse } from "@/lib/http-error";

export const dynamic = "force-dynamic";

/** Event-driven recovery when a workspace snapshot cannot fit in the SSE budget. */
export async function GET(request: Request) {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const bus = require("@/server/workspace-status.cjs") as { snapshot(kind: string, options?: { taskDetails: boolean }): { type: string } };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require("@/server/notifications.cjs");
    const taskDetails = !!request && new URL(request.url).searchParams.get("tasks") === "1";
    const runningSessionIds = getRunningRpcSessionIds();
    const messages: Array<{ type: string; [key: string]: unknown }> = [{ type: "running", runningSessionIds }];
    for (const kind of ["terminals", "codex_runtimes", "claude_runtimes", "notifications", "server_code", "server_memory", "projects", "bots"]) {
      try { messages.push(bus.snapshot(kind, taskDetails ? { taskDetails } : undefined)); }
      catch (error) { console.error(`[workspace-status] ${kind} snapshot failed:`, error); }
    }
    const extra = taskDetails ? {
      inboxReplies: true,
      piBackground: Object.fromEntries(runningSessionIds.flatMap(id => {
        const session = getRpcSession(id);
        const count = session?.subagents?.list().filter(agent => agent.status === "running").length;
        return count ? [[id, { count, mainEnded: !session?.taskProgress?.() }]] : [];
      })),
      piProgress: Object.fromEntries(runningSessionIds.map(id => [id, getRpcSession(id)?.taskProgress?.()])),
      serverNow: Date.now(),
    } : {};
    return NextResponse.json({ messages, ...extra }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}
