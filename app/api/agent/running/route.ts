import { NextResponse } from "next/server";
import { getRunningRpcSessionIds } from "@/lib/rpc-manager";
import "@/lib/project-catalog";
import { errorResponse } from "@/lib/http-error";

export const dynamic = "force-dynamic";

/** Event-driven recovery when a workspace snapshot cannot fit in the SSE budget. */
export async function GET() {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const bus = require("@/server/workspace-status.cjs") as { snapshot(kind: string): { type: string } };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require("@/server/notifications.cjs");
    const messages: Array<{ type: string; [key: string]: unknown }> = [{ type: "running", runningSessionIds: getRunningRpcSessionIds() }];
    for (const kind of ["terminals", "codex_runtimes", "claude_runtimes", "notifications", "server_code", "server_memory", "projects"]) {
      try { messages.push(bus.snapshot(kind)); }
      catch (error) { console.error(`[workspace-status] ${kind} snapshot failed:`, error); }
    }
    return NextResponse.json({ messages }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}
