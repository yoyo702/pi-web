import { subAgentModelLabel, type SubAgentModelInfo, type SubAgentModelRow } from "@/lib/sub-agent-model";

export function SubAgentModel({ info }: { info: SubAgentModelInfo }) {
  const label = subAgentModelLabel(info);
  return <span className="subagent-model" title={label} aria-label={label}>{label}</span>;
}

export function SubAgentModels({ rows }: { rows: readonly SubAgentModelRow[] }) {
  if (!rows.length) return null;
  return <div className="subagent-models" role="group" aria-label="Sub-agent models">{rows.map((row) => <div key={row.id}><strong>{row.name}</strong><SubAgentModel info={row} /></div>)}</div>;
}
