"use client";

import { useEffect, useId, useState } from "react";
import { ChevronDown, Network } from "lucide-react";
import { SubAgentModel } from "./SubAgentModel";
import { getProductStatus } from "@/lib/product-status";
import { runningSubAgents, stalledLabel, subAgentDuration, subAgentStalled, subAgentStatus, type RuntimeSubAgent } from "@/lib/sub-agents";

/** Uses the existing pushed runtime snapshot; never opens an agent or starts a poll. */
export function SubAgentStatusBar({ agents }: { agents: readonly RuntimeSubAgent[] }) {
  const [expanded, setExpanded] = useState(false);
  const [now, setNow] = useState(Date.now);
  const id = useId();
  const running = runningSubAgents(agents);
  useEffect(() => {
    if (!expanded || !running) return;
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [expanded, running]);
  if (!agents.length) return null;
  const counts = [
    [running, "running"],
    [agents.filter((agent) => agent.status === "completed").length, "done"],
    [agents.filter((agent) => agent.status === "failed").length, "failed"],
    [agents.filter((agent) => agent.status === "interrupted").length, "stopped"],
  ].filter(([count]) => count).map(([count, label]) => `${count} ${label}`).join(" · ");
  return <section className="subagent-status" aria-label="Chat sub-agents">
    <button type="button" className="subagent-status-toggle" aria-expanded={expanded} aria-controls={expanded ? id : undefined} onClick={() => { setNow(Date.now()); setExpanded((value) => !value); }}>
      <Network size={14} aria-hidden="true" /><strong>Sub-agents</strong><span>{counts}</span><ChevronDown size={13} aria-hidden="true" className={expanded ? "is-expanded" : ""} />
    </button>
    {expanded && <ul id={id} className="subagent-status-list">{agents.map((agent) => {
      const status = subAgentStatus(agent);
      const stalled = subAgentStalled(agent, now);
      return <li key={agent.id}>
        <div className="subagent-status-heading"><span aria-hidden="true" className="subagent-status-dot" style={{ background: getProductStatus(stalled ? "approval" : status.id).color }} /><strong>{agent.name}</strong><span>{stalled ? stalledLabel(agent, now) : status.label}</span><small>{subAgentDuration(agent, now)}</small></div>
        <SubAgentModel info={agent} />
        {agent.task && <p>{agent.task}</p>}
        {agent.activity && <p className="subagent-status-activity">{agent.activity}</p>}
      </li>;
    })}</ul>}
  </section>;
}
