"use client";

import { useProjectPress } from "@/hooks/useProjectPress";
import { formatRunDuration } from "@/lib/run-duration";
import "./BottomBarTabs.css";
import { pollHubTasks } from "@/lib/hub-task-poll";
import { projectTasks } from "@/lib/hub-read-client";
import type { HubRow } from "@/lib/hub-reader";
import { createPortal } from "react-dom";
import type { HubRecent } from "@/lib/hub-shell";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent } from "react";
import { Activity, CircleAlert, CircleX, Folder, ListChecks, GitBranch, Monitor, PanelBottom, X } from "lucide-react";
import { ProductStatusDot } from "./ProductStatus";
import { activityDefinition } from "./ActivityCenter";
import type { WorkspaceActivityState } from "@/lib/rail-activity";

const DRAG_TYPE = "application/x-pi-web-bottom-tab";

export interface BottomBarTab {
  key: string;
  label: string;
  /** Machine name, when the bar spans multiple computers. */
  prefix?: string;
  machineId?: string;
  projectRoot?: string;
  working?: number;
  failed?: number;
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
  changed ? `${changed} ${changed === 1 ? "file" : "files"} with uncommitted Git changes` : "",
  open || status ? "" : "Closed — click to reopen",
].filter(Boolean);

const taskLabels = { approval: "Waiting", working: "Running", failed: "Failed", completed: "Completed" };
const engines = { pi: "Pi", codex: "Codex", claude: "Claude", terminal: "Terminal" };

function TaskPreview({ tab, open }: { tab: BottomBarTab; open: (row: HubRow) => void }) {
  const { machineId, projectRoot, working, waiting, failed, state } = tab;
  const [rows, setRows] = useState<HubRow[] | null>();
  useEffect(() => {
    if (!machineId || !projectRoot) return;
    return pollHubTasks(async signal => {
      try {
        const result = await projectTasks(machineId, projectRoot, AbortSignal.any([signal, AbortSignal.timeout(8000)]));
        if (!signal.aborted) setRows(result.rows.slice(0, 3));
      } catch {
        if (!signal.aborted) setRows(null);
      }
    });
  }, [machineId, projectRoot, working, waiting, failed, state]);

  if (!rows?.length) return <div className="project-preview-empty">{rows === undefined ? "Loading tasks…"
    : !rows || working || waiting || failed ? "Task details unavailable" : "No tasks in the last 24h"}</div>;
  return <ul className="project-preview-tasks" aria-label="Recent tasks">{rows.map(row => {
    const time = row.updatedAt ? new Date(row.updatedAt) : null;
    const today = time?.toDateString() === new Date().toDateString();
    return <li key={row.kind + ":" + row.id}><button type="button" onClick={() => open(row)}>
      <span className="task-meta"><i style={{ background: activityDefinition(row.state ?? "idle").color }} />
        {row.state && taskLabels[row.state]} · {engines[row.kind]}
        {row.elapsedMs != null && " · " + formatRunDuration(row.elapsedMs)}
        {time && <time dateTime={time.toISOString()}>{time.toLocaleString("en-GB", {
          ...(!today && { month: "short", day: "numeric" }), hour: "2-digit", minute: "2-digit", hourCycle: "h23",
        })}</time>}
      </span>
      <span>{row.title}</span>
      {row.snippet && <small>{row.snippet}</small>}
    </button></li>;
  })}</ul>;
}

