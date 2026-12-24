import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getRpcSession } from "@/lib/rpc-manager";
import { readRecoveryStatus } from "@/lib/context-recovery-status-store";
import { interruptedPiSubagents } from "@/lib/pi-subagent-store";
import { piSubagentSummary } from "@/lib/pi-subagent-types";
import { readLiveContextUsage } from "@/lib/context-recovery";

// The caller must first resolve the session file. Never start an idle runtime.
export async function readSessionLiveState(id: string) {
  const rpc = getRpcSession(id);
  if (!rpc?.isAlive()) return {
    running: false,
    state: {
      contextRecovery: readRecoveryStatus(getAgentDir(), id),
      subAgents: interruptedPiSubagents(id).map(piSubagentSummary),
      queuedMessages: { steering: [], followUp: [] }, pendingExtensionUiRequests: [],
    },
  };
  const rawState = await rpc.send({ type: "get_state" });
  const state = rpc.contextMeterVersion === 2 ? rawState : { ...(rawState as object), contextUsage: readLiveContextUsage(rpc.inner) };
  return { running: true, state };
}
