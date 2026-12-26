"use client";

import { MachineMark } from "@/components/ChatSync";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ChevronUp, LogOut, Plus, Server, Settings2 } from "lucide-react";
import { activityDefinition } from "@/components/ActivityCenter";
import { getProductStatus } from "@/lib/product-status";
import { machineActivity, type HubMachine } from "@/lib/hub-shell";

/** The machine's dot and what it says. */
export function machineStatus(machine: HubMachine, live: boolean): { color: string; filled: boolean; text: string } {
  if (machine.connection === "offline") return { color: getProductStatus("offline").color, filled: true, text: `Offline: ${machine.reason}` };
  if (!live || machine.connection === "connecting") return { color: "var(--text-dim)", filled: false, text: "Connecting…" };
  const { state, text } = machineActivity(machine);
  return { color: activityDefinition(state).color, filled: true, text };
}

interface Props {
  machines: HubMachine[];
  currentId: string | null;
  live: boolean;
  onSelect: (machineId: string) => void;
  onAdd: () => void;
  onManage: () => void;
  onSignOut: () => void;
}

/** The button at the left end of the bottom bar: the machine on screen, and a menu with all of them. */
export function MachineMenu({ machines, currentId, live, onSelect, onAdd, onManage, onSignOut }: Props) {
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
    <button type="button" ref={buttonRef} className="hub-machine-button" data-hint="Switch or manage machines" aria-haspopup="menu" aria-expanded={open} aria-label={`Machine: ${name}`} title={`${name}: show all machines`}
      onClick={() => setOpen((current) => !current)} onKeyDown={(event) => { if (!open && (event.key === "ArrowUp" || event.key === "ArrowDown")) { event.preventDefault(); setOpen(true); } }}>
      <Server size={13} aria-hidden="true" /><span>{name}</span><ChevronUp size={12} aria-hidden="true" />
    </button>
    {open && <div className="hub-machine-list project-rail-context" role="menu" aria-label="Machines" onKeyDown={onKeyDown}>
      {machines.map((machine) => {
        const { color, filled, text } = machineStatus(machine, live);
        return <button type="button" role="menuitem" key={machine.id} aria-current={machine.id === currentId || undefined} title={text} onClick={() => run(() => onSelect(machine.id))}>
          <span className="project-bottom-dot" aria-hidden="true" style={{ background: filled ? color : "transparent", borderColor: color }} />
          <span className="hub-machine-text"><strong><MachineMark id={machine.id} name={machine.name} />{machine.name}</strong><small>{text}</small></span>
        </button>;
      })}
      {machines.length > 0 && <div className="project-rail-context-separator" role="separator" />}
      <button type="button" role="menuitem" onClick={() => run(onAdd)}><Plus size={14} aria-hidden="true" />Add machine…</button>
      <button type="button" role="menuitem" onClick={() => run(onManage)}><Settings2 size={14} aria-hidden="true" />Manage machines…</button>
      <button type="button" role="menuitem" onClick={() => run(onSignOut)}><LogOut size={14} aria-hidden="true" />Sign out of the hub</button>
    </div>}
  </div>;
}
