"use client";

import { Bot as BotIcon, ChevronDown, Plus, Settings } from "lucide-react";
import type { ProductStatusId } from "@/lib/product-status";
import type { WorkspaceActivityState } from "@/lib/rail-activity";
import { ProductStatusDot } from "../ProductStatus";

export interface BotRow {
  key: string;
  name: string;
  /** What it is doing (botStatus). */
  text: string;
  state: WorkspaceActivityState;
  active: boolean;
  /** In the Hub, where several machines have Bots. */
  machine?: string;
}
const DOTS: Record<WorkspaceActivityState, ProductStatusId> = { approval: "approval", failed: "failed", working: "running", completed: "completed", idle: "idle" };

/** Bots have a place of their own above the projects: they are neither projects nor members of project groups. */
export function BotSection({ rows, folded, onFold, onOpen, onNew, onSettings }: {
  rows: BotRow[];
  folded: boolean;
  onFold(folded: boolean): void;
  onOpen(key: string): void;
  onNew(): void;
  /** Left out in the Hub, where a Bot's settings are those of its machine. */
  onSettings?(key: string): void;
}) {
  if (!rows.length) return null;
  return <section className="project-rail-group bot-section" aria-label="Bots">
    <div className={`project-group-heading${rows.some((row) => row.active) ? " has-active-project" : ""}`}>
      <button type="button" className="project-group-toggle" aria-expanded={!folded} aria-label={`${folded ? "Expand" : "Collapse"} Bots`} title="Bots" onClick={() => onFold(!folded)}>
        <ChevronDown size={12} className={folded ? "is-folded" : ""} /><BotIcon size={13} /><span className="project-group-name">Bots</span><span className="project-group-short">BOT</span><small>{rows.length}</small>
        {folded && rows.some((row) => row.state === "approval") && <ProductStatusDot status="approval" size={6} />}
      </button>
      <button type="button" className="project-group-edit" aria-label="New Bot" title="New Bot" onClick={onNew}><Plus size={12} /></button>
    </div>
    {!folded && rows.map((row) => <div key={row.key} className={`project-rail-tab${row.active ? " is-active" : ""}`} data-state={row.state}>
      <button type="button" className="project-rail-select" aria-current={row.active ? "page" : undefined} aria-label={`${row.machine ? `${row.machine} · ` : ""}${row.name}. ${row.text}`} title={`${row.name}\n${row.text}`} onClick={() => onOpen(row.key)}>
        <span className="project-rail-icon" aria-hidden="true"><BotIcon size={14} />{row.state !== "idle" && <ProductStatusDot status={DOTS[row.state]} size={8} />}</span>
        <span className="project-rail-copy"><strong>{row.name}</strong><small><span className="project-rail-branch">{row.machine ? `${row.machine} · ` : ""}{row.text}</span></small></span>
      </button>
      {onSettings && <button type="button" className="project-rail-close" aria-label={`Settings of ${row.name}`} title="Bot settings" onClick={() => onSettings(row.key)}><Settings size={13} /></button>}
    </div>)}
  </section>;
}
