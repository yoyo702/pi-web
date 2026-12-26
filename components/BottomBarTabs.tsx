"use client";

import { MachineMark } from "@/components/ChatSync";
import { useEffect, useState, type DragEvent } from "react";
import { PanelBottom, X } from "lucide-react";
import { ProductStatusDot } from "./ProductStatus";
import { activityDefinition } from "./ActivityCenter";
import type { WorkspaceActivityState } from "@/lib/rail-activity";

const DRAG_TYPE = "application/x-pi-web-bottom-tab";

export interface BottomBarTab {
  key: string;
  label: string;
  /** Shown dimmed before the label, such as the machine's name. */
  prefix?: string;
  machineId?: string;
  /** First line of the tooltip. */
  title: string;
  state: WorkspaceActivityState;
  waiting: number;
  changed: number;
  /** Whether `state` describes the project as it is now: a filled or a hollow dot. */
  open: boolean;
  dimmed: boolean;
  /** Said instead of the state, such as why there is none. */
  status?: string;
}

/** What a tab shows with its dot, count and colours, in words. */
export const bottomBarTabDetails = ({ state, waiting, changed, open, status }: BottomBarTab): string[] => [
  status ?? activityDefinition(state).label,
  waiting ? `${waiting} waiting for you` : "",
  changed ? `${changed} files with uncommitted Git changes` : "",
  open || status ? "" : "Closed — click to reopen",
].filter(Boolean);

interface Props {
  tabs: BottomBarTab[];
  activeKey: string | null;
  onSelect: (key: string) => void;
  onRemove: (key: string) => void;
  onMove: (sourceKey: string, targetKey: string, position: "before" | "after") => void;
}

/** The tabs of a bottom bar, wrapping onto more rows when needed. Their list and what is active belong to whoever shows them. */
export function BottomBarTabs({ tabs, activeKey, onSelect, onRemove, onMove }: Props) {
  const [draggedKey, setDraggedKey] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ key: string; position: "before" | "after" } | null>(null);
  const [menu, setMenu] = useState<{ key: string; x: number; y: number } | null>(null);

  useEffect(() => {
    if (!menu) return;
    const close = (event?: Event) => { if (event?.target instanceof Element && event.target.closest(".project-bottom-bar-menu")) return; setMenu(null); };
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === "Escape") setMenu(null); };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", closeOnEscape);
    window.addEventListener("blur", close);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", closeOnEscape); window.removeEventListener("blur", close); };
  }, [menu]);

  /** Where a tab dropped here would go. On entering too: Safari then sends no `dragover` before the pointer moves on. */
  const followDrag = (key: string) => (event: DragEvent<HTMLElement>) => {
    if (!draggedKey || !event.dataTransfer.types.includes(DRAG_TYPE)) return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    const position = event.clientX < rect.left + rect.width / 2 ? "before" : "after";
    setDrop((current) => current?.key === key && current.position === position ? current : { key, position });
  };

  return <>
    <nav className="project-bottom-bar" aria-label="Pinned projects">
      {tabs.map((tab, index) => {
        const { key, label, prefix, title, state, waiting, changed, open, dimmed } = tab;
        const active = key === activeKey;
        const name = prefix ? `${prefix} · ${label}` : label;
        const { color } = activityDefinition(state);
        const [stateText, ...others] = bottomBarTabDetails(tab);
        const details = [stateText, ...(index < 9 ? [`Ctrl+Alt+${index + 1}`] : []), ...others].join(" · ");
        return <div
          key={key}
          className={`project-bottom-tab${active ? " is-active" : ""}${draggedKey === key ? " is-dragging" : ""}${drop?.key === key ? ` is-drop-${drop.position}` : ""}`}
          draggable
          onContextMenu={(event) => { event.preventDefault(); setMenu({ key, x: event.clientX, y: event.clientY }); }}
          onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); onRemove(key); } }}
          onDragStart={(event) => { event.dataTransfer.setData(DRAG_TYPE, key); event.dataTransfer.effectAllowed = "move"; setDraggedKey(key); }}
          onDragEnd={() => { setDraggedKey(null); setDrop(null); }}
          onDragEnter={followDrag(key)}
          onDragOver={followDrag(key)}
          onDragLeave={(event) => {
            // By position: this also comes when the pointer goes to another part of the tab, and Safari does not say where to.
            const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
            const isInside = event.clientX >= left && event.clientX < right && event.clientY >= top && event.clientY < bottom;
            if (!isInside) setDrop((current) => current?.key === key ? null : current);
          }}
          onDrop={(event) => {
            event.preventDefault();
            const sourceKey = event.dataTransfer.getData(DRAG_TYPE);
            if (sourceKey && drop) onMove(sourceKey, key, drop.position);
            setDraggedKey(null); setDrop(null);
          }}
        >
          <button type="button" className="project-bottom-select" aria-current={active ? "page" : undefined} aria-label={`${name}. ${details}`} title={`${title}\n${details}`} onClick={() => onSelect(key)}>
            <span className="project-bottom-dot" aria-hidden="true" style={{ background: open ? color : "transparent", borderColor: open ? color : "var(--text-dim)" }} />
            {prefix && <span className="project-bottom-prefix"><MachineMark id={tab.machineId} name={prefix} /><span>{prefix}</span> · </span>}
            <span className="project-bottom-label" style={dimmed ? { opacity: .6 } : undefined}>{label}</span>
            {waiting > 0 && <span className="project-bottom-waiting" aria-hidden="true" style={{ background: activityDefinition("approval").color }}>{Math.min(99, waiting)}</span>}
            {changed > 0 && <ProductStatusDot status="git-changes" size={6} title={`${changed} files with uncommitted Git changes`} />}
            <kbd className="project-bottom-key" aria-hidden="true" title={index < 9 ? `Ctrl+Alt+${index + 1}` : undefined}>{index < 9 ? index + 1 : ""}</kbd>
          </button>
          <button type="button" className="project-bottom-remove" aria-label={`Remove ${name} from bottom bar`} title="Remove from bottom bar" onClick={() => onRemove(key)}><X size={11} /></button>
        </div>;
      })}
    </nav>
    {menu && <div className="project-bottom-bar-menu project-rail-context" role="menu" aria-label="Bottom bar tab actions" style={{ left: Math.max(8, Math.min(menu.x, window.innerWidth - 204)), top: Math.max(8, Math.min(menu.y - 44, window.innerHeight - 52)) }}>
      <button type="button" role="menuitem" onClick={() => { onRemove(menu.key); setMenu(null); }}><PanelBottom size={14} />Remove from bottom bar</button>
    </div>}
  </>;
}
