"use client";

import { Fragment, useState } from "react";
import { HubConversations } from "./HubConversations";
import { MachineMark } from "@/components/ChatSync";
import { Check, LayoutList, LogOut, Plus, Settings2, X } from "lucide-react";
import { activityDefinition } from "@/components/ActivityCenter";
import { bottomBarTabDetails, type BottomBarTab } from "@/components/BottomBarTabs";
import { ProductStatusDot } from "@/components/ProductStatus";
import type { HubCatalog, HubMachine, HubRecent } from "@/lib/hub-shell";
import { HubOverlay } from "./HubOverlay";
import { machineStatus } from "./MachineMenu";

interface Props {
  catalog?: HubCatalog;
  unified: boolean;
  onConversation: (recent: HubRecent) => void;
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

export function HubSwitcher({ catalog, unified, onConversation, tabs, activeKey, machines, currentId, live, onSelect, onSelectMachine, onAllProjects, onAdd, onManage, onSignOut, onClose }: Props) {
  const [view, setView] = useState<"Projects" | "Recent sessions" | "Tasks" | "Saved">("Projects");
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const names = new Map(catalog?.groups.flatMap(g => g.projectRoots.map(key => [key,g.name] as const)));
  const favorites = new Set(catalog?.projects.filter(p => p.favorite).map(p => p.key));
  const [starsOnly, setStarsOnly] = useState(false);
  const section = (key: string) => names.get(key) ?? (catalog?.groups.length ? "Ungrouped" : "");
  const filtered = tabs.filter(tab => (!starsOnly || favorites.has(tab.key)) && `${section(tab.key)} ${tab.prefix} ${tab.label} ${tab.title}`.toLowerCase().includes(query));
  const current = machines.find(({ id }) => id === currentId);
  return <HubOverlay label="Projects and machines" sheet onClose={onClose}>
    <header className="hub-switcher-header">
      <div className="hub-views">{(["Projects", "Recent sessions", "Tasks", "Saved"] as const).map(label =>
        <button key={label} type="button" aria-pressed={view === label} aria-label={label} onClick={() => { setView(label); setSearch(""); }}>{label === "Recent sessions" ? "Recent" : label}</button>)}</div>
      <button type="button" aria-label="Close" onClick={onClose}><X size={18} aria-hidden="true" /></button>
    </header>
    <input className="hub-filter" type="search" aria-label="Filter by machine, project or session" maxLength={200} placeholder={view === "Saved" ? "Search saved text" : view === "Tasks" ? "Filter tasks" : "Filter by machine, project or session"} value={search} onChange={event => setSearch(event.target.value)} />
    <div className="hub-switcher-list" key={view}>
      {view !== "Projects" ? <HubConversations unified={unified} onSelect={onSelect} view={view} machines={machines} search={search} onConversation={onConversation} onSelectMachine={onSelectMachine} /> : <>
      {(favorites.size > 0 || starsOnly) && <button type="button" aria-pressed={starsOnly} onClick={() => setStarsOnly(!starsOnly)}>★ Favorites</button>}
      {filtered.length ? <ul aria-label="Projects">{filtered.map((tab,index) => {
        const { key, label, prefix, state, waiting, changed, open } = tab;
        const isActive = key === activeKey;
        const { color } = activityDefinition(state);
        const details = bottomBarTabDetails(tab).join(" · ");
        const heading = section(key);
        return <Fragment key={key}>
          {heading && (!index || section(filtered[index-1].key) !== heading) && <li><h2>{heading}</h2></li>}
          <li><button type="button" aria-current={isActive ? "page" : undefined} aria-label={`${prefix} · ${label}. ${details}`} onClick={() => onSelect(key)}>
          <span className="project-bottom-dot" aria-hidden="true" style={{ background: open ? color : "transparent", borderColor: open ? color : "var(--text-dim)" }} />
          <span className="hub-switcher-text"><span>{prefix && <MachineMark id={tab.machineId} name={prefix} />}{prefix} · <strong>{favorites.has(key) && "★ "}{label}</strong></span><small>{details}</small></span>
          {waiting > 0 && <span className="project-bottom-waiting" aria-hidden="true" style={{ background: activityDefinition("approval").color }}>{Math.min(99, waiting)}</span>}
          {changed > 0 && <ProductStatusDot status="git-changes" size={7} />}
          {isActive && <Check size={16} aria-hidden="true" />}
        </button></li></Fragment>;
      })}</ul> : <p>{query ? "No matching projects." : "No projects in the bottom bar or connected catalogs yet."}</p>}
      </>}
      {view === "Projects" && !query && <>
      <h2>Machines</h2>
      <ul aria-label="Machines">{machines.map((machine) => {
        const { color, filled, text } = machineStatus(machine, live);
        const isCurrent = machine.id === currentId;
        return <li key={machine.id}><button type="button" aria-current={isCurrent || undefined} aria-label={`${machine.name}. ${text}`} onClick={() => onSelectMachine(machine.id)}>
          <span className="project-bottom-dot" aria-hidden="true" style={{ background: filled ? color : "transparent", borderColor: color }} />
          <span className="hub-switcher-text"><strong><MachineMark id={machine.id} name={machine.name} />{machine.name}</strong><small>{text}</small></span>
          {isCurrent && <Check size={16} aria-hidden="true" />}
        </button></li>;
      })}</ul>
      <div className="hub-switcher-actions">
        {current && <button type="button" disabled={!onAllProjects} onClick={onAllProjects ?? undefined}><LayoutList size={16} aria-hidden="true" />{unified ? "Manage projects" : `All projects on ${current.name}`}</button>}
        <button type="button" onClick={onAdd}><Plus size={16} aria-hidden="true" />Add machine…</button>
        <button type="button" onClick={onManage}><Settings2 size={16} aria-hidden="true" />Manage machines…</button>
        <button type="button" onClick={onSignOut}><LogOut size={16} aria-hidden="true" />Sign out of the hub</button>
      </div>
      </>}
    </div>
  </HubOverlay>;
}
