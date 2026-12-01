"use client";

import { agentsCallTitle, subAgentStateLabel, type CodexConversationItem } from "@/lib/agents/codex-conversation";
import { SubAgentModel } from "../../SubAgentModel";

const STATE_CLASS: Record<string, string> = { pendingInit: "running", running: "running", completed: "done", errored: "failed", notFound: "failed", interrupted: "stopped", shutdown: "stopped" };

/** A call to Codex's sub-agent tools: what it did, the task, and each agent's state and latest message. */
export function CodexAgentsCard({ item }: { item: Extract<CodexConversationItem, { kind: "agents" }> }) {
  const title = agentsCallTitle(item);
  return <section className="codex-aui-agents" aria-label={title} data-testid="codex-agents-card">
    <header><strong>{title}</strong>{item.agents.length > 1 && <span>{item.agents.length} agents</span>}</header>
    {item.task && <p className="codex-aui-agents-task">{item.task}</p>}
    {item.agents.length > 0 && <ul>{item.agents.map((agent) => {
      const state = subAgentStateLabel(agent.status);
      return <li key={agent.id} className={`is-${STATE_CLASS[agent.status ?? ""] ?? "idle"}`}>
        <span aria-hidden="true" className="codex-aui-agents-dot" />
        <strong title={agent.id}>{agent.name ?? `Agent ${agent.id.slice(0, 8)}`}</strong>
        {state && <span className="codex-aui-agents-state">{state}</span>}
        {agent.message && <span className="codex-aui-agents-message" title={agent.message}>{agent.message}</span>}
        <SubAgentModel info={agent} />
      </li>;
    })}</ul>}
  </section>;
}
