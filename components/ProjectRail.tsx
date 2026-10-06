"use client";

import { Fragment, useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { Activity, Archive, ArchiveRestore, Bell, ChevronDown, Clipboard, FolderOpen, FolderPlus, GitBranch, PanelLeftClose, PanelLeftOpen, Pencil, Pin, PinOff, Search, Settings, Star, TerminalSquare, X } from "lucide-react";
import { ProductStatusDot } from "./ProductStatus";
import { DirectoryPicker } from "./DirectoryPicker";
import { ActivityItemButton, activityDefinition } from "./ActivityCenter";
import type { ProjectWorkspace } from "@/lib/project-workspaces";
import { GIT_OVERVIEW_MAX_PROJECTS, type GitOverviewEntry } from "@/lib/git-overview-summary";
import { getProductStatus } from "@/lib/product-status";
import { activityTarget, type ActivityTarget, type ClosedProjectActivity, type RailActivityItem, type WorkspaceActivity } from "@/lib/rail-activity";
import { activitySummary, activityTotals, workspaceCloseWarning } from "@/lib/activity-center";
import { useWorkspaceStatusSelector } from "@/hooks/useWorkspaceStatus";
import { useArchivedProjects } from "@/hooks/useArchivedProjects";
import { toggleFavoriteProject, useFavoriteProjects } from "@/hooks/useFavoriteProjects";
import { FAVORITE_COLOR } from "./FavoriteButton";
import { FavoriteGroupButton, FavoriteGroupHeading } from "./FavoriteGroups";
import { groupFavorites } from "@/lib/favorite-groups";

interface ProjectStatus {
  branch: string | null;
  changedFiles: number;
}

interface Props {
  workspaces: ProjectWorkspace[];
  gitRefreshKey?: number;
  activeId: string | null;
  onSelect: (workspace: ProjectWorkspace) => void;
  onAdd: (path: string) => void | Promise<void>;
  onClose: (workspace: ProjectWorkspace) => void;
  /** Closes the project and archives it; false when the user kept it open. */
  onArchive: (workspace: ProjectWorkspace) => boolean;
  /** Reopens a closed or archived project (archived ones are restored). */
  onRestore: (workspace: ProjectWorkspace) => void;
  onReorder: (sourceId: string, targetId: string) => void;
  onOpenTerminal: (workspace: ProjectWorkspace) => void;
  onRename: (workspace: ProjectWorkspace, label: string) => void;
  onTogglePinned: (workspace: ProjectWorkspace) => void;
  onOpenSettings: () => void;
  /** From useWorkspaceActivity (shared with the activity center). */
  activityById: Record<string, WorkspaceActivity>;
  /** Projects not in the rail with something running; their approvals badge the bell too. */
  closedProjects?: ClosedProjectActivity[];
  runningByCwd: Record<string, number>;
  /** Called when a workspace's activity popover opens (refreshes Pi item labels). */
  onActivityListOpen: () => void;
  /** Opens the activity center (the bell). */
  onOpenActivityCenter: () => void;
  /** Opens one activity item (session, terminal, Codex or Claude chat), switching workspace first when needed. */
  onOpenActivityItem: (workspace: ProjectWorkspace, target: ActivityTarget) => void;
  /** True while a mobile overlay (the sidebar drawer) is open; hides the mobile switcher so it can't cover the drawer's controls. */
  hideMobileSwitcher?: boolean;
}

type ProjectTab = "all" | "favorites" | "archived";

/** All / Favorites / Archived, above project search and in the mobile switcher. */
function ProjectTabs({ tab, counts, onChange, className = "" }: { tab: ProjectTab; counts: Record<ProjectTab, number>; onChange: (tab: ProjectTab) => void; className?: string }) {
  const labels: Record<ProjectTab, string> = { all: "All", favorites: "Favorites", archived: "Archived" };
  return <div role="tablist" aria-label="Project filter" className={`project-tabs ${className}`}>
    {(Object.keys(labels) as ProjectTab[]).map((key) => <button key={key} type="button" role="tab" aria-selected={tab === key} onClick={() => onChange(key)}>{labels[key]}<small>{counts[key]}</small></button>)}
  </div>;
}

function initials(label: string): string {
  const parts = label.split(/[\s_-]+/).filter(Boolean);
  return (parts.length > 1 ? `${parts[0][0]}${parts[1][0]}` : label.slice(0, 2)).toUpperCase();
}

const contextMenuButtonStyle: CSSProperties = { minHeight: 32, display: "flex", alignItems: "center", gap: 9, padding: "0 9px", border: 0, borderRadius: 5, background: "transparent", color: "var(--text)", cursor: "pointer", font: "12px/1.2 inherit", textAlign: "left" };

export function ProjectRail({ workspaces, gitRefreshKey, activeId, onSelect, onAdd, onClose, onArchive, onRestore, onReorder, onOpenTerminal, onRename, onTogglePinned, onOpenSettings, activityById, closedProjects, runningByCwd, onActivityListOpen, onOpenActivityCenter, onOpenActivityItem, hideMobileSwitcher = false }: Props) {
  const unreadCount = useWorkspaceStatusSelector((snapshot) => snapshot.unreadNotifications);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerBusy, setPickerBusy] = useState(false);
  const [pickerError, setPickerError] = useState<string | null>(null);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [statusById, setStatusById] = useState<Record<string, ProjectStatus>>({});
  const [contextMenu, setContextMenu] = useState<{ workspace: ProjectWorkspace; x: number; y: number } | null>(null);
  const [renameTarget, setRenameTarget] = useState<ProjectWorkspace | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [projectSearchOpen, setProjectSearchOpen] = useState(false);
  const [projectQuery, setProjectQuery] = useState("");
  const [projectSearchIndex, setProjectSearchIndex] = useState(0);
  const [projectTab, setProjectTab] = useState<ProjectTab>("all");
  const [mobileTab, setMobileTab] = useState<ProjectTab>("all");
  const [recentlyClosed, setRecentlyClosed] = useState<ProjectWorkspace | null>(null);
  const [recentlyClosedArchived, setRecentlyClosedArchived] = useState(false);
  const archivedProjects = useArchivedProjects();
  const favoriteProjects = useFavoriteProjects();
  const [activityMenu, setActivityMenu] = useState<{ workspace: ProjectWorkspace; x: number; y: number } | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const mobileRef = useRef<HTMLDivElement>(null);
  const openProjectSearch = () => {
    setProjectQuery("");
    setProjectSearchIndex(0);
    setProjectTab("all");
    setProjectSearchOpen(true);
  };
  useEffect(() => {
    setCollapsed(localStorage.getItem("pi-web:project-rail-collapsed") === "true");
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "o") {
        event.preventDefault();
        setPickerOpen(true);
      } else if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "p") {
        event.preventDefault();
        openProjectSearch();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
  useEffect(() => {
    const editable = (target: EventTarget | null) => target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || editable(event.target)) return;
      let target: ProjectWorkspace | undefined;
      if (!event.shiftKey && /^[1-9]$/.test(event.key)) {
        const index = Number(event.key) === 9 ? workspaces.length - 1 : Number(event.key) - 1;
        target = workspaces[index];
      } else if (event.shiftKey && (event.key === "[" || event.key === "]")) {
        const current = Math.max(0, workspaces.findIndex((workspace) => workspace.id === activeId));
        const direction = event.key === "]" ? 1 : -1;
        target = workspaces[(current + direction + workspaces.length) % workspaces.length];
      }
      if (!target) return;
      event.preventDefault();
      onSelect(target);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [activeId, onSelect, workspaces]);
  const toggleCollapsed = () => {
    setCollapsed((current) => {
      const next = !current;
      try { localStorage.setItem("pi-web:project-rail-collapsed", String(next)); } catch { /* storage may be unavailable */ }
      return next;
    });
  };
  useEffect(() => {
    if (hideMobileSwitcher) setMobileOpen(false);
  }, [hideMobileSwitcher]);
  useEffect(() => {
    if (!mobileOpen) return;
    // A favorite's group menu floats outside the switcher.
    const close = (event: PointerEvent) => { if (!mobileRef.current?.contains(event.target as Node) && !(event.target as Element).closest?.("[data-favorite-group-menu]")) setMobileOpen(false); };
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === "Escape") setMobileOpen(false); };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", closeOnEscape);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", closeOnEscape); };
  }, [mobileOpen]);
  const activityMenuOpen = activityMenu !== null;
  useEffect(() => { if (activityMenuOpen) onActivityListOpen(); }, [activityMenuOpen, onActivityListOpen]);
  useEffect(() => {
    let cancelled = false;
    let refreshing = false;
    const refresh = async () => {
      if (refreshing) return;
      refreshing = true;
      try {
        // Saved projects need their grants restored after a server restart.
        const authorized = await Promise.all(workspaces.map(async (workspace) => {
          try {
            const response = await fetch("/api/cwd/validate", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ cwd: workspace.cwd }),
            });
            return response.ok ? workspace : null;
          } catch { return null; }
        }));
        const entries: [string, ProjectStatus][] = [];
        const granted = authorized.filter((workspace): workspace is ProjectWorkspace => workspace !== null);
        for (let offset = 0; offset < granted.length; offset += GIT_OVERVIEW_MAX_PROJECTS) {
          if (cancelled) return;
          const batch = granted.slice(offset, offset + GIT_OVERVIEW_MAX_PROJECTS);
          const response = await fetch("/api/git/overview?coalesce=rail", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ cwds: batch.map((workspace) => workspace.cwd) }),
            cache: "no-store",
          });
          if (!response.ok) continue;
          const data = await response.json() as { repositories?: GitOverviewEntry[] };
          batch.forEach((workspace, index) => {
            const status = data.repositories?.[index];
            if (status?.isGitRepository && !status.error) entries.push([workspace.id, {
              branch: status.branch,
              changedFiles: status.changed + status.untracked,
            }]);
          });
        }
        if (!cancelled) setStatusById(Object.fromEntries(entries));
      } catch { /* Keep the previous badges until the next refresh. */ }
      finally { refreshing = false; }
    };
    void refresh();
    return () => {
      cancelled = true;
    };
  }, [workspaces, gitRefreshKey]);
  useEffect(() => {
    if (!contextMenu) return;
    const close = (event?: PointerEvent) => {
      if (event?.target instanceof Element && event.target.closest(".project-rail-context")) return;
      setContextMenu(null);
    };
    const closeOnBlur = () => setContextMenu(null);
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === "Escape") setContextMenu(null); };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", closeOnEscape);
    window.addEventListener("blur", closeOnBlur);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", closeOnEscape); window.removeEventListener("blur", closeOnBlur); };
  }, [contextMenu]);
  useEffect(() => {
    if (!activityMenu) return;
    const close = (event: PointerEvent) => { if (!(event.target instanceof Element && event.target.closest(".project-activity-menu"))) setActivityMenu(null); };
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === "Escape") setActivityMenu(null); };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", closeOnEscape);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", closeOnEscape); };
  }, [activityMenu]);
  useEffect(() => {
    if (!recentlyClosed) return;
    const timer = window.setTimeout(() => setRecentlyClosed(null), 6000);
    return () => window.clearTimeout(timer);
  }, [recentlyClosed]);
  useEffect(() => {
    if (!recentlyClosed) return;
    const reopen = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.key.toLowerCase() !== "t") return;
      event.preventDefault();
      const workspace = recentlyClosed;
      setRecentlyClosed(null);
      onRestore(workspace);
    };
    document.addEventListener("keydown", reopen);
    return () => document.removeEventListener("keydown", reopen);
  }, [onRestore, recentlyClosed]);

  const closeWorkspace = (workspace: ProjectWorkspace) => {
    // Counted like the rail badges: the project root and its worktrees, every kind of run.
    const warning = workspaceCloseWarning(workspace.label, activityById[workspace.id]);
    if (warning && !window.confirm(warning)) return;
    onClose(workspace);
    setRecentlyClosed(workspace);
    setRecentlyClosedArchived(false);
  };

  const archiveWorkspace = (workspace: ProjectWorkspace) => {
    const warning = workspaceCloseWarning(workspace.label, activityById[workspace.id]);
    if (warning && !window.confirm(warning)) return;
    if (!onArchive(workspace)) return;
    setRecentlyClosed(workspace);
    setRecentlyClosedArchived(true);
  };

  const activeWorkspace = workspaces.find((workspace) => workspace.id === activeId) ?? null;
  const normalizedProjectQuery = projectQuery.trim().toLocaleLowerCase();
  // Archived projects, newest first; choosing one restores and opens it.
  const archivedWorkspaces = archivedProjects
    .filter((project) => !workspaces.some((workspace) => workspace.id === project.path))
    .map((project): ProjectWorkspace => ({ id: project.path, projectRoot: project.path, cwd: project.cwd, label: project.label, sessionId: null, lastActive: project.archivedAt }));
  // Starred projects, open or not (a closed one reopens when chosen): those in
  // no group first, then each group by name, newest first within each.
  const favoriteIds = new Set(favoriteProjects.map((project) => project.path));
  const favoriteGroupById = new Map(favoriteProjects.map((project) => [project.path, project.group]));
  const favoriteWorkspaces = groupFavorites(favoriteProjects, (project) => project.group).flatMap((section) => section.items).map((project): ProjectWorkspace => workspaces.find((workspace) => workspace.id === project.path)
    ?? { id: project.path, projectRoot: project.path, cwd: project.cwd, label: project.label, sessionId: null, lastActive: project.favoritedAt });
  const isOpen = (workspace: ProjectWorkspace) => workspaces.some((candidate) => candidate.id === workspace.id);
  const tabCounts: Record<ProjectTab, number> = { all: workspaces.length, favorites: favoriteWorkspaces.length, archived: archivedWorkspaces.length };
  const tabWorkspaces = (tab: ProjectTab) => tab === "archived" ? archivedWorkspaces : tab === "favorites" ? favoriteWorkspaces : workspaces;
  // Names, paths and (for open projects) branches match, within the chosen tab.
  const searchResults = tabWorkspaces(projectTab).filter((workspace) => !normalizedProjectQuery || `${workspace.label}\n${workspace.cwd}\n${statusById[workspace.id]?.branch ?? ""}`.toLocaleLowerCase().includes(normalizedProjectQuery));
  const chooseSearchedProject = (workspace: ProjectWorkspace | undefined) => {
    if (!workspace) return;
    setProjectSearchOpen(false);
    if (isOpen(workspace)) onSelect(workspace);
    else onRestore(workspace);
  };
  const favoriteButton = (workspace: ProjectWorkspace, props: { className?: string; style?: CSSProperties; size: number }) => {
    const starred = favoriteIds.has(workspace.id);
    return <button type="button" className={props.className} aria-pressed={starred} aria-label={`${starred ? "Remove" : "Add"} ${workspace.label} ${starred ? "from" : "to"} favorites`} title={starred ? "Remove from favorites" : "Add to favorites"} onClick={() => void toggleFavoriteProject(workspace)} style={props.style}><Star size={props.size} fill={starred ? "currentColor" : "none"} /></button>;
  };
  // In Favorites, a group's heading goes above its first project.
  const groupHeading = (list: ProjectWorkspace[], index: number, style: CSSProperties) => {
    const group = favoriteGroupById.get(list[index].id);
    if (!group || favoriteGroupById.get(list[index - 1]?.id) === group) return null;
    return <FavoriteGroupHeading key={`group:${group}`} group={group} count={list.filter((workspace) => favoriteGroupById.get(workspace.id) === group).length} style={style} />;
  };
  const groupButton = (workspace: ProjectWorkspace, style?: CSSProperties) => favoriteIds.has(workspace.id)
    ? <FavoriteGroupButton target={{ type: "project", path: workspace.id }} name={workspace.label} group={favoriteGroupById.get(workspace.id)} size={13} style={style} />
    : null;
  const emptyTabTexts: Record<ProjectTab, string> = { all: "No projects", favorites: "No favorite projects", archived: "No archived projects" };
  const emptyTabText = normalizedProjectQuery ? "No matching projects" : emptyTabTexts[projectTab];
  const openActivityItem = (workspace: ProjectWorkspace, item: RailActivityItem) => {
    setActivityMenu(null);
    onOpenActivityItem(workspace, activityTarget(item));
  };
  // The badge counts unread notifications; approvals waiting right now keep the approval color.
  const approvalCount = activityTotals(activityById, closedProjects).approval;
  const bellLabel = `Workspace activity${unreadCount ? ` · ${unreadCount} unread` : ""}${approvalCount ? ` · ${approvalCount} waiting` : ""}`;

  return <>
    <nav className={`project-rail${collapsed ? " is-collapsed" : ""}`} aria-label="Project workspaces">
      <div style={{ display: "flex", alignItems: "center", justifyContent: collapsed ? "center" : "space-between", flexShrink: 0 }}>
        {!collapsed && <span style={{ display: "flex", alignItems: "center", gap: 2 }}><button type="button" className="project-rail-collapse" aria-label="Search projects" title="Search projects (⌘⇧P)" onClick={openProjectSearch}><Search size={14} /></button><button type="button" className="project-rail-collapse" aria-label="Workspace activity" title={bellLabel} onClick={onOpenActivityCenter} style={{ position: "relative" }}><Bell size={14} />{(unreadCount > 0 || approvalCount > 0) && <span data-testid="activity-unread-badge" style={{ position: "absolute", top: 1, right: 1, minWidth: 12, height: 12, display: "grid", placeItems: "center", padding: "0 2px", borderRadius: 999, background: approvalCount > 0 ? getProductStatus("approval").color : "var(--accent)", color: "white", fontSize: 7, fontWeight: 800 }}>{unreadCount > 0 ? Math.min(99, unreadCount) : ""}</span>}</button><button type="button" className="project-rail-collapse" aria-label="Settings" title="Settings" onClick={onOpenSettings}><Settings size={14} /></button></span>}
        <button type="button" className="project-rail-collapse" aria-label={collapsed ? "Expand project bar" : "Collapse project bar"} title={collapsed ? "Expand project bar" : "Collapse project bar"} onClick={toggleCollapsed}>{collapsed ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}</button>
      </div>
      <div className="project-rail-list">
        {workspaces.map((workspace) => {
          const active = workspace.id === activeId;
          const projectStatus = statusById[workspace.id];
          const activity = activityById[workspace.id];
          const activityTotal = activity ? activity.working + activity.approval + activity.failed + activity.completed : 0;
          const summary = activity ? activitySummary(activity) : "";
          return <div key={workspace.id} className={`project-rail-tab${active ? " is-active" : ""}`} draggable onContextMenu={(event) => { event.preventDefault(); setContextMenu({ workspace, x: event.clientX, y: event.clientY }); }} onDragStart={() => setDraggedId(workspace.id)} onDragEnd={() => setDraggedId(null)} onDragOver={(event) => event.preventDefault()} onDrop={() => { if (draggedId && draggedId !== workspace.id) onReorder(draggedId, workspace.id); setDraggedId(null); }}>
            <button type="button" className="project-rail-select" aria-current={active ? "page" : undefined} title={`${workspace.projectRoot}${projectStatus?.changedFiles ? `\n${projectStatus.changedFiles} files with uncommitted Git changes` : ""}`} onClick={() => onSelect(workspace)}>
              <span className="project-rail-icon" aria-hidden="true">{initials(workspace.label)}</span>
              <span className="project-rail-copy"><strong style={{ display: "flex", alignItems: "center", gap: 4 }}>{workspace.pinned && <Pin size={9} aria-label="Pinned" />}{workspace.label}</strong><small><span className="project-rail-branch">{projectStatus?.branch || workspace.cwd}</span>{projectStatus?.changedFiles ? <span className="project-rail-git-status">{projectStatus.changedFiles} Git changes</span> : null}</small></span>
              {collapsed && projectStatus?.changedFiles ? <ProductStatusDot status="git-changes" size={6} title={`${projectStatus.changedFiles} files with uncommitted Git changes`} style={{ position: "absolute", right: 3, bottom: 4, boxShadow: "0 0 0 2px var(--bg-selected)" }} /> : null}
              {activity && activity.state !== "idle" && <span role="button" tabIndex={0} title={`${activityDefinition(activity.state).label}${summary ? ` · ${summary}` : ""}`} aria-label={`${activityDefinition(activity.state).label}${summary ? `: ${summary}` : ""}`} onClick={(event) => { event.stopPropagation(); setActivityMenu({ workspace, x: event.clientX, y: event.clientY }); }} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); event.stopPropagation(); const rect = event.currentTarget.getBoundingClientRect(); setActivityMenu({ workspace, x: rect.right, y: rect.bottom }); } }} style={{ position: "absolute", right: collapsed ? 3 : 29, top: collapsed ? 3 : "50%", minWidth: activityTotal > 1 ? 16 : 9, height: activityTotal > 1 ? 16 : 9, display: "grid", placeItems: "center", padding: activityTotal > 1 ? "0 4px" : 0, transform: collapsed ? "none" : "translateY(-50%)", border: "2px solid var(--bg-selected)", borderRadius: 999, boxSizing: "border-box", background: activityDefinition(activity.state).color, color: "white", fontSize: 8, fontWeight: 750, cursor: "pointer" }}>{activityTotal > 1 ? activityTotal : ""}</span>}
            </button>
            <button type="button" className="project-rail-close" aria-label={`Close ${workspace.label}`} title="Close project workspace" onClick={() => closeWorkspace(workspace)}><X size={13} /></button>
          </div>;
        })}
      </div>
      <button type="button" className="project-rail-add" aria-label="Open project" title="Open project (⌘⇧O)" onClick={() => { setPickerError(null); setPickerOpen(true); }}><FolderPlus size={16} /><span>Open project</span></button>
    </nav>
    {contextMenu && <div className="project-rail-context" role="menu" aria-label={`${contextMenu.workspace.label} actions`} style={{ position: "fixed", zIndex: 1200, width: 196, display: "grid", gap: 2, padding: 5, left: Math.max(8, Math.min(contextMenu.x, window.innerWidth - 204)), top: Math.max(8, Math.min(contextMenu.y, window.innerHeight - 306)), border: "1px solid var(--border)", borderRadius: 8, background: "var(--bg-panel)", boxShadow: "0 14px 38px rgba(0,0,0,.32)" }}>
      <button type="button" role="menuitem" style={contextMenuButtonStyle} onClick={() => { onSelect(contextMenu.workspace); setContextMenu(null); }}><FolderOpen size={14} />Open project</button>
      <button type="button" role="menuitem" style={contextMenuButtonStyle} onClick={() => { onOpenTerminal(contextMenu.workspace); setContextMenu(null); }}><TerminalSquare size={14} />New terminal</button>
      <button type="button" role="menuitem" style={contextMenuButtonStyle} onClick={() => { setRenameTarget(contextMenu.workspace); setRenameValue(contextMenu.workspace.label); setContextMenu(null); }}><Pencil size={14} />Rename</button>
      <button type="button" role="menuitem" style={contextMenuButtonStyle} onClick={() => { onTogglePinned(contextMenu.workspace); setContextMenu(null); }}>{contextMenu.workspace.pinned ? <PinOff size={14} /> : <Pin size={14} />}{contextMenu.workspace.pinned ? "Unpin project" : "Pin project"}</button>
      <button type="button" role="menuitem" style={contextMenuButtonStyle} onClick={() => { void toggleFavoriteProject(contextMenu.workspace); setContextMenu(null); }}><Star size={14} fill={favoriteIds.has(contextMenu.workspace.id) ? "currentColor" : "none"} />{favoriteIds.has(contextMenu.workspace.id) ? "Remove from favorites" : "Add to favorites"}</button>
      <button type="button" role="menuitem" style={contextMenuButtonStyle} onClick={() => { void navigator.clipboard.writeText(contextMenu.workspace.cwd).catch(() => undefined); setContextMenu(null); }}><Clipboard size={14} />Copy path</button>
      <div className="project-rail-context-separator" style={{ height: 1, margin: "3px 4px", background: "var(--border)" }} />
      <button type="button" role="menuitem" style={contextMenuButtonStyle} onClick={() => { archiveWorkspace(contextMenu.workspace); setContextMenu(null); }}><Archive size={14} />Archive project</button>
      <button type="button" role="menuitem" className="is-danger" style={{ ...contextMenuButtonStyle, color: "#f87171" }} onClick={() => { closeWorkspace(contextMenu.workspace); setContextMenu(null); }}><X size={14} />Close project</button>
    </div>}
    {renameTarget && <div role="dialog" aria-modal="true" aria-label="Rename project" onMouseDown={(event) => { if (event.target === event.currentTarget) setRenameTarget(null); }} style={{ position: "fixed", inset: 0, zIndex: 1300, display: "grid", placeItems: "center", padding: 16, background: "rgba(0,0,0,.32)" }}>
      <form onSubmit={(event) => { event.preventDefault(); if (!renameValue.trim()) return; onRename(renameTarget, renameValue); setRenameTarget(null); }} onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); setRenameTarget(null); } }} style={{ width: "min(360px,100%)", display: "grid", gap: 12, padding: 16, border: "1px solid var(--border)", borderRadius: 10, background: "var(--bg-panel)", boxShadow: "0 18px 52px rgba(0,0,0,.36)" }}>
        <strong style={{ fontSize: 14, color: "var(--text)" }}>Rename project</strong>
        <input autoFocus value={renameValue} onChange={(event) => setRenameValue(event.target.value)} aria-label="Project name" maxLength={80} style={{ height: 36, padding: "0 10px", border: "1px solid var(--border)", borderRadius: 6, outline: "none", background: "var(--bg)", color: "var(--text)", font: "13px/1 inherit" }} />
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}><button type="button" onClick={() => setRenameTarget(null)} style={{ ...contextMenuButtonStyle, border: "1px solid var(--border)" }}>Cancel</button><button type="submit" disabled={!renameValue.trim()} style={{ ...contextMenuButtonStyle, background: "var(--accent)", color: "white", opacity: renameValue.trim() ? 1 : .55 }}>Rename</button></div>
      </form>
    </div>}
    {projectSearchOpen && <div role="dialog" aria-modal="true" aria-label="Search projects" onMouseDown={(event) => { if (event.target === event.currentTarget) setProjectSearchOpen(false); }} style={{ position: "fixed", inset: 0, zIndex: 1300, display: "grid", alignItems: "start", justifyItems: "center", padding: "min(14vh,140px) 16px 16px", background: "rgba(0,0,0,.32)" }}>
      <section style={{ width: "min(560px,100%)", maxHeight: "min(620px,72vh)", display: "flex", flexDirection: "column", overflow: "hidden", border: "1px solid var(--border)", borderRadius: 11, background: "var(--bg-panel)", boxShadow: "0 22px 64px rgba(0,0,0,.42)" }} onKeyDown={(event) => {
        if (event.key === "Escape") { event.preventDefault(); setProjectSearchOpen(false); }
        else if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); if (searchResults.length) setProjectSearchIndex((current) => (current + (event.key === "ArrowDown" ? 1 : -1) + searchResults.length) % searchResults.length); }
        else if (event.key === "Enter") { event.preventDefault(); chooseSearchedProject(searchResults[projectSearchIndex]); }
      }}>
        <div style={{ display: "flex", alignItems: "center", gap: 9, padding: "0 13px", borderBottom: "1px solid var(--border)" }}><Search size={15} color="var(--text-dim)" /><input autoFocus value={projectQuery} onChange={(event) => { setProjectQuery(event.target.value); setProjectSearchIndex(0); }} placeholder={projectTab === "archived" ? "Search archived projects" : "Search projects, paths, or branches"} aria-label="Search projects" style={{ minWidth: 0, flex: 1, height: 46, padding: 0, border: 0, outline: 0, background: "transparent", color: "var(--text)", font: "13px/1 inherit" }} /><kbd style={{ color: "var(--text-dim)", font: "10px/1 var(--font-mono)" }}>esc</kbd></div>
        <div style={{ padding: "7px 8px 1px" }}><ProjectTabs tab={projectTab} counts={tabCounts} onChange={(tab) => { setProjectTab(tab); setProjectSearchIndex(0); }} /></div>
        <div role="listbox" aria-label="Project results" style={{ minHeight: 0, overflowY: "auto", padding: 6 }}>
          {searchResults.map((workspace, index) => {
            const selected = index === projectSearchIndex;
            const rowStyle: CSSProperties = { minWidth: 0, flex: 1, minHeight: projectTab === "archived" ? 44 : 48, display: "flex", alignItems: "center", gap: 10, padding: "6px 9px", border: 0, borderRadius: 7, background: "transparent", color: projectTab === "archived" ? "var(--text-muted)" : "var(--text)", cursor: "pointer", textAlign: "left" };
            const copy = <span style={{ minWidth: 0, flex: 1, display: "grid", gap: 3 }}><strong style={{ fontSize: 12 }}>{workspace.label}</strong><small style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text-dim)", font: "10px/1.2 var(--font-mono)" }}>{workspace.cwd}</small></span>;
            if (projectTab === "archived") return <div key={workspace.id} style={{ display: "flex", borderRadius: 7, background: selected ? "var(--bg-selected)" : "transparent" }}><button type="button" role="option" aria-selected={selected} title="Restore and open" onMouseEnter={() => setProjectSearchIndex(index)} onClick={() => chooseSearchedProject(workspace)} style={rowStyle}><span className="project-rail-icon" style={{ opacity: .6 }}>{initials(workspace.label)}</span>{copy}<span style={{ display: "flex", alignItems: "center", gap: 4, color: "var(--text-dim)", fontSize: 10 }}><ArchiveRestore size={11} />Restore</span></button></div>;
            const status = statusById[workspace.id];
            const activity = activityById[workspace.id];
            return <Fragment key={workspace.id}>{projectTab === "favorites" && groupHeading(searchResults, index, { padding: "8px 9px 3px" })}<div style={{ display: "flex", alignItems: "center", borderRadius: 7, background: selected ? "var(--bg-selected)" : "transparent" }} onMouseEnter={() => setProjectSearchIndex(index)}>
              <button type="button" role="option" aria-selected={selected} onClick={() => chooseSearchedProject(workspace)} style={rowStyle}><span className="project-rail-icon" style={isOpen(workspace) ? undefined : { opacity: .6 }}>{initials(workspace.label)}</span>{copy}<span style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--text-dim)", fontSize: 10 }}>{!isOpen(workspace) && <span>Closed</span>}{status?.branch && <span style={{ display: "flex", alignItems: "center", gap: 3 }}><GitBranch size={11} />{status.branch}</span>}{status?.changedFiles ? <span style={{ color: getProductStatus("git-changes").color }}>{status.changedFiles} Git changes</span> : null}{activity && activity.state !== "idle" && <span style={{ display: "flex", alignItems: "center", gap: 4, color: activityDefinition(activity.state).color }}><Activity size={11} />{activityDefinition(activity.state).label}</span>}</span></button>
              {groupButton(workspace, { width: 30, height: 30, borderRadius: 6 })}
              {favoriteButton(workspace, { size: 13, style: { flexShrink: 0, width: 30, height: 30, marginRight: 4, display: "grid", placeItems: "center", border: 0, borderRadius: 6, background: "transparent", color: favoriteIds.has(workspace.id) ? FAVORITE_COLOR : "var(--text-dim)", cursor: "pointer" } })}
            </div></Fragment>;
          })}
          {searchResults.length === 0 && <div style={{ padding: 24, color: "var(--text-dim)", fontSize: 12, textAlign: "center" }}>{emptyTabText}</div>}
        </div>
        <footer style={{ display: "flex", gap: 12, padding: "7px 12px", borderTop: "1px solid var(--border)", color: "var(--text-dim)", fontSize: 10 }}><span>↑↓ Navigate</span><span>Enter {projectTab === "archived" ? "Restore" : "Open"}</span></footer>
      </section>
    </div>}
    {activityMenu && (() => {
      const activity = activityById[activityMenu.workspace.id];
      if (!activity) return null;
      const menuHeight = Math.min(activity.items.length * 32, 240) + 104;
      return <section className="project-activity-menu" role="dialog" aria-label={`${activityMenu.workspace.label} activity`} style={{ position: "fixed", zIndex: 1250, left: Math.max(8, Math.min(activityMenu.x, window.innerWidth - 288)), top: Math.max(8, Math.min(activityMenu.y, window.innerHeight - menuHeight)), width: 280, padding: 7, border: "1px solid var(--border)", borderRadius: 9, background: "var(--bg-panel)", boxShadow: "0 16px 44px rgba(0,0,0,.36)" }}>
        <header style={{ padding: "5px 7px 8px", borderBottom: "1px solid var(--border)" }}><strong style={{ display: "block", color: "var(--text)", fontSize: 12 }}>{activityMenu.workspace.label}</strong><small style={{ display: "block", marginTop: 3, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text-dim)", fontSize: 9 }}>{activityMenu.workspace.cwd}</small></header>
        <div style={{ display: "grid", gap: 2, maxHeight: 240, overflowY: "auto", padding: "6px 0" }}>
          {activity.items.map((item) => <ActivityItemButton key={item.key} item={item} onOpen={() => openActivityItem(activityMenu.workspace, item)} />)}
          {activity.items.length === 0 && <div style={{ padding: "8px 7px", color: "var(--text-dim)", fontSize: 11 }}>No active, failed, or recently completed tasks</div>}
        </div>
        <button type="button" onClick={() => { const workspace = activityMenu.workspace; setActivityMenu(null); onSelect(workspace); }} style={{ width: "100%", minHeight: 32, border: 0, borderRadius: 6, background: "var(--bg-selected)", color: "var(--accent)", cursor: "pointer", font: "600 11px/1 inherit" }}>Open workspace</button>
      </section>;
    })()}
    {recentlyClosed && <div role="status" aria-live="polite" style={{ position: "fixed", left: 14, bottom: 14, zIndex: 1400, maxWidth: "min(390px,calc(100vw - 28px))", minHeight: 44, display: "flex", alignItems: "center", gap: 10, padding: "8px 9px 8px 13px", border: "1px solid var(--border)", borderRadius: 9, background: "var(--bg-panel)", color: "var(--text)", boxShadow: "0 16px 44px rgba(0,0,0,.36)", fontSize: 12 }}><span style={{ minWidth: 0, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{recentlyClosedArchived ? "Archived" : "Closed"} <strong>{recentlyClosed.label}</strong></span><kbd style={{ color: "var(--text-dim)", font: "9px/1 var(--font-mono)" }}>⌘⇧T</kbd><button type="button" onClick={() => { const workspace = recentlyClosed; setRecentlyClosed(null); onRestore(workspace); }} style={{ minHeight: 28, padding: "0 9px", border: 0, borderRadius: 5, background: "var(--bg-selected)", color: "var(--accent)", cursor: "pointer", font: "600 11px/1 inherit" }}>Undo</button><button type="button" aria-label={recentlyClosedArchived ? "Dismiss archived project notice" : "Dismiss closed project notice"} onClick={() => setRecentlyClosed(null)} style={{ width: 28, height: 28, display: "grid", placeItems: "center", padding: 0, border: 0, borderRadius: 5, background: "transparent", color: "var(--text-dim)", cursor: "pointer" }}><X size={13} /></button></div>}
    {!hideMobileSwitcher && <div className="project-mobile-switcher" ref={mobileRef}>
      <button type="button" className="project-mobile-trigger" aria-label="Switch project" aria-expanded={mobileOpen} onClick={() => { setMobileTab("all"); setMobileOpen((open) => !open); }}><span>{activeWorkspace?.label ?? "Projects"}</span><ChevronDown size={13} /></button>
      {mobileOpen && <div className="project-mobile-menu" role="menu" aria-label="Project workspaces">
        <ProjectTabs tab={mobileTab} counts={tabCounts} onChange={setMobileTab} className="project-mobile-tabs" />
        {mobileTab === "archived"
          ? archivedWorkspaces.map((workspace) => <div key={workspace.id} className="project-mobile-row">
            <button type="button" role="menuitem" title="Restore and open" onClick={() => { setMobileOpen(false); onRestore(workspace); }}><span className="project-rail-icon" style={{ opacity: .6 }}>{initials(workspace.label)}</span><span className="project-mobile-label">{workspace.label}</span><span className="project-mobile-restore"><ArchiveRestore size={11} />Restore</span></button>
          </div>)
          : tabWorkspaces(mobileTab).map((workspace, index, list) => <Fragment key={workspace.id}>{mobileTab === "favorites" && groupHeading(list, index, { padding: "8px 10px 2px" })}<div className={`project-mobile-row${workspace.id === activeId ? " is-active" : ""}`}>
            <button type="button" role="menuitem" onClick={() => { setMobileOpen(false); if (isOpen(workspace)) onSelect(workspace); else onRestore(workspace); }}><span className="project-rail-icon" style={isOpen(workspace) ? undefined : { opacity: .6 }}>{initials(workspace.label)}</span><span className="project-mobile-label">{workspace.label}</span>{statusById[workspace.id]?.changedFiles ? <span className="project-mobile-git-status"><ProductStatusDot status="git-changes" size={6} />{statusById[workspace.id].changedFiles} Git changes</span> : null}{(runningByCwd[workspace.cwd] ?? 0) > 0 && <span className="project-rail-badge">{runningByCwd[workspace.cwd]}</span>}</button>
            {mobileTab === "favorites" && groupButton(workspace)}
            {favoriteButton(workspace, { size: 13, className: favoriteIds.has(workspace.id) ? "is-favorite" : undefined })}
            {isOpen(workspace) && <>
              <button type="button" aria-label={`Archive ${workspace.label}`} onClick={() => archiveWorkspace(workspace)}><Archive size={13} /></button>
              <button type="button" aria-label={`Close ${workspace.label}`} onClick={() => closeWorkspace(workspace)}><X size={13} /></button>
            </>}
          </div></Fragment>)}
        {tabCounts[mobileTab] === 0 && <div className="project-mobile-empty">{emptyTabTexts[mobileTab]}</div>}
        <button type="button" className="project-mobile-add" onClick={() => { setMobileOpen(false); setPickerOpen(true); }}><FolderPlus size={14} />Open project</button>
      </div>}
    </div>}
    {pickerOpen && <DirectoryPicker
      busy={pickerBusy}
      error={pickerError}
      onCancel={() => { if (!pickerBusy) setPickerOpen(false); }}
      onSelect={async (path) => {
        setPickerBusy(true);
        setPickerError(null);
        try {
          await onAdd(path);
          setPickerOpen(false);
        } catch (error) {
          setPickerError(error instanceof Error ? error.message : String(error));
        } finally {
          setPickerBusy(false);
        }
      }}
    />}
  </>;
}
