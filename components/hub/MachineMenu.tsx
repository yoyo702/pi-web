"use client";

import "./MachineMenu.css";

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Activity, Check, ChevronRight, CircleAlert, Clock3, PanelsTopLeft, ChevronUp, LogOut, Plus, Server, Settings2 } from "lucide-react";
import { activityDefinition } from "@/components/ActivityCenter";
import { getProductStatus } from "@/lib/product-status";
import { watchTasks } from "@/lib/hub-task-store";
import type { HubReadResult } from "@/lib/hub-reader";
import { formatRunDuration } from "@/lib/run-duration";
import { machineActivity, type HubRecent, type HubMachine } from "@/lib/hub-shell";

/** The machine's dot and what it says. */
export function machineStatus(machine: HubMachine, live: boolean): { color: string; filled: boolean; text: string } {
  if (live && machine.connection === "online" && (machine.piRuntime === "busy" || machine.piRuntime === "exited"))
    return {color:"var(--status-approval)", filled:true, text:machine.piRuntime === "busy" ? "Pi busy · web online" : "Pi process exited · web online"};
  if (machine.connection === "offline") return { color: getProductStatus("offline").color, filled: true, text: `Offline: ${machine.reason}` };
  if (!live || machine.connection === "connecting") return { color: "var(--text-dim)", filled: false, text: "Connecting…" };
  const { state, text } = machineActivity(machine);
  return { color: activityDefinition(state).color, filled: true, text };
}

interface Props {
  machines: HubMachine[];
  currentId: string | null;
  live: boolean;
  tasks?: { show: (machineId: string) => void; open: (recent: HubRecent) => void };
  onSelect: (machineId: string) => void;
  onAdd: () => void;
  onManage: () => void;
  onSignOut: () => void;
}

/** The button at the left end of the bottom bar: the machine on screen, and a menu with all of them. */
export function MachineMenu({ machines, currentId, live, onSelect, tasks, onAdd, onManage, onSignOut }: Props) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const items = () => [...(rootRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];

  useEffect(() => {
    if (!open) return;
    (items().find((item) => item.getAttribute("aria-current")) ?? items()[0])?.focus();
    const closeOutside = (event: PointerEvent) => { if (!rootRef.current?.contains(event.target as Node)) setOpen(false); };
    // Clicks in a machine's page only show as this window losing the focus.
    const close = () => setOpen(false);
    document.addEventListener("pointerdown", closeOutside);
    window.addEventListener("blur", close);
    return () => { document.removeEventListener("pointerdown", closeOutside); window.removeEventListener("blur", close); };
  }, [open]);

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      setOpen(false);
      buttonRef.current?.focus();
    } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const entries = items();
      const index = entries.indexOf(document.activeElement as HTMLElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? entries.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + entries.length) % entries.length;
      entries[next].focus();
    }
  };
  const run = (action: () => void) => { setOpen(false); action(); };
  const name = machines.find(({ id }) => id === currentId)?.name ?? "Machines";

  return <div className="hub-machine-menu" ref={rootRef}>
    <button type="button" ref={buttonRef} className="hub-machine-button" data-hint={tasks ? "Open a task or machine workspace" : "Switch or manage machines"} aria-haspopup="menu" aria-expanded={open} aria-label={`Machine: ${name}`} title={tasks ? "Tasks across machines" : `${name}: show all machines`}
      onClick={() => setOpen((current) => !current)} onKeyDown={(event) => { if (!open && (event.key === "ArrowUp" || event.key === "ArrowDown")) { event.preventDefault(); setOpen(true); } }}>
      <Server size={13} aria-hidden="true" /><span>{name}</span><ChevronUp size={12} aria-hidden="true" />
    </button>
    {open && <div className="hub-machine-list project-rail-context" role="menu" aria-label="Machines" onKeyDown={onKeyDown}>
      {tasks && <div className="hub-task-heading">Tasks across machines</div>}
      {machines.map((machine) => {
        if (tasks) return <MachineTasks key={machine.id} machine={machine} live={live} current={machine.id === currentId}
          workspace={() => run(() => onSelect(machine.id))} show={() => run(() => tasks.show(machine.id))}
          open={recent => run(() => tasks.open(recent))} />;
        const { color, filled, text } = machineStatus(machine, live);
        return <button type="button" role="menuitem" key={machine.id} aria-current={machine.id === currentId || undefined} title={text} onClick={() => run(() => onSelect(machine.id))}>
          <span className="project-bottom-dot" aria-hidden="true" style={{ background: filled ? color : "transparent", borderColor: color }} />
          <span className="hub-machine-text"><strong>{machine.name}</strong><small>{text}</small></span>
        </button>;
      })}
      {machines.length > 0 && <div className="project-rail-context-separator" role="separator" />}
      <button type="button" role="menuitem" onClick={() => run(onAdd)}><Plus size={14} aria-hidden="true" />Add machine…</button>
      <button type="button" role="menuitem" onClick={() => run(onManage)}><Settings2 size={14} aria-hidden="true" />Manage machines…</button>
      <button type="button" role="menuitem" onClick={() => run(onSignOut)}><LogOut size={14} aria-hidden="true" />Sign out of the hub</button>
    </div>}
  </div>;
}