type Preview = { key: string; anchor: HTMLButtonElement; keyboard: boolean };
function ProjectPreview({ tab, shortcut, target, close, keep, leave, onConversation, onTasks }: {
  tab: BottomBarTab; shortcut: string; target: Preview; close: () => void; keep: () => void; leave: () => void;
} & Pick<Props, "onConversation" | "onTasks">) {
  const { state, prefix, label, working, waiting, failed, changed, open, status } = tab;
  const { color, label: stateText } = activityDefinition(state);
  const summary = status ?? (!open ? "Closed — select to reopen" : !working && !waiting && !failed ? stateText : null);
  const preview = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const panel = preview.current!;
    const anchor = target.anchor;
    const bar = anchor.closest("nav")!;
    const position = () => {
      const rect = anchor.getBoundingClientRect();
      const bounds = bar.getBoundingClientRect();
      if (!rect.width || rect.right <= bounds.left || rect.left >= bounds.right) return close();
      const top = bounds.top > panel.offsetHeight + 12 ? bounds.top : rect.top;
      panel.style.left = Math.max(8, Math.min(innerWidth - panel.offsetWidth - 8, rect.left + (rect.width - panel.offsetWidth) / 2)) + "px";
      panel.style.top = Math.max(8, top - panel.offsetHeight - 6) + "px";
    };
    position();
    if (target.keyboard) panel.focus({ preventScroll: true });
    const observer = new ResizeObserver(position);
    observer.observe(panel);
    observer.observe(bar);
    const outside = (event: Event) => { if (!panel.contains(event.target as Node) && !anchor.contains(event.target as Node)) close(); };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (panel.contains(document.activeElement)) anchor.focus({ preventScroll: true });
      close();
    };
    document.addEventListener("keydown", escape, true);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    bar.addEventListener("scroll", close);
    return () => {
      observer.disconnect();
      document.removeEventListener("keydown", escape, true);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
      bar.removeEventListener("scroll", close);
    };
  }, [target, close]);
  return createPortal(<div ref={preview} className="project-preview" role="dialog" aria-label={label + " overview"}
    tabIndex={-1} onPointerEnter={keep} onPointerLeave={event => {
      if (event.pointerType === "mouse" && !event.currentTarget.contains(document.activeElement)) leave();
    }}>
      <div className="project-preview-heading">
        <Folder size={17} aria-hidden="true" />
        <strong>{label}</strong>
        {prefix && <span><Monitor size={13} aria-hidden="true" />{prefix}</span>}
      </div>
      <div className="project-preview-path">{tab.projectRoot ?? tab.title}</div>
      {open && tab.machineId && tab.projectRoot && onConversation && <TaskPreview tab={tab} open={row => {
        close();
        onConversation({ ...row, machineId: tab.machineId! });
      }} />}
      {onTasks && open && <button className="project-preview-all" type="button" onClick={() => { close(); onTasks(tab); }}>
        <ListChecks size={14}/>View all project tasks
      </button>}
      <div className="project-preview-footer">
        <div className="project-preview-status">
          {summary ? <span><i style={{ background: open ? color : "var(--status-offline)" }} />{summary}</span> : <>
            {!!working && <span><Activity size={14} color="var(--status-running)" />{working} running</span>}
            {!!waiting && <span><CircleAlert size={14} color="var(--status-approval)" />{waiting} waiting for you</span>}
            {!!failed && <span><CircleX size={14} color="var(--status-failed)" />{failed} failed</span>}
          </>}
          {changed > 0 && <span><GitBranch size={13} color="var(--status-git-changes)" />{changed} changed {changed === 1 ? "file" : "files"}</span>}
        </div>
        {shortcut && <span className="project-preview-keys">{shortcut.split("+").map(key => <kbd key={key}>{key}</kbd>)}</span>}
      </div>
    </div>, document.body);
}

interface Props {
  onConversation?: (recent: HubRecent) => void;
  onTasks?: (tab: BottomBarTab) => void;
  tabs: BottomBarTab[];
  activeKey: string | null;
  onSelect: (key: string) => void;
  onRemove: (key: string) => void;
  onMove: (sourceKey: string, targetKey: string, position: "before" | "after") => void;
}

