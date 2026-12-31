"use client";

import { useUiLanguage } from "@/hooks/useUiLanguage";
import { useEffect, useRef, useState } from "react";
import { Activity, Check, CircleAlert, Clock3, Unplug, WifiOff, Bell, Bot as BotIcon, Inbox, ChevronDown, Folder, FolderPlus, History, PanelLeftClose, PanelLeftOpen, Pencil, Plus, Search, Settings, Star } from "lucide-react";
import { ProjectGroupEditor, ProjectGroupPicker } from "@/components/ProjectGroups";
import { hubRequest } from "@/lib/hub-client";
import type { HubBarEntry, HubCatalog, HubProject, HubState } from "@/lib/hub-shell";
import { catalogSections, hubBots } from "@/lib/hub-shell";
import { BotSection } from "@/components/bots/BotSection";
import type { ProjectGroup } from "@/lib/project-groups";
import type { RailCommand } from "@/lib/rail-command";
import styles from "./HubRail.module.css";

type Props = {
  managing: boolean; close: () => void;
  hub: HubState; currentId: string | null; selected: string | null;
  open: (entry: HubBarEntry) => void; toggleBar: (entry: HubBarEntry) => void;
  inbox: () => void; switcher: () => void; command: (action: RailCommand, root?: string) => void;
};
const key = "pi-web-hub:collapsed-project-groups:v1";
const compactKey = "pi-web:project-rail-collapsed";
const indicators = {
  working: [Activity, "Running"], approval: [Clock3, "Waiting"], failed: [CircleAlert, "Failed"],
  completed: [Check, "Done"], offline: [WifiOff, "Offline"], connecting: [Unplug, "Connecting"],
  idle: [null, "Idle"], unknown: [null, "Unknown"],
} as const;
const short = (name: string) => name.slice(0,2).toUpperCase();
const entry = (project: HubProject) => ({ ...project, changedFiles: 0 });