const taskStates = {
  approval: [Clock3, "Waiting", "var(--status-approval)", 0],
  working: [Activity, "Running", "var(--status-running)", 1],
  failed: [CircleAlert, "Failed", "var(--status-failed)", 2],
  completed: [Check, "Done", "var(--status-completed)", 3],
} as const;

function MachineTasks({ machine, live, current, workspace, show, open }: {
  machine: HubMachine; live: boolean; current: boolean;
  workspace: () => void; show: () => void; open: (recent: HubRecent) => void;
}) {
  const online = live && machine.connection === "online";
  const { id, name } = machine;
  const [result, setResult] = useState<HubReadResult | null>();
  useEffect(() => {
    setResult(undefined);
    if (!online) return;
    return watchTasks(id, setResult);
  }, [id, online]);
  const rows = online && result ? result.rows.filter(row => row.state).sort((a, b) =>
    taskStates[a.state!][3] - taskStates[b.state!][3] || b.updatedAt - a.updatedAt) : [];
  const summary = !online || machine.piRuntime === "busy" || machine.piRuntime === "exited" ? machineStatus(machine, live).text : result === undefined ? "Loading tasks…"
    : !result ? "Tasks unavailable" : result.truncated ? "Partial list" : !rows.length ? "No tasks in 24h" : "All tasks";
  return <div className="hub-task-group" role="group" aria-label={name}>
    <div className="hub-task-header">
      <button type="button" role="menuitem" aria-current={current || undefined}
        aria-label={online ? "View tasks on " + name : "Open workspace on " + name}
        title={online ? "View all tasks on " + name : summary} onClick={online ? show : workspace}>
        <strong>{name}</strong><small>{summary}</small><ChevronRight size={13} aria-hidden="true" />
      </button>
      {online && <button type="button" role="menuitem" aria-label={"Open workspace on " + name}
        title={"Open last workspace on " + name} onClick={workspace}><PanelsTopLeft size={14} aria-hidden="true" /></button>}
    </div>
    {rows.slice(0, 4).map(row => {
      const [Icon, label, color] = taskStates[row.state!];
      const project = machine.projects.find(p => p.projectRoot === row.projectRoot)?.label || row.projectRoot.split(/[\\/]/).filter(Boolean).at(-1) || row.projectRoot;
      const time = row.state === "working" && row.elapsedMs != null ? formatRunDuration(row.elapsedMs)
        : row.updatedAt ? new Date(row.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
      return <button key={JSON.stringify([row.kind, row.id])} type="button" role="menuitem" className="hub-task-choice"
        title={[name, project, row.title, row.snippet].filter(Boolean).join("\n")} onClick={() => open({ ...row, machineId: id })}>
        <Icon size={14} color={color} aria-hidden="true" />
        <span className="hub-machine-text"><strong>{row.title || row.kind}</strong>
          <small>{label} · {project} · {row.kind}</small></span>
        <small>{time}</small>
      </button>;
    })}
  </div>;
}
