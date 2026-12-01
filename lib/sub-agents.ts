import type { ProductStatusId } from "./product-status";
import type { SubAgentModelInfo } from "./sub-agent-model";

/** A sub-agent a chat's agent started, as its runtime status reports it (server/agents/codex-subagents.cjs). */
export interface RuntimeSubAgent extends SubAgentModelInfo {
  /** The sub-agent's thread id. */
  id: string;
  name: string;
  status: "running" | "completed" | "failed" | "interrupted";
  /** What it was asked to do. */
  task?: string;
  /** Its latest action, or its final message or error once finished. */
  activity?: string;
  startedAt: number;
  /** Its last event (server clock). */
  updatedAt: number;
}

/** A running sub-agent with no event for this long is shown as stalled. */
export const SUB_AGENT_STALL_MS = 5 * 60_000;

export function subAgentStalled(agent: Pick<RuntimeSubAgent, "status" | "updatedAt">, now: number): boolean {
  return agent.status === "running" && now - agent.updatedAt >= SUB_AGENT_STALL_MS;
}

export function stalledLabel(agent: Pick<RuntimeSubAgent, "updatedAt">, now: number): string {
  return `No activity for ${Math.floor(Math.max(0, now - agent.updatedAt) / 60_000)}m`;
}

function compactDuration(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** How long it has run, or ran. */
export function subAgentDuration(agent: Pick<RuntimeSubAgent, "status" | "startedAt" | "updatedAt">, now: number): string {
  return compactDuration((agent.status === "running" ? now : agent.updatedAt) - agent.startedAt);
}

const STATUS: Record<RuntimeSubAgent["status"], { id: ProductStatusId; label: string }> = {
  running: { id: "running", label: "Running" },
  completed: { id: "completed", label: "Done" },
  failed: { id: "failed", label: "Failed" },
  interrupted: { id: "ended", label: "Stopped" },
};
export function subAgentStatus(agent: Pick<RuntimeSubAgent, "status">) { return STATUS[agent.status] ?? STATUS.running; }

export function runningSubAgents(agents: readonly Pick<RuntimeSubAgent, "status">[] | undefined): number {
  return agents?.filter((agent) => agent.status === "running").length ?? 0;
}