export function HubRail({ managing, close, hub, currentId, selected, open, switcher, inbox, command, toggleBar }: Props) {
  const { messages: botLabels } = useUiLanguage();
  const [saved, setSaved] = useState<HubCatalog | null>(null);
  const catalog = saved && saved.revision > (hub.catalog?.revision ?? 0) ? saved : hub.catalog;
  const [collapsed, setCompact] = useState(() => { try { return localStorage.getItem(compactKey) === "true"; } catch { return false; } });
  const compact = collapsed && !managing;
  const [folded, setFolded] = useState(() => {
    try { return new Set<string>(JSON.parse(localStorage.getItem(key) ?? "[]")); } catch { return new Set<string>(); }
  });
  const [editing, setEditing] = useState<{ base: number; group?: ProjectGroup; initialRoot?: string } | null>(null);
  const [picker, setPicker] = useState<{ project: HubProject; base: number } | null>(null);
  const [menu, setMenu] = useState<{ project: HubProject; base: number; x: number; y: number } | null>(null);
  const [error, setError] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const revision = catalog?.revision ?? -1;
  const dragBase = useRef(-1);
  const dragging = useRef<string | null>(null);
  const machines = new Map(hub.machines.map(m => [m.id,m]));
  const groups = (catalog?.groups ?? []).map((g,order) => ({...g,order}));
  const projects = catalog?.projects ?? [];
  const paths = new Map(projects.map(item => [item.key, item.projectRoot]));
  const workspace = (p: HubProject) => ({
    id: p.key, projectRoot: p.key, label: machines.get(p.machineId)?.name + " · " + p.label,
    cwd: p.cwd, sessionId: null, lastActive: 0,
  });
  const bots = hubBots(hub, botLabels);
  const sections = catalog ? catalogSections(catalog) : [];
  const ordered = sections.flatMap(s => s.projects.map(item => item.project));
  const activeGroup = sections.find(s => s.projects.some(p => p.projectRoot === selected))?.id;
  function fold(id: string, value: boolean) {
    const next = new Set(folded);
    if (value) next.add(id); else next.delete(id);
    setFolded(next);
    try { localStorage.setItem(key,JSON.stringify([...next])); } catch { /* Session only. */ }
  }
  useEffect(() => {
    if (!menu) return;
    const close = (e: PointerEvent) => { if (!(e.target as Element)?.closest(".project-rail-context")) setMenu(null); };
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") setMenu(null); };
    document.addEventListener("pointerdown",close);
    document.addEventListener("keydown",escape);
    return () => { document.removeEventListener("pointerdown",close); document.removeEventListener("keydown",escape); };
  },[menu]);
  useEffect(() => {
    (list.current?.querySelector(".is-active") ?? list.current?.querySelector(".has-active-project"))?.scrollIntoView({ block: "nearest" });
  },[selected,activeGroup]);
  useEffect(() => {
    const shortcut = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || (e.target instanceof HTMLElement && (e.target.isContentEditable || e.target.closest("input,textarea,select")))) return;
      const index = ordered.findIndex(p => p.key === selected);
      const target = !e.shiftKey && /^[1-9]$/.test(e.key) ? ordered[e.key === "9" ? ordered.length - 1 : +e.key - 1]
        : e.shiftKey && (e.key === "[" || e.key === "]") ? ordered[(index + (e.key === "[" ? -1 : 1) + ordered.length) % ordered.length] : undefined;
      if (target) { e.preventDefault(); open(entry(target)); }
    };
    document.addEventListener("keydown",shortcut);
    return () => document.removeEventListener("keydown",shortcut);
  },[ordered,selected,open]);

  async function change(body: Record<string, unknown>, base: number) {
    if (!catalog) throw new Error("Waiting for the Hub project list. Try again when it loads.");
    if (revision !== base) throw new Error("Group changed. Reopen the editor to see the latest version.");
    const result = await hubRequest<HubCatalog>("POST","catalog",{ ...body, base });
    setSaved(result);
    if (body.action === "reorder") setEditing(current => current === editing && current ? { ...current, base: result.revision } : current);
  }
  const mutate = (body: Record<string, unknown>) => {
    setError("");
    void change(body, menu?.base ?? dragBase.current).catch(err => setError(err.message));
  };
  const action = (label: string, fn: () => void) => <button type="button" role="menuitem" onClick={() => { setMenu(null); fn(); }}>{label}</button>;

  const p = menu?.project;
  return <>
    <nav className={`project-rail ${managing ? styles.manage : ""}${compact ? " is-collapsed" : ""}`} aria-label="Project workspaces">
      {managing ? <div className={styles.header}><strong>Manage projects</strong><button onClick={close}>Done</button></div> : <div className={styles.tools}>
        {!compact && <>
          <button className="project-rail-collapse" title="Search projects" onClick={switcher}><Search size={15}/></button>
          <button className="project-rail-collapse" title="All machines inbox" onClick={inbox}><Inbox size={15}/></button>
          <button className="project-rail-collapse" title="Workspace activity" onClick={() => command("activity")}><Bell size={15}/></button>
          <button className="project-rail-collapse" title="Settings" onClick={() => command("settings")}><Settings size={15}/></button>
        </>}
        <button className="project-rail-collapse" title={compact ? "Expand project bar" : "Collapse project bar"} onClick={() => {
          setCompact(!compact);
          try { localStorage.setItem(compactKey,String(!compact)); } catch { /* Session only. */ }
        }}>{compact ? <PanelLeftOpen size={15}/> : <PanelLeftClose size={15}/>}</button>
      </div>}
      {error && <button role="alert" className="project-group-error" onClick={() => setError("")}>{error}</button>}
      <div className="project-rail-list" ref={list}>
        <BotSection ready={hub.machines.some(({ connection }) => connection === "online")} folded={folded.has("bots")} onFold={value => fold("bots", value)} rows={bots.map(bot => ({ ...bot, name: bot.label, active: selected === bot.key }))}
          onOpen={id => open(bots.find(bot => bot.key === id)!)} onNew={() => command("bots", "new")}/>
        {sections.map(section => {
          const expanded = !groups.length || !folded.has(section.id);
          return <section key={section.id} className="project-rail-group" aria-label={`Project group ${section.name}`}>
            {!!groups.length && <div className={`project-group-heading${activeGroup === section.id ? " has-active-project" : ""}`}
              onDragOver={e => e.preventDefault()} onDrop={e => {
                e.preventDefault();
                if (dragging.current) mutate({action:"assign",projectRoot:dragging.current,groupId:section.group?.id ?? null});
              }}>
              <button className="project-group-toggle" aria-expanded={expanded} title={section.name}
                aria-label={`${expanded ? "Collapse" : "Expand"} project group ${section.name}`} onClick={() => fold(section.id,expanded)}>
                <ChevronDown size={12} className={expanded ? "" : "is-folded"}/><Folder size={13}/>
                <span className="project-group-name">{section.name}</span><span className="project-group-short">{short(section.name)}</span>
                <small>{section.projects.length}</small>
              </button>
              {section.group && <button className="project-group-edit" aria-label={`Edit project group ${section.name}`} title="Edit group" onClick={() => setEditing({base: revision, group:section.group})}><Pencil size={11}/></button>}
            </div>}
            {expanded && section.projects.map(({project}) => {
              const machine = machines.get(project.machineId);
              if (!machine) return null;
              const active = selected === project.key;
              const status = machine.projects.find(item => item.projectRoot === project.projectRoot);
              const label = machine.name + " · " + project.label;
              const state = machine.connection === "online" ? status?.state ?? "unknown" : machine.connection;
              const [Icon, text] = indicators[state];
              const count = status && (state === "approval" || state === "working" || state === "failed") ? status[state] : 0;
              const activity = count > 1 ? count + " " + text : text;
              const indicator = Icon && <span className={styles.activity} data-project-state={state} title={activity}>
                <Icon size={compact ? 12 : 14} aria-hidden="true" />
                {!compact && count > 1 && (count > 99 ? "99+" : count)}
              </span>;
              return <div key={project.key} className={`project-rail-tab ${compact ? "" : styles.row}${active ? " is-active" : ""}`} data-rail-machine={machine.id}
                draggable onDragStart={e => { dragBase.current = revision; dragging.current = project.key; e.dataTransfer.setData("text/plain",project.key); }}
                onDragEnd={() => { dragging.current = null; }} onDragOver={e => e.preventDefault()}
                onDrop={e => {
                  e.preventDefault();
                  const r = e.currentTarget.getBoundingClientRect();
                  if (dragging.current && dragging.current !== project.key) mutate({action:"move",sourceId:dragging.current,targetId:project.key,position:e.clientY < r.top+r.height/2 ? "before" : "after"});
                }}
                onContextMenu={e => { e.preventDefault(); setMenu({project,base:revision,x:e.clientX,y:e.clientY}); }}>
                <button className="project-rail-select" aria-current={active ? "page" : undefined} aria-label={label}
                  title={label + " · " + activity + "\n" + project.projectRoot} onClick={() => open(entry(project))}>
                  {compact ? <span className={styles.compact}>
                    <span className="project-rail-icon">{short(project.label)}{indicator}</span>
                    <span className={styles.machine}>{machine.name}</span>
                  </span> : <span className={`project-rail-copy ${styles.copy}`}>
                    <span className={styles.machine}>{machine.name}</span>
                    <strong>{project.favorite && <Star size={10} fill="currentColor"/>}{project.label}</strong>
                    {indicator}
                  </span>}
                </button>
                <button className="project-rail-close" title="Project actions" aria-label={label + " actions"} onClick={e => setMenu({project,base:revision,x:e.clientX,y:e.clientY})}>•••</button>
              </div>;
            })}
          </section>;
        })}
      </div>
      <div className="project-rail-actions">
        <button title="Open project" onClick={() => command("add")}><Plus size={16}/></button>
        <button title="New project group" onClick={() => setEditing({base: revision})}><FolderPlus size={16}/></button>
        <button title={botLabels.botSettings.newBot} onClick={() => command("bots", "new")}><BotIcon size={16}/></button>
        <button title="Recent projects" onClick={() => command("recent")}><History size={16}/></button>
      </div>
    </nav>
    {menu && p && <div className={`project-rail-context ${styles.menu}`} role="menu" style={{left:Math.min(menu.x,window.innerWidth-218),top:Math.max(8,Math.min(menu.y,window.innerHeight-290))}}>
      {action("Open project",() => open(entry(p)))}
      {action("Move to group…",() => setPicker(menu))}
      {action(hub.bar.some(b => b.key === p.key) ? "Remove from bottom bar" : "Add to bottom bar",() => toggleBar(entry(p)))}
      {action(p.favorite ? "Remove from favorites" : "Add to favorites",() => mutate({action:"favorite",projectRoot:p.key,value:!p.favorite}))}
      {action("Copy path",() => void navigator.clipboard.writeText(p.cwd))}
      {p.machineId === currentId && <>
        {action("New terminal",() => command("terminal",p.projectRoot))}
        {action("Rename",() => command("rename",p.projectRoot))}
        {action("Archive project",() => command("archive",p.projectRoot))}
        {action("Close project",() => command("close",p.projectRoot))}
      </>}
    </div>}
    {editing && <ProjectGroupEditor displayPath={id => paths.get(id) ?? id} changeProjectGroups={body => change(body, editing.base)} group={editing.group} initialRoot={editing.initialRoot} groups={groups} workspaces={projects.map(workspace)} onClose={() => setEditing(null)}/>}
    {picker && <ProjectGroupPicker changeProjectGroups={body => change(body, picker.base)} workspace={workspace(picker.project)} groups={groups} onClose={() => setPicker(null)} onNew={() => { setEditing({base:picker.base,initialRoot:picker.project.key}); setPicker(null); }}/>}
  </>;
}