/** The tabs of a bottom bar, scrolling horizontally in the unified Hub. Their list and what is active belong to whoever shows them. */
export function BottomBarTabs({ tabs, activeKey, onSelect, onRemove, onMove, onConversation, onTasks }: Props) {
  const projectPress = useProjectPress();
  const [target, setTarget] = useState<Preview | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const keep = useCallback(() => clearTimeout(timer.current), []);
  const close = useCallback(() => { keep(); setTarget(null); }, [keep]);
  const leave = () => { keep(); timer.current = window.setTimeout(close, 240); };
  useEffect(() => keep, [keep]);
  const bar = useRef<HTMLElement>(null);
  useEffect(() => {
    const nav = bar.current!;
    if (!onTasks) return;
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.deltaX || !event.deltaY || nav.scrollWidth <= nav.clientWidth) return;
      event.preventDefault();
      nav.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : 1);
    };
    nav.addEventListener("wheel", wheel, { passive: false });
    return () => nav.removeEventListener("wheel", wheel);
  }, [onTasks]);
  const scrollable = !!onTasks;
  useLayoutEffect(() => {
    if (scrollable) bar.current?.querySelector(".is-active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeKey, scrollable]);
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
    <nav ref={bar} className="project-bottom-bar" aria-label="Pinned projects">
      {tabs.map((tab, index) => {
        const { key, label, prefix, title, state, waiting, changed, open, dimmed } = tab;
        const active = key === activeKey;
        const name = prefix ? `${prefix} · ${label}` : label;
        const { color } = activityDefinition(state);
        const statusDot = <span className="project-bottom-dot" aria-hidden="true"
          style={{ background: open ? color : "transparent", borderColor: open ? color : "var(--text-dim)" }} />;
        const [stateText, ...others] = bottomBarTabDetails(tab);
        const shortcut = index < 9 ? `Ctrl+Alt+${index + 1}` : "";
        const details = [stateText, shortcut, ...others].filter(Boolean).join(" · ");
        return <div
          key={key}
          className={`project-bottom-tab${active ? " is-active" : ""}${draggedKey === key ? " is-dragging" : ""}${drop?.key === key ? ` is-drop-${drop.position}` : ""}`}
          draggable
          onContextMenu={(event) => { event.preventDefault(); close(); setMenu({ key, x: event.clientX, y: event.clientY }); }}
          onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); onRemove(key); } }}
          onDragStart={(event) => { close(); event.dataTransfer.setData(DRAG_TYPE, key); event.dataTransfer.effectAllowed = "move"; setDraggedKey(key); }}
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
          <button type="button" className="project-bottom-select" data-hint="" aria-current={active ? "page" : undefined} aria-label={`${name}. ${details}`} title={target?.key === key ? undefined : `${title}\n${details}`}
            aria-expanded={target?.key === key} aria-haspopup="dialog"
            onPointerEnter={event => {
              if (event.pointerType !== "mouse" || event.buttons || menu) return;
              const anchor = event.currentTarget;
              keep();
              if (target?.key === key) return;
              setTarget(null);
              timer.current = window.setTimeout(() => setTarget({ key, anchor, keyboard: false }), 350);
            }}
            onPointerLeave={event => { if (event.pointerType === "mouse") leave(); }}
            {...projectPress(anchor => setTarget({ key, anchor, keyboard: false }), close)}
            onKeyDown={event => {
              if (event.key !== "ArrowUp") return;
              event.preventDefault();
              keep();
              setTarget({ key, anchor: event.currentTarget, keyboard: true });
            }}
            onClick={() => { close(); onSelect(key); }}>
            {prefix
              ? <span className="project-bottom-prefix"><Monitor size={12} aria-hidden="true" /><span>{prefix}</span></span>
              : statusDot}
            <span className="project-bottom-label" style={dimmed ? { opacity: .6 } : undefined}>{label}</span>
            {prefix && !(state === "approval" && waiting > 0) && statusDot}
            {waiting > 0 && <span className="project-bottom-waiting" aria-hidden="true" style={{ background: activityDefinition("approval").color }}>{Math.min(99, waiting)}</span>}
            {changed > 0 && (prefix
              ? <GitBranch className="project-bottom-git" size={12} aria-hidden="true" />
              : <ProductStatusDot status="git-changes" size={6} title={`${changed} files with uncommitted Git changes`} />)}
            {!prefix && <kbd className="project-bottom-key" aria-hidden="true">{index < 9 ? index + 1 : ""}</kbd>}
          </button>
          {target?.key === key && <ProjectPreview tab={tab} shortcut={shortcut} target={target}
            keep={keep} close={close} leave={leave} onConversation={onConversation} onTasks={onTasks} />}
          <button type="button" className="project-bottom-remove" aria-label={`Remove ${name} from bottom bar`} title="Remove from bottom bar" onClick={() => onRemove(key)}><X size={11} /></button>
        </div>;
      })}
    </nav>
    {menu && <div className="project-bottom-bar-menu project-rail-context" role="menu" aria-label="Bottom bar tab actions" style={{ left: Math.max(8, Math.min(menu.x, window.innerWidth - 204)), top: Math.max(8, Math.min(menu.y - (onTasks ? 84 : 44), window.innerHeight - (onTasks ? 92 : 52))) }}>
      {onTasks && <button type="button" role="menuitem" onClick={() => {
        const tab = tabs.find(item => item.key === menu.key);
        setMenu(null);
        if (tab) onTasks(tab);
      }}><ListChecks size={14} />View project tasks</button>}
      <button type="button" role="menuitem" onClick={() => { onRemove(menu.key); setMenu(null); }}><PanelBottom size={14} />Remove from bottom bar</button>
    </div>}
  </>;
}
