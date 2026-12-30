import { sessionIndex } from "@/lib/bot-store";
import { NextResponse } from "next/server";
import { getOrStartRpcSession, getRpcSession } from "@/lib/rpc-manager";
import { errorResponse } from "@/lib/http-error";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readRecoveryStatus } from "@/lib/context-recovery-status-store";
import { interruptedPiSubagents } from "@/lib/pi-subagent-store";
import { piSubagentSummary } from "@/lib/pi-subagent-types";
import { readLiveContextUsage } from "@/lib/context-recovery";

// POST /api/agent/[id] - Send a command to an existing session
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  if (sessionIndex().hidden(id)) return Response.json({ error: "Open this session from Bot Tasks" }, { status: 404 });

  try {
    const body = await req.json() as { type: string; [key: string]: unknown };
    // A stale Inbox row must never open a runtime or interrupt its successor.
    if (body.type === "abort_turn") {
      const live = getRpcSession(id);
      if (!live?.isAlive() || !body.stopToken || live.taskProgress?.()?.stopToken !== body.stopToken) {
        return NextResponse.json({ error: "This turn is no longer active." }, { status: 409 });
      }
      await live.send({ type: "abort", ...(live.isolated && {stopToken:body.stopToken}) });
      return NextResponse.json({ success: true });
    }
    const session = await getOrStartRpcSession(id);
    let result = await session.send(body);
    // Old HMR wrappers retain their methods; apply the corrected meter at the API boundary too.
    if (!session.isolated && (body.type === "set_model" || (body.type === "get_state" && session.contextMeterVersion !== 2)) && result && typeof result === "object") result = { ...result, contextUsage: readLiveContextUsage(session.inner) };
    return NextResponse.json({ success: true, data: result });
  } catch (error) {
    return errorResponse(error);
  }
}

// GET /api/agent/[id] - Get current agent state
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  if (sessionIndex().hidden(id)) return Response.json({ error: "Open this session from Bot Tasks" }, { status: 404 });

  try {
    const session = getRpcSession(id);
    if (!session || !session.isAlive()) {
      return NextResponse.json({ running: false, state: { contextRecovery: readRecoveryStatus(getAgentDir(), id), subAgents: interruptedPiSubagents(id).map(piSubagentSummary),
        queuedMessages: { steering: [], followUp: [] }, pendingExtensionUiRequests: [],
      } }, { headers: { "Cache-Control": "no-store" } });
    }

    const rawState = await session.send({ type: "get_state" });
    const state = session.contextMeterVersion === 2 ? rawState : { ...(rawState as object), contextUsage: readLiveContextUsage(session.inner) };
    return NextResponse.json({ running: true, state });
  } catch (error) {
    return errorResponse(error);
  }
}
