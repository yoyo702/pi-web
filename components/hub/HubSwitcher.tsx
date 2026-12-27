"use client";

import { useProjectPress } from "@/hooks/useProjectPress";
import { Fragment, useState } from "react";
import { HubConversations, type SwitcherResults } from "./HubConversations";
import { Bot as BotIcon, Check, ListChecks, GitBranch, LayoutList, LogOut, Plus, Settings2, X } from "lucide-react";
import { activityDefinition } from "@/components/ActivityCenter";
import { bottomBarTabDetails, type BottomBarTab } from "@/components/BottomBarTabs";
import type { HubCatalog, HubMachine, HubRecent, hubBots } from "@/lib/hub-shell";
import { HubOverlay } from "./HubOverlay";
import { machineStatus } from "./MachineMenu";

interface Props {
  inbox?: boolean | "recent" | import("./HubStatus").TaskFilter | { project: string } | { machine: string };
  catalog?: HubCatalog;
  unified: boolean;
  onConversation: (recent: HubRecent) => void;
  tabs: BottomBarTab[];
  bots: ReturnType<typeof hubBots>;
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

export function HubSwitcher({ inbox, catalog, unified, onConversation, tabs, bots, activeKey, machines, currentId, live, onSelect, onSelectMachine, onAllProjects, onAdd, onManage, onSignOut, onClose }: Props) {
  // Keep only the default lists while this dialog is open. Hidden tabs never poll.
  const [previousLists] = useState(() => new Map<string, SwitcherResults>());
  const projectPress = useProjectPress();
  const [view, setView] = useState<"Projects" | "Recent sessions" | "Tasks" | "Saved">(inbox === "recent" ? "Recent sessions" : inbox ? "Tasks" : "Projects");
  const [project, setProject] = useState(typeof inbox === "object" && "project" in inbox ? inbox.project : "");
  const [machineFilter, setMachineFilter] = useState(typeof inbox === "object" && "machine" in inbox ? inbox.machine : "");
  const waitingCount = live ? machines.reduce((n, m) => n + (m.connection === "online" ? m.approval : 0), 0) : 0;
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const names = new Map(catalog?.groups.flatMap(g => g.projectRoots.map(key => [key,g.name] as const)));
  const favorites = new Set(catalog?.projects.filter(p => p.favorite).map(p => p.key));
  const [starsOnly, setStarsOnly] = useState(false);
  const section = (key: string) => names.get(key) ?? (catalog?.groups.length ? "Ungrouped" : "");
  const filtered = tabs.filter(tab => (!starsOnly || favorites.has(tab.key)) && `${section(tab.key)} ${tab.prefix} ${tab.label} ${tab.title}`.toLowerCase().includes(query));
  const shownBots = starsOnly ? [] : bots.filter((bot) => `Bots ${bot.machine} ${bot.label}`.toLowerCase().includes(query));
  const current = machines.find(({ id }) => id === currentId);
  return <HubOverlay label="Projects and machines" switcher onClose={onClose}>
    <header className="hub-switcher-header">
      <div className="hub-views">{(["Projects", "Recent sessions", "Tasks", "Saved"] as const).map(label =>
        <button key={label} type="button" aria-pressed={view === label} aria-label={label === "Tasks" ? "Inbox" : label} onClick={() => { if (label === view) return; setView(label); setMachineFilter(""); setSearch(""); setProject(""); }}>{label === "Recent sessions" ? "Recent" : label === "Tasks" ? <>Inbox{waitingCount > 0 && <span aria-hidden="true" className="inbox-count">{waitingCount}</span>}</> : label}</button>)}</div>
      <button type="button" aria-label="Close" onClick={onClose}><X size={18} aria-hidden="true" /></button>
    </header>
    <input className="hub-filter" type="search" aria-label="Filter by machine, project or session" maxLength={200} placeholder={view === "Saved" ? "Search saved text" : view === "Tasks" ? "Filter tasks" : "Filter by machine, project or session"} value={search} onChange={event => setSearch(event.target.value)} />
    <div className="hub-switcher-list" key={view}>
      {view !== "Projects" ? <HubConversations previousLists={previousLists} projects={tabs} initialMachine={machineFilter} initialProject={project} initialFilter={typeof inbox === "string" && inbox !== "recent" ? inbox : "All"} unified={unified} onSelect={onSelect} view={view} machines={machines} search={search} onConversation={onConversation} onSelectMachine={onSelectMachine} /> : <>
      {(favorites.size > 0 || starsOnly) && <button type="button" aria-pressed={starsOnly} onClick={() => setStarsOnly(!starsOnly)}>★ Favorites</button>}
      {shownBots.length > 0 && <><h2>Bots</h2><ul aria-label="Bots">{shownBots.map((bot) => <li key={bot.key}>
        <button type="button" aria-current={bot.key === activeKey ? "page" : undefined} aria-label={`${bot.machine} · ${bot.label}. ${bot.text}`} onClick={() => onSelect(bot.key)}>
          <BotIcon size={15} aria-hidden="true" style={{ flexShrink: 0, color: bot.state === "idle" ? "var(--text-dim)" : activityDefinition(bot.state).color }} />
          <span className="hub-switcher-text"><span>{bot.machine} · <strong>{bot.label}</strong></span><small>{bot.text}</small></span>
          {bot.key === activeKey && <Check size={16} aria-hidden="true" />}
        </button></li>)}</ul></>}
      {shownBots.length > 0 && filtered.length > 0 && !section(filtered[0].key) && <h2>Projects</h2>}
      {filtered.length ? <ul aria-label="Projects">{filtered.map((tab,index) => {
        const { key, label, prefix, state, waiting, changed, open } = tab;
        const isActive = key === activeKey;
        const { color } = activityDefinition(state);
        const details = bottomBarTabDetails(tab).join(" · ");
        const heading = section(key);
        const openTasks = () => { setMachineFilter(""); setProject(key); setView("Tasks"); setSearch(""); };
        return <Fragment key={key}>
          {heading && (!index || section(filtered[index-1].key) !== heading) && <li><h2>{heading}</h2></li>}
          <li className="hub-project-choice"><button type="button" {...(unified && projectPress(openTasks))} aria-current={isActive ? "page" : undefined} aria-label={`${prefix} · ${label}. ${details}`} onClick={() => onSelect(key)}>
          <span className="project-bottom-dot" aria-hidden="true" style={{ background: open ? color : "transparent", borderColor: open ? color : "var(--text-dim)" }} />
          <span className="hub-switcher-text"><span>{prefix} · <strong>{favorites.has(key) && "★ "}{label}</strong></span><small>{details}</small></span>
          {waiting > 0 && <span className="project-bottom-waiting" aria-hidden="true" style={{ background: activityDefinition("approval").color }}>{Math.min(99, waiting)}</span>}
          {changed > 0 && <GitBranch className="project-bottom-git" size={14} aria-hidden="true" />}
          {isActive && <Check size={16} aria-hidden="true" />}
        </button>
        {unified && <button type="button" aria-label={`View tasks for ${prefix} · ${label}`} title="View project tasks"
          onClick={openTasks}><ListChecks size={17} /></button>}
        </li></Fragment>;
      })}</ul> : shownBots.length === 0 && <p>{query ? "No matching projects." : "No projects in the bottom bar or connected catalogs yet."}</p>}
      </>}
      {view === "Projects" && !query && <>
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
        {current && <button type="button" disabled={!onAllProjects} onClick={onAllProjects ?? undefined}><LayoutList size={16} aria-hidden="true" />{unified ? "Manage projects" : `All projects on ${current.name}`}</button>}
        <button type="button" onClick={onAdd}><Plus size={16} aria-hidden="true" />Add machine…</button>
        <button type="button" onClick={onManage}><Settings2 size={16} aria-hidden="true" />Manage machines…</button>
        <button type="button" onClick={onSignOut}><LogOut size={16} aria-hidden="true" />Sign out of the hub</button>
      </div>
      </>}
    </div>
  </HubOverlay>;
}
