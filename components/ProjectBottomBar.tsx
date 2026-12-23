"use client";

import { useEffect, useState } from "react";
import { hasVisibleModal } from "@/lib/escape-abort";
import { PanelBottom, X } from "lucide-react";
import { ProductStatusDot } from "./ProductStatus";
import { activityDefinition } from "./ActivityCenter";
import { bottomBarWorkspace, type BottomBarEntry } from "@/lib/bottom-bar";
import type { ProjectWorkspace } from "@/lib/project-workspaces";
import type { WorkspaceActivity } from "@/lib/rail-activity";
import type { ProjectGitStatus } from "@/hooks/useProjectGitStatus";

const DRAG_TYPE = "application/x-pi-web-bottom-tab";

interface Props {
  entries: BottomBarEntry[];
  workspaces: ProjectWorkspace[];
  activeId: string | null;
  statusById: Record<string, ProjectGitStatus>;
  activityById: Record<string, WorkspaceActivity>;
  /** Opens the project (reopening it first when it was closed or archived). */
  onSelect: (workspace: ProjectWorkspace) => void | Promise<void>;
  onRemove: (id: string) => void;
  onMove: (sourceId: string, targetId: string, position: "before" | "after") => void;
}

/** Projects the user keeps in reach, above every rail group and pin: one tab each, wrapping onto more rows when needed. */
export function ProjectBottomBar({ entries, workspaces, activeId, statusById, activityById, onSelect, onRemove, onMove }: Props) {
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ id: string; position: "before" | "after" } | null>(null);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  // The switch validates the folder and re-renders the whole app first; highlight the clicked tab at once instead of ~150 ms later.
  const [pendingId, setPendingId] = useState<string | null>(null);
  // Cleared when the switch settles (done, refused or cancelled), when the active project changes elsewhere, or after 3 s.
  useEffect(() => { setPendingId(null); }, [activeId]);
  useEffect(() => {
    if (!pendingId) return;
    const timer = window.setTimeout(() => setPendingId(null), 3000);
    return () => window.clearTimeout(timer);
  }, [pendingId]);

  // Ctrl+Alt+1…9 (Option on a Mac keyboard). ⌘1…9 already selects by rail order, plain Option+digit types symbols and is sent to terminals as Esc+key. event.code, since Option changes event.key on macOS.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.getModifierState("AltGraph")) return;
      if (!event.altKey || !event.ctrlKey || event.metaKey || event.shiftKey || hasVisibleModal(document)) return;
      const match = /^Digit([1-9])$/.exec(event.code);
      if (!match) return;
      const entry = entries[Number(match[1]) - 1];
      if (!entry) return;
      event.preventDefault();
      onSelect(bottomBarWorkspace(entry, workspaces).workspace);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [entries, workspaces, onSelect]);

  useEffect(() => {
    if (!menu) return;
    const close = (event?: Event) => { if (event?.target instanceof Element && event.target.closest(".project-bottom-bar-menu")) return; setMenu(null); };
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === "Escape") setMenu(null); };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", closeOnEscape);
    window.addEventListener("blur", close);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", closeOnEscape); window.removeEventListener("blur", close); };
  }, [menu]);

  if (!entries.length) return null;
  return <>
    <nav className="project-bottom-bar" aria-label="Pinned projects">
      {entries.map((entry, index) => {
        const { workspace, open } = bottomBarWorkspace(entry, workspaces);
        const active = pendingId ? entry.id === pendingId : open && entry.id === activeId;
        const activity = open ? activityById[entry.id] : undefined;
        const changed = open ? statusById[entry.id]?.changedFiles ?? 0 : 0;
        const waiting = activity?.approval ?? 0;
        const state = activity?.state ?? "idle";
        const { color, label: stateLabel } = activityDefinition(state);
        const details = [stateLabel, index < 9 ? `Ctrl+Alt+${index + 1}` : "", waiting ? `${waiting} waiting for you` : "", changed ? `${changed} files with uncommitted Git changes` : "", open ? "" : "Closed — click to reopen"].filter(Boolean).join(" · ");
        return <div
          key={entry.id}
          className={`project-bottom-tab${active ? " is-active" : ""}${draggedId === entry.id ? " is-dragging" : ""}${drop?.id === entry.id ? ` is-drop-${drop.position}` : ""}`}
          draggable
          onContextMenu={(event) => { event.preventDefault(); setMenu({ id: entry.id, x: event.clientX, y: event.clientY }); }}
          onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); onRemove(entry.id); } }}
          onDragStart={(event) => { event.dataTransfer.setData(DRAG_TYPE, entry.id); event.dataTransfer.effectAllowed = "move"; setDraggedId(entry.id); }}
          onDragEnd={() => { setDraggedId(null); setDrop(null); }}
          onDragOver={(event) => {
            if (!draggedId || !event.dataTransfer.types.includes(DRAG_TYPE)) return;
            event.preventDefault();
            const rect = event.currentTarget.getBoundingClientRect();
            const position = event.clientX < rect.left + rect.width / 2 ? "before" : "after";
            setDrop((current) => current?.id === entry.id && current.position === position ? current : { id: entry.id, position });
          }}
          onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDrop((current) => current?.id === entry.id ? null : current); }}
          onDrop={(event) => {
            event.preventDefault();
            const sourceId = event.dataTransfer.getData(DRAG_TYPE);
            if (sourceId && drop) onMove(sourceId, entry.id, drop.position);
            setDraggedId(null); setDrop(null);
          }}
        >
          <button type="button" className="project-bottom-select" aria-current={active ? "page" : undefined} aria-label={`${workspace.label}. ${details}`} title={`${workspace.projectRoot}\n${details}`} onClick={() => { setPendingId(entry.id); void Promise.resolve(onSelect(workspace)).finally(() => setPendingId(null)); }}>
            <span className="project-bottom-dot" aria-hidden="true" style={{ background: open ? color : "transparent", borderColor: open ? color : "var(--text-dim)" }} />
            <span className="project-bottom-label" style={open ? undefined : { opacity: .6 }}>{workspace.label}</span>
            {waiting > 0 && <span className="project-bottom-waiting" aria-hidden="true" style={{ background: activityDefinition("approval").color }}>{Math.min(99, waiting)}</span>}
            {changed > 0 && <ProductStatusDot status="git-changes" size={6} title={`${changed} files with uncommitted Git changes`} />}
            <kbd className="project-bottom-key" aria-hidden="true" title={index < 9 ? `Ctrl+Alt+${index + 1}` : undefined}>{index < 9 ? index + 1 : ""}</kbd>
          </button>
          <button type="button" className="project-bottom-remove" aria-label={`Remove ${workspace.label} from bottom bar`} title="Remove from bottom bar" onClick={() => onRemove(entry.id)}><X size={11} /></button>
        </div>;
      })}
    </nav>
    {menu && <div className="project-bottom-bar-menu project-rail-context" role="menu" aria-label="Bottom bar tab actions" style={{ left: Math.max(8, Math.min(menu.x, window.innerWidth - 204)), top: Math.max(8, Math.min(menu.y - 44, window.innerHeight - 52)) }}>
      <button type="button" role="menuitem" onClick={() => { onRemove(menu.id); setMenu(null); }}><PanelBottom size={14} />Remove from bottom bar</button>
    </div>}
  </>;
}
