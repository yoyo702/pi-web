"use client";

import { useEffect, useState } from "react";
import { getProductStatus } from "@/lib/product-status";
import { SubAgentModel } from "./SubAgentModel";
import { runningSubAgents, stalledLabel, subAgentDuration, subAgentStalled, subAgentStatus, type RuntimeSubAgent } from "@/lib/sub-agents";

// Durations and stall warnings refresh this often while an agent runs.
const TICK_MS = 15_000;

/**
 * The sub-agents of one chat in an activity list: status, latest action,
 * how long it has run, and "No activity for Nm" when one seems stuck.
 * Clicking one opens its chat.
 */
export function SubAgentList({ agents, owner, onOpen }: { agents: RuntimeSubAgent[]; owner: string; onOpen: () => void }) {
  const [now, setNow] = useState(() => Date.now());
  const running = runningSubAgents(agents) > 0;
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, [running]);
  if (!agents.length) return null;
  return <div role="group" aria-label={`${owner} sub-agents`} style={{ display: "grid", gap: 1, marginLeft: 11, paddingLeft: 9, borderLeft: "1px solid var(--border)" }}>
    {agents.map((agent) => {
      const status = subAgentStatus(agent);
      const stalled = subAgentStalled(agent, now);
      const color = stalled ? getProductStatus("approval").color : getProductStatus(status.id).color;
      const state = stalled ? stalledLabel(agent, now) : status.label;
      const duration = subAgentDuration(agent, now);
      return <button key={agent.id} type="button" data-testid="sub-agent" aria-label={`${agent.name} · ${state} · ${duration}`} title={[agent.task, agent.activity].filter(Boolean).join("\n") || agent.name} onClick={onOpen} style={{ width: "100%", minHeight: 26, display: "flex", alignItems: "center", gap: 7, padding: "0 7px", border: 0, borderRadius: 6, background: "transparent", color: "var(--text)", cursor: "pointer", font: "10.5px/1.3 inherit", textAlign: "left" }}>
        <span aria-hidden="true" style={{ width: 6, height: 6, flexShrink: 0, borderRadius: "50%", background: color }} />
        <span style={{ flexShrink: 1, minWidth: 0, maxWidth: "45%", display: "grid", gap: 2 }}><span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{agent.name}</span><SubAgentModel info={agent} /></span>
        <span style={{ minWidth: 0, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text-dim)" }}>{agent.activity ?? agent.task ?? ""}</span>
        <small style={{ flexShrink: 0, color: "var(--text-dim)", fontSize: 10, fontVariantNumeric: "tabular-nums" }}>{duration}</small>
        <small style={{ flexShrink: 0, color, fontSize: 10 }}>{state}</small>
      </button>;
    })}
  </div>;
}
