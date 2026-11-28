import { NextResponse } from "next/server";
import { getRpcSession } from "@/lib/rpc-manager";
import { resolveSessionPath } from "@/lib/session-reader";
import { errorResponse } from "@/lib/http-error";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readRecoveryStatus } from "@/lib/context-recovery-status-store";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    if (!await resolveSessionPath(id)) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    const rpc = getRpcSession(id);
    if (!rpc?.isAlive()) return NextResponse.json({ running: false, state: { contextRecovery: readRecoveryStatus(getAgentDir(), id),
      queuedMessages: { steering: [], followUp: [] }, pendingExtensionUiRequests: [],
    } }, { headers: { "Cache-Control": "no-store" } });

    const state = await rpc.send({ type: "get_state" });
    return NextResponse.json({ running: true, state });
  } catch (error) {
    return errorResponse(error);
  }
}
