"use client";

import { Fragment, useState, type DragEvent } from "react";
import { formatMessage } from "@/lib/ui-messages";
import { useUiLanguage } from "@/hooks/useUiLanguage";
import { Bot as BotIcon, Pin, ChevronDown, Plus, Settings } from "lucide-react";
import type { WorkspaceActivityState } from "@/lib/rail-activity";
import type { BotAvatar as Avatar } from "@/lib/bot-types";
import { ProductStatusDot } from "../ProductStatus";
import { BotAvatar } from "./BotAvatar";

export interface BotRow {
  pinned?:boolean; archived?:boolean; group?:string;
  key: string;
  name: string;
  avatar: Avatar;
  /** What it is doing (botStatus). */
  text: string;
  state: WorkspaceActivityState;
  active: boolean;
  /** In the Hub, where several machines have Bots. */
  machine?: string;
}

/** Bots have a place of their own above the projects: they are neither projects nor members of project groups. */
/** Archived Bots are folded away at the end, like archived chats. */
const ARCHIVED = "\u0001archived";
export function BotSection({ rows, ready, folded, onFold, onOpen, onNew, onSettings, onMove }: {
  rows: BotRow[];
  /** Whether `rows` is known: then none at all is an invitation to make one. */
  ready: boolean;
  folded: boolean;
  onFold(folded: boolean): void;
  onOpen(key: string): void;
  onNew(): void;
  /** Left out in the Hub, where a Bot's settings are those of its machine. */
  onSettings?(key: string): void;
  /** Puts one beside another. Left out where the order is not this page's. */
  onMove?(key: string, target: string, position: "before" | "after"): void;
}) {
  const ui=useUiLanguage().messages.botSettings;
  const [dragged, setDragged] = useState<string | null>(null), [drop, setDrop] = useState<{ key: string; position: "before" | "after" } | null>(null);
  const end = () => { setDragged(null); setDrop(null); };
  const half = (event: DragEvent<HTMLElement>) => { const { top, height } = event.currentTarget.getBoundingClientRect(); return event.clientY < top + height / 2 ? "before" as const : "after" as const; };
  const drag = (key: string) => onMove && {
    draggable: true,
    onDragStart: (event: DragEvent<HTMLElement>) => { event.stopPropagation(); event.dataTransfer.setData("application/x-tianforge-bot", key); event.dataTransfer.effectAllowed = "move"; setDragged(key); },
    onDragEnd: end,
    onDragOver: (event: DragEvent<HTMLElement>) => { if (!dragged) return; event.preventDefault(); event.stopPropagation(); const position = half(event); if (dragged === key) setDrop(null); else if (drop?.key !== key || drop.position !== position) setDrop({ key, position }); },
    onDrop: (event: DragEvent<HTMLElement>) => { if (!dragged) return; event.preventDefault(); event.stopPropagation(); if (dragged !== key) onMove(dragged, key, half(event)); end(); },
  };
  const d=useUiLanguage().messages.botDesk;
  const [hidden,collapse]=useState<string[]>([ARCHIVED]);
  const groups=new Map<string,BotRow[]>();
  for(const row of rows) {
    const key=row.archived?ARCHIVED:row.pinned?"":row.group||" ";
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key)!.push(row);
  }
  // Pinned first, then the groups and the ungrouped ones, and archived ones last.
  const grouped=[...groups].sort(([a],[b])=>a===ARCHIVED?1:b===ARCHIVED?-1:a===""?-1:b===""?1:a===" "?1:b===" "?-1:0);
  if (!rows.length && !ready) return null;
  return <section className="project-rail-group bot-section" aria-label="Bots">
    <div className={`project-group-heading${rows.some((row) => row.active) ? " has-active-project" : ""}`}>
      <button type="button" className="project-group-toggle" aria-expanded={!folded} aria-label={`${folded ? ui.expand : ui.collapse} Bots`} title="Bots" onClick={() => onFold(!folded)}>
        <ChevronDown size={12} className={folded ? "is-folded" : ""} /><BotIcon size={13} /><span className="project-group-name">Bots</span><span className="project-group-short">BOT</span><small>{rows.length}</small>
        {folded && rows.some((row) => row.state === "approval") && <ProductStatusDot status="approval" size={6} />}
      </button>
      {rows.length > 0 && <button type="button" className="project-group-edit" aria-label={ui.newBot} title={ui.newBot} onClick={onNew}><Plus size={12} /></button>}
    </div>
    {!folded && !rows.length && <div className="project-rail-tab">
      <button type="button" className="project-rail-select" aria-label={ui.newBot} title={ui.newBot} onClick={onNew}>
        <span className="project-rail-icon" aria-hidden="true"><Plus size={14} /></span>
        <span className="project-rail-copy"><strong>{ui.newBot}</strong><small><span className="project-rail-branch">{ui.hands}</span></small></span>
      </button>
    </div>}
    {!folded && grouped.map(([group,list])=><Fragment key={group}>
      {(group!==" " || grouped.length>1) && <button className="bot-rail-fold" type="button" aria-expanded={!hidden.includes(group)}
        onClick={()=>collapse(hidden.includes(group)?hidden.filter(x=>x!==group):[...hidden,group])}>
        {group===""?<Pin size={12}/>:<ChevronDown size={12}/>} {group===""?d.pinned:group===" "?d.others:group===ARCHIVED?d.archivedBots:group} · {list.length}
      </button>}
      {!hidden.includes(group) && list.map((row) => <div key={row.key} className={`project-rail-tab${row.active ? " is-active" : ""}${dragged === row.key ? " is-dragging" : ""}${drop?.key === row.key ? ` is-drop-${drop.position}` : ""}`} data-state={row.state} {...drag(row.key)}>
      <button type="button" className="project-rail-select" aria-current={row.active ? "page" : undefined} aria-label={`${row.machine ? `${row.machine} · ` : ""}${row.name}. ${row.text}`} title={`${row.name}\n${row.text}`} onClick={() => onOpen(row.key)}>
        <BotAvatar bot={row} size={26} state={row.state} />
        <span className="project-rail-copy"><strong>{row.name}</strong><small><span className="project-rail-branch">{row.machine ? `${row.machine} · ` : ""}{row.text}</span></small></span>
      </button>
      {onSettings && <button type="button" className="project-rail-close" aria-label={formatMessage(d.settingsOf, { name: row.name })} title={ui.settings} onClick={() => onSettings(row.key)}><Settings size={13} /></button>}
    </div>)}
    </Fragment>)}
  </section>;
}
