"use client";

import { Check, LayoutList, LogOut, Plus, Settings2, X } from "lucide-react";
import { activityDefinition } from "@/components/ActivityCenter";
import { bottomBarTabDetails, type BottomBarTab } from "@/components/BottomBarTabs";
import { ProductStatusDot } from "@/components/ProductStatus";
import type { HubMachine } from "@/lib/hub-shell";
import { HubOverlay } from "./HubOverlay";
import { machineStatus } from "./MachineMenu";

interface Props {
  /** The bottom bar's. */
  tabs: BottomBarTab[];
  activeKey: string | null;
  machines: HubMachine[];
  currentId: string | null;
  live: boolean;
  onSelect: (key: string) => void;
  onSelectMachine: (machineId: string) => void;
  /** Opens the project menu of the page on screen; null while there is none that could. */
  onAllProjects: (() => void) | null;
  onAdd: () => void;
  onManage: () => void;
  onSignOut: () => void;
  onClose: () => void;
}

/** What the bottom bar and its machine menu are on a computer, as a panel for phones. Opened by the project button in a machine's page. */
export function HubSwitcher({ tabs, activeKey, machines, currentId, live, onSelect, onSelectMachine, onAllProjects, onAdd, onManage, onSignOut, onClose }: Props) {
  const current = machines.find(({ id }) => id === currentId);
  return <HubOverlay label="Projects and machines" sheet onClose={onClose}>
    <header className="hub-switcher-header">
      <h2>Projects</h2>
      <button type="button" aria-label="Close" onClick={onClose}><X size={18} aria-hidden="true" /></button>
    </header>
    <div className="hub-switcher-list">
      {tabs.length ? <ul aria-label="Projects">{tabs.map((tab) => {
        const { key, label, prefix, state, waiting, changed, open } = tab;
        const isActive = key === activeKey;
        const { color } = activityDefinition(state);
        const details = bottomBarTabDetails(tab).join(" · ");
        return <li key={key}><button type="button" aria-current={isActive ? "page" : undefined} aria-label={`${prefix} · ${label}. ${details}`} onClick={() => onSelect(key)}>
          <span className="project-bottom-dot" aria-hidden="true" style={{ background: open ? color : "transparent", borderColor: open ? color : "var(--text-dim)" }} />
          <span className="hub-switcher-text"><span>{prefix} · <strong>{label}</strong></span><small>{details}</small></span>
          {waiting > 0 && <span className="project-bottom-waiting" aria-hidden="true" style={{ background: activityDefinition("approval").color }}>{Math.min(99, waiting)}</span>}
          {changed > 0 && <ProductStatusDot status="git-changes" size={7} />}
          {isActive && <Check size={16} aria-hidden="true" />}
        </button></li>;
      })}</ul> : <p>No projects in the bottom bar yet. On a computer, right-click a project in the rail and choose “Add to bottom bar”.</p>}
      <h2>Machines</h2>
      <ul aria-label="Machines">{machines.map((machine) => {
        const { color, filled, text } = machineStatus(machine, live);
        const isCurrent = machine.id === currentId;
        return <li key={machine.id}><button type="button" aria-current={isCurrent || undefined} aria-label={`${machine.name}. ${text}`} onClick={() => onSelectMachine(machine.id)}>
          <span className="project-bottom-dot" aria-hidden="true" style={{ background: filled ? color : "transparent", borderColor: color }} />
          <span className="hub-switcher-text"><strong>{machine.name}</strong><small>{text}</small></span>
          {isCurrent && <Check size={16} aria-hidden="true" />}
        </button></li>;
      })}</ul>
      <div className="hub-switcher-actions">
        {current && <button type="button" disabled={!onAllProjects} onClick={onAllProjects ?? undefined}><LayoutList size={16} aria-hidden="true" />All projects on {current.name}</button>}
        <button type="button" onClick={onAdd}><Plus size={16} aria-hidden="true" />Add machine…</button>
        <button type="button" onClick={onManage}><Settings2 size={16} aria-hidden="true" />Manage machines…</button>
        <button type="button" onClick={onSignOut}><LogOut size={16} aria-hidden="true" />Sign out of the hub</button>
      </div>
    </div>
  </HubOverlay>;
}
