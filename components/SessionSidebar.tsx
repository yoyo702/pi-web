"use client";

import { confirmAction } from "@/lib/confirm-action";
import { ChatRow } from "./chat-list/ChatRow";
import { ChatListTools, useChatListFilter } from "./chat-list/ChatListTools";
import { MenuButton } from "./ActionMenu";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { sessionNetworkFor } from "@/lib/session-network";
import { sessionBackgroundSyncFor } from "@/lib/session-background-sync";
import { archivedProjectsFor } from "@/hooks/useArchivedProjects";
import { sessionGroupsFor } from "@/hooks/useSessionGroups";
import { workspaceService } from "@/lib/workspace-scope";
import { memo, useEffect, useLayoutEffect, useState, useCallback, useMemo, useRef, type CSSProperties, type ReactNode } from "react";
import type { SessionInfo } from "@/lib/types";
import { FileExplorer, type FileExplorerHandle } from "./FileExplorer";
import { BotChats } from "./bots/BotChats";
import { isBotWorkspace, type BotView } from "@/lib/bot-types";
import type { TerminalProvider } from "@/lib/agents/terminal";
import { AgentsPanel, type ActiveAgent, type AgentRevealRequest } from "./agents/AgentsPanel";
import { type BackgroundAgentEvent } from "@/lib/session-background-sync";
import { filterSessionsByQuery, getSessionDisplayTitle, resolveSessionLineage, sortSessionsByRecent, withSessionSearchAncestors } from "@/lib/session-list";
import { getProductStatus } from "@/lib/product-status";
import { useWorkspaceActions } from "./workspace/WorkspaceActions";
import { useWorkspaceStatusMessages, useWorkspaceStatusSelector } from "@/hooks/useWorkspaceStatus";

import { ChevronDown, Folder, FolderPlus, GitFork, Settings } from "lucide-react";
import { GroupedSessionList, SessionGroupMove, SessionGroupEditor } from "./SessionGroups";
import { useSessionGroups } from "@/hooks/useSessionGroups";
import { BotFolder, botSessionTitle } from "./chat-list/BotFolder";
import { ElsewhereFolder, isFromElsewhere } from "./chat-list/ElsewhereFolder";
import { sessionGroupActivity, sessionGroupFor, sessionProjectLabel, type SessionGroup } from "@/lib/session-groups";
import { useSessionListCollapse } from "@/hooks/useSessionListCollapse";

declare global {
  interface Window {
    piDesktop?: {
      selectDirectory: () => Promise<string | null>;
    };
  }
}

interface Props {
  selectedSessionId: string | null;
  // A `false` return means the caller aborted the selection (e.g. the user
  // cancelled a cross-project discard-unsaved-changes prompt) — the sidebar
  // must not apply its own optimistic cwd change in that case, or the
  // subsequent onCwdChange effect re-fires the same guard a second time.
  onSelectSession: (session: SessionInfo, isRestore?: boolean) => boolean | void | Promise<boolean | void>;
  hydratedCwd?: string | null;
  onNewSession?: (sessionId: string, cwd: string) => void;
  initialSessionId?: string | null;
  skipInitialProjectSelection?: boolean;
  onInitialRestoreDone?: () => void;
  onSessionsLoaded?: (sessions: SessionInfo[]) => void;
  refreshKey?: number;
  onSessionDeleted?: (sessionId: string) => void;
  selectedCwd?: string | null;
  onCwdChange?: (cwd: string | null, projectRoot?: string | null) => void;
  onExplorerPathRenamed?: (oldPath: string, newPath: string, isDir: boolean) => void;
  onExplorerPathDeleted?: (path: string, isDir: boolean) => void;
  explorerRefreshKey?: number;
  onExplorerRefresh?: () => void;
  onAtMention?: (relativePath: string, isDir: boolean) => void;
  onAtMentions?: (relativePaths: string[]) => void;
  gitReviewOpen?: boolean;
  onNewAgent?: (provider: TerminalProvider) => void;
  onAgentTerminalRemoved?: (terminalId: string) => void;
  onCodexSessionChanged?: (change: { id: string; action: "rename" | "archive" | "unarchive" | "delete"; name?: string }) => void;
  activeAgent?: ActiveAgent;
  /** Shows this session or terminal in the Agents list. */
  piRevealRequest?: { id: string; key: number } | null;
  onPiRevealHandled?: () => void;
  agentRevealRequest?: AgentRevealRequest | null;
  onAgentRevealHandled?: () => void;
  requestedModule?: "sessions" | "agents" | "explorer";
  onMobileModule?: (module: "sessions" | "agents" | "explorer") => void;
  explorerRevealKey?: number;
  /** The chat on screen, on any agent. */
  activeChatId?: string | null;
  activeBot?: BotView;
  botCheckout?: string | null;
  onBotCheckout?: (checkout: { workspace: string; path: string } | null) => void;
  worktreeRequest?:number;
  explorerRevealRequest?: { path: string; key: number } | null;
  cwdResetKey?: number;
  onOpenSettings?: () => void;
}

interface WorktreeEntry {
  path: string;
  branch: string | null;
  isMain: boolean;
  unborn?: true;
}

interface WorktreeState {
  /** The cwd this data was fetched for — guards against stale responses */
  forCwd: string;
  projectRoot: string;
  isGit: boolean;
  /** False when forCwd is a repo subdirectory — the switcher is hidden there
   *  because subdir sessions keep their own project identity */
  isTopLevel: boolean;
  worktrees: WorktreeEntry[];
}

const UNREAD_SESSIONS_STORAGE_KEY = "pi-web:unread-session-ids";
const SESSION_VIEW_STORAGE_KEY = "pi-web:session-view";
const sidebarSectionHeaderStyle: CSSProperties = { display: "flex", alignItems: "center", gap: 6, width: "100%", flex: "0 0 auto", padding: "7px 10px", border: 0, borderTop: "1px solid var(--border)", background: "none", color: "var(--text-muted)", cursor: "pointer", fontSize: 11, fontWeight: 600, letterSpacing: "0.05em", textTransform: "uppercase", textAlign: "left" };
const sidebarModuleNavStyle: CSSProperties = { display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 3, flex: "0 0 auto", margin: "0 8px 7px", padding: 3, border: "1px solid var(--border)", borderRadius: 8, background: "var(--bg)" };

function SidebarModuleButton({ active, label, title, onClick, className }: { active: boolean; label: string; title: string; onClick: () => void; className?: string }) {
  return <button className={className} type="button" aria-pressed={active} title={title} onClick={onClick} style={{ minWidth: 0, height: 27, padding: "0 5px", overflow: "hidden", border: 0, borderRadius: 5, background: active ? "var(--bg-selected)" : "transparent", color: active ? "var(--text)" : "var(--text-dim)", cursor: "pointer", font: "10.5px/1 inherit", fontWeight: active ? 650 : 500, textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</button>;
}

function useVerticalPaneSize(storageKey: string, defaultSize: number, min: number, max: number) {
  const scope = useWorkspaceScope();
  const { workspaceStorage } = scope;

  const [size, setSize] = useState(defaultSize);
  const sizeRef = useRef(defaultSize);
  sizeRef.current = size;
  useEffect(() => {
    const stored = Number(workspaceStorage.getItem(storageKey));
    if (Number.isFinite(stored) && stored > 0) setSize(Math.min(max, Math.max(min, stored)));
  }, [storageKey, min, max, workspaceStorage]);
  const onDragStart = useCallback((event: React.MouseEvent) => {
    event.preventDefault();
    const origin = event.clientY;
    const startSize = sizeRef.current;
    let latest = startSize;
    const onMove = (moveEvent: MouseEvent) => {
      latest = Math.min(max, Math.max(min, startSize + moveEvent.clientY - origin));
      setSize(latest);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") finish();
    };
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", finish);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("blur", finish);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      try { workspaceStorage.setItem(storageKey, String(Math.round(latest))); } catch { /* storage may be disabled */ }
    };
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", finish);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("blur", finish);
  }, [max, min, workspaceStorage, storageKey]);
  return { size, onDragStart };
}

/**
 * Return all projects (deduped by projectRoot so worktrees collapse into their
 * main repo) sorted by most recent session activity.
 */
function getRecentProjects(sessions: SessionInfo[]): string[] {
  const latestByRoot = new Map<string, string>(); // projectRoot -> most recent modified
  for (const s of sessions) {
    const root = s.projectRoot ?? s.cwd;
    if (!root) continue;
    const prev = latestByRoot.get(root);
    if (!prev || s.modified > prev) {
      latestByRoot.set(root, s.modified);
    }
  }
  return [...latestByRoot.entries()]
    .sort((a, b) => b[1].localeCompare(a[1]))
    .map(([root]) => root);
}

/** Substitute the home dir prefix with ~ (no path truncation — see PathLabel) */
function displayCwd(cwd: string, homeDir?: string): string {
  return (homeDir && cwd.startsWith(homeDir)) ? "~" + cwd.slice(homeDir.length) : cwd;
}

/**
 * Path label that ellipsizes on the LEFT, keeping the (most relevant) trailing
 * segments visible: "…orkspace/pi-web". Shows as much of the path as fits
 * instead of a fixed number of segments. The rtl container moves the ellipsis
 * to the left edge; the inner plaintext bidi isolation keeps the path itself
 * rendered strictly left-to-right (no punctuation reordering).
 */
function PathLabel({ text, style }: { text: string; style?: CSSProperties }) {
  return (
    <span
      style={{
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        display: "block",
        minWidth: 0,
        lineHeight: 1.35,
        direction: "rtl",
        textAlign: "left",
        ...style,
      }}
    >
      <span style={{ unicodeBidi: "plaintext" }}>{text}</span>
    </span>
  );
}

const DROPDOWN_ANIMATION_MS = 140;

function AnimatedDropdown({ open, children, style }: { open: boolean; children: ReactNode; style: CSSProperties }) {
  const [mounted, setMounted] = useState(open);
  const [visible, setVisible] = useState(open);

  useEffect(() => {
    let frame: number | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;

    if (open) {
      setMounted(true);
      setVisible(false);
      frame = window.requestAnimationFrame(() => {
        frame = window.requestAnimationFrame(() => setVisible(true));
      });
    } else {
      setVisible(false);
      timeout = setTimeout(() => setMounted(false), DROPDOWN_ANIMATION_MS);
    }

    return () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      if (timeout) clearTimeout(timeout);
    };
  }, [open]);

  if (!mounted) return null;

  return (
    <div
      style={{
        ...style,
        opacity: visible ? 1 : 0,
        transform: visible ? "translateY(0) scale(1)" : "translateY(-8px) scale(0.96)",
        transformOrigin: "top center",
        transition: `opacity ${DROPDOWN_ANIMATION_MS}ms ease, transform ${DROPDOWN_ANIMATION_MS}ms ease`,
        pointerEvents: open ? "auto" : "none",
      }}
    >
      {children}
    </div>
  );
}

interface SessionTreeNode {
  session: SessionInfo;
  children: SessionTreeNode[];
}

function buildSessionTree(sessions: SessionInfo[]): SessionTreeNode[] {
  const byId = new Map<string, SessionTreeNode>();
  for (const s of sessions) {
    byId.set(s.id, { session: s, children: [] });
  }

  // Build a map of parentSessionId chains so we can resolve missing ancestors
  const parentOf = new Map<string, string>();
  for (const s of sessions) {
    if (s.parentSessionId) parentOf.set(s.id, s.parentSessionId);
  }

  // Walk up the parentSessionId chain to find the nearest ancestor that exists in byId
  function resolveAncestor(id: string): string | null {
    let cur = parentOf.get(id);
    const visited = new Set<string>();
    while (cur) {
      if (visited.has(cur)) return null; // cycle guard
      visited.add(cur);
      if (byId.has(cur)) return cur;
      cur = parentOf.get(cur);
    }
    return null;
  }

  const roots: SessionTreeNode[] = [];
  for (const node of byId.values()) {
    const ancestor = resolveAncestor(node.session.id);
    if (ancestor) {
      byId.get(ancestor)!.children.push(node);
    } else {
      roots.push(node);
    }
  }

  // Sort each level by modified desc
  const sort = (nodes: SessionTreeNode[]) => {
    nodes.sort((a, b) => b.session.modified.localeCompare(a.session.modified));
    nodes.forEach((n) => sort(n.children));
  };
  sort(roots);
  return roots;
}

function TianForgeTitle({ onOpenSettings }: { onOpenSettings?: () => void }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => { if (!rootRef.current?.contains(event.target as Node)) setOpen(false); };
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => { document.removeEventListener("pointerdown", closeOutside); document.removeEventListener("keydown", closeOnEscape); };
  }, [open]);

  return <div ref={rootRef} style={{ position: "relative", minWidth: 0 }}>
    <button type="button" onClick={() => setOpen((value) => !value)} aria-label="TianForge app menu" aria-expanded={open} title="TianForge menu" style={{ display: "inline-flex", alignItems: "center", gap: "0.32em", minWidth: 0, padding: "3px 4px 3px 0", border: 0, borderRadius: 5, background: "none", color: "var(--text)", cursor: "pointer", fontFamily: "var(--font-mono)", fontSize: 15, fontWeight: 700, letterSpacing: "-0.01em" }}>
      <span>TianForge</span><span style={{ fontSize: "0.58em", fontWeight: 650, letterSpacing: "0.02em", color: "var(--text-muted)" }}>pi</span><ChevronDown size={11} style={{ marginLeft: 1, color: "var(--text-dim)", transform: open ? "rotate(180deg)" : undefined, transition: "transform .12s" }} />
    </button>
    {open && <div role="menu" aria-label="TianForge menu" style={{ position: "absolute", zIndex: 700, top: "calc(100% + 7px)", left: 0, width: 220, padding: 5, border: "1px solid var(--border)", borderRadius: 9, background: "var(--bg-panel)", boxShadow: "0 14px 38px rgb(0 0 0 / 30%)" }}>
      <button type="button" role="menuitem" onClick={() => { setOpen(false); onOpenSettings?.(); }} style={{ width: "100%", minHeight: 34, display: "flex", alignItems: "center", gap: 9, padding: "0 9px", border: 0, borderRadius: 6, background: "transparent", color: "var(--text)", cursor: "pointer", font: "12px/1.2 inherit", textAlign: "left" }}><Settings size={14} />Settings</button>
      <div style={{ height: 1, margin: "4px", background: "var(--border)" }} />
      <div style={{ display: "grid", gridTemplateColumns: "1fr auto", gap: "5px 10px", padding: "7px 9px", color: "var(--text-dim)", fontSize: 9.5 }}><span>TianForge pi</span><code>v{process.env.NEXT_PUBLIC_APP_VERSION ?? "0.0.0"}</code><span>Pi engine</span><code>v{process.env.NEXT_PUBLIC_PI_VERSION ?? "0.0.0"}</code></div>
    </div>}
  </div>;
}

export function SessionSidebar({ hydratedCwd, selectedSessionId, onSelectSession, onNewSession, initialSessionId, skipInitialProjectSelection, onInitialRestoreDone, onSessionsLoaded, refreshKey, onSessionDeleted, selectedCwd: selectedCwdProp, onCwdChange, onExplorerPathRenamed, onExplorerPathDeleted, explorerRefreshKey, onExplorerRefresh, onAtMention, onAtMentions, gitReviewOpen, onNewAgent, onAgentTerminalRemoved, onCodexSessionChanged, activeAgent, piRevealRequest, onPiRevealHandled, agentRevealRequest, onAgentRevealHandled, requestedModule, onMobileModule, explorerRevealKey, activeBot, botCheckout, onBotCheckout, activeChatId = null, worktreeRequest, explorerRevealRequest, cwdResetKey = 0, onOpenSettings }: Props) {
  const scope = useWorkspaceScope();
  const { workspaceStorage, fetch } = scope;
  const { loadUnreadSessionIds, saveUnreadSessionIds } = sessionSidebarFor(scope);
  const { readSessionList } = sessionNetworkFor(scope);
  const { applyBackgroundSessionEvent } = sessionBackgroundSyncFor(scope);
  const { loadArchivedProjects, archivedProjectPaths } = archivedProjectsFor(scope);
  const { createSessionInGroup } = sessionGroupsFor(scope);

  const actions = useWorkspaceActions();
  const openExplorerFile = useCallback((path: string) => actions.openFile(path), [actions]);
  const [allSessions, setAllSessions] = useState<SessionInfo[]>([]);
  const groups = useSessionGroups();
  const [groupEditor, setGroupEditor] = useState<{ projectRoot: string; group?: SessionGroup } | null>(null);
  const [createdSessionReveal, setCreatedSessionReveal] = useState<{ id: string; key: number } | null>(null);
  const handleGroupRevealHandled = useCallback(() => { setCreatedSessionReveal(null); onPiRevealHandled?.(); }, [onPiRevealHandled]);
  const sessionPane = useVerticalPaneSize("pi-sidebar-sessions-h", 280, 100, 640);
  const [sessionsExpanded, setSessionsExpanded] = useState(true);
  const filter = useChatListFilter();
  const { query: sessionSearch, archived: showArchivedSessions, reset: resetFilter } = filter;
  const [sessionView, setSessionView] = useState<"tree" | "recent" | "groups">("groups");
  const [agentsExpanded, setAgentsExpanded] = useState(true);
  const [sidebarMode, setSidebarMode] = useState<"sessions" | "agents">("sessions");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedCwd, setSelectedCwd] = useState<string | null>(null);
  const workspace = selectedCwdProp || selectedCwd;
  const botFolder = workspace && isBotWorkspace(workspace) ? workspace : null;
  const checkout = botFolder ? botCheckout ?? botFolder : selectedCwd;
  const bot = activeBot?.workspace === botFolder ? activeBot : undefined;
  const [homeDir, setHomeDir] = useState<string>("");
  const [projectPathCopied, setProjectPathCopied] = useState(false);
  const projectPathCopiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useLayoutEffect(() => {
    const stored = workspaceStorage.getItem("pi-sidebar-module");
    if (stored === "agents") setSidebarMode("agents");
    else if (stored) setSidebarMode("sessions");
    const storedSessionView = workspaceStorage.getItem(SESSION_VIEW_STORAGE_KEY);
    if (storedSessionView === "tree" || storedSessionView === "recent" || storedSessionView === "groups") {
      setSessionView(storedSessionView);
    }
  }, [workspaceStorage]);
  const selectSessionView = useCallback((view: "tree" | "recent" | "groups") => {
    setSessionView(view);
    try { workspaceStorage.setItem(SESSION_VIEW_STORAGE_KEY, view); } catch { /* storage may be disabled */ }
  }, [workspaceStorage]);
  const selectSidebarMode = useCallback((mode: "sessions" | "agents") => {
    setSidebarMode(mode);
    if (mode === "sessions") setSessionsExpanded(true);
    if (mode === "agents") setAgentsExpanded(true);
    try { workspaceStorage.setItem("pi-sidebar-module", mode); } catch { /* storage may be disabled */ }
  }, [workspaceStorage]);
  useEffect(() => {
    if (requestedModule === "explorer") setExplorerOpen(true);
    else if (requestedModule && !botFolder) selectSidebarMode(requestedModule);
  }, [botFolder, requestedModule, selectSidebarMode]);
  useEffect(() => { if (explorerRevealKey !== undefined) setExplorerOpen(true); }, [explorerRevealKey]);
  useEffect(() => { if (explorerRevealRequest) setExplorerOpen(true); }, [explorerRevealRequest]);
  useEffect(() => { if (agentRevealRequest) selectSidebarMode("agents"); }, [agentRevealRequest, selectSidebarMode]);
  // Worktree switcher state
  const [worktreeState, setWorktreeState] = useState<WorktreeState | null>(null);
  const [wtDropdownOpen, setWtDropdownOpen] = useState(false);
  const [wtNewOpen, setWtNewOpen] = useState(false);
  const [isolatedChat, setIsolatedChat] = useState("");
  const [wtNewBranch, setWtNewBranch] = useState("");
  const [wtError, setWtError] = useState<string | null>(null);
  const [wtBusy, setWtBusy] = useState(false);
  const [wtConfirmRemove, setWtConfirmRemove] = useState<string | null>(null);
  const [worktreeLoadingCwd, setWorktreeLoadingCwd] = useState<string | null>(null);
  const wtDropdownRef = useRef<HTMLDivElement>(null);
  const wtNewInputRef = useRef<HTMLInputElement>(null);
  const [explorerOpen, setExplorerOpen] = useState(true);
  const filesOnly = requestedModule === "explorer" && Boolean(workspace);
  const splitExplorer = !requestedModule && explorerOpen;
  const [explorerKey, setExplorerKey] = useState(0);
  const [explorerUploadBusy, setExplorerUploadBusy] = useState(false);
  const [sessionRefreshDone, setSessionRefreshDone] = useState(false);
  const [explorerRefreshDone, setExplorerRefreshDone] = useState(false);
  const [agentsRefreshKey, setAgentsRefreshKey] = useState(0);
  const [runningSessionIds, setRunningSessionIds] = useState<Set<string>>(() => new Set());
  const [unreadSessionIds, setUnreadSessionIds] = useState<Set<string>>(() => loadUnreadSessionIds());
  const previousRunningSessionIdsRef = useRef<Set<string>>(new Set());
  // Once the SSE stream has delivered a frame it is the source of truth for
  // running state; late /api/sessions responses must not overwrite it.
  const sseAuthoritativeRef = useRef(false);
  const sessionRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const explorerRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fileExplorerRef = useRef<FileExplorerHandle>(null);

  useEffect(() => () => {
    if (projectPathCopiedTimerRef.current) clearTimeout(projectPathCopiedTimerRef.current);
  }, []);

  const sessionsKeyRef = useRef("");
  const sessionListRead = useRef(0);
  const loadSessions = useCallback(async (showLoading = false) => {
    const generation = ++sessionListRead.current;
    try {
      if (showLoading) setLoading(true);
      const data = await readSessionList(!showLoading);
      if (generation !== sessionListRead.current) return;
      // Periodic refreshes usually return identical data. Keeping the previous
      // array preserves the memoized tree and list items instead of rebuilding
      // every row.
      const nextSessionsKey = JSON.stringify(data.sessions);
      if (nextSessionsKey !== sessionsKeyRef.current) {
        sessionsKeyRef.current = nextSessionsKey;
        setAllSessions(data.sessions);
        onSessionsLoaded?.(data.sessions);
      }
      // Treat the fetched running set as an initial fallback only. Once SSE is
      // live it owns this state, so a slow fetch can't revive a stale snapshot.
      if (!sseAuthoritativeRef.current) {
        setRunningSessionIds(new Set(data.runningSessionIds ?? []));
      }
      // Drop unread markers for sessions that no longer exist (e.g. deleted).
      const existingIds = new Set(data.sessions.map((s) => s.id));
      setUnreadSessionIds((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set([...prev].filter((id) => existingIds.has(id)));
        return next.size === prev.size ? prev : next;
      });
      setError(null);
      if (!showLoading) {
        setSessionRefreshDone(true);
        if (sessionRefreshTimerRef.current) clearTimeout(sessionRefreshTimerRef.current);
        sessionRefreshTimerRef.current = setTimeout(() => setSessionRefreshDone(false), 2000);
      }
    } catch (e) {
      if (generation === sessionListRead.current) setError(String(e));
    } finally {
      if (generation === sessionListRead.current) setLoading(false);
    }
  }, [onSessionsLoaded, readSessionList]);

  const initialLoadDone = useRef(false);
  useEffect(() => {
    const isFirst = !initialLoadDone.current;
    initialLoadDone.current = true;
    loadSessions(isFirst);
  }, [loadSessions, refreshKey]);

  // Persist unread markers so they survive a browser refresh before the user
  // has actually opened the completed session.
  useEffect(() => {
    saveUnreadSessionIds(unreadSessionIds);
  }, [saveUnreadSessionIds, unreadSessionIds]);

  // Live running status via SSE — no polling. The server pushes the current
  // set of running session ids whenever any session starts/stops working.
  // The connection itself is shared across the tab; see useWorkspaceStatus.
  useWorkspaceStatusMessages((data) => {
    const message = data as {
      type?: string;
      runningSessionIds?: string[];
      sessionId?: string;
      event?: BackgroundAgentEvent;
    };
    if (message.type === "running") {
      sseAuthoritativeRef.current = true;
      setRunningSessionIds(new Set(message.runningSessionIds ?? []));
    } else if (message.type === "session_event" && message.sessionId && message.event) {
      applyBackgroundSessionEvent(message.sessionId, message.event);
    }
  });

  useEffect(() => {
    const previous = previousRunningSessionIdsRef.current;
    const completedInBackground = [...previous].filter((id) => !runningSessionIds.has(id) && id !== selectedSessionId);
    const newlyRunning = [...runningSessionIds];

    if (completedInBackground.length > 0 || newlyRunning.length > 0) {
      setUnreadSessionIds((prev) => {
        const next = new Set(prev);
        newlyRunning.forEach((id) => next.delete(id));
        completedInBackground.forEach((id) => next.add(id));
        return next;
      });
    }
    if (completedInBackground.length > 0) {
      loadSessions(false);
    }

    previousRunningSessionIdsRef.current = runningSessionIds;
  }, [runningSessionIds, selectedSessionId, loadSessions]);

  useEffect(() => {
    if (!selectedSessionId) return;
    setUnreadSessionIds((prev) => {
      if (!prev.has(selectedSessionId)) return prev;
      const next = new Set(prev);
      next.delete(selectedSessionId);
      return next;
    });
  }, [selectedSessionId]);

  useEffect(() => {
    if (explorerRefreshKey !== undefined) setExplorerKey((k) => k + 1);
  }, [explorerRefreshKey]);

  useEffect(() => {
    fetch("/api/home").then((r) => r.json()).then((d: { home?: string }) => {
      if (d.home) setHomeDir(d.home);
    }).catch(() => {});
  }, [fetch]);

  const restoredRef = useRef(false);

  /** Resolve the project root for a cwd from the freshest data available */
  const projectRootFor = useCallback((cwd: string | null): string | null => {
    if (!cwd) return null;
    if (worktreeState && worktreeState.forCwd === cwd) return worktreeState.projectRoot;
    // Any path in the loaded worktree list belongs to that project — covers
    // worktrees without sessions, so switching to them keeps the row mounted.
    if (worktreeState?.worktrees.some((w) => w.path === cwd)) return worktreeState.projectRoot;
    const match = allSessions.find((s) => s.cwd === cwd);
    return match?.projectRoot ?? cwd;
  }, [worktreeState, allSessions]);

  // Notify parent only when the effective cwd actually changes (not when
  // projectRootFor identity changes due to session/worktree refreshes).
  const lastNotifiedCwdRef = useRef<string | null>(null);
  useEffect(() => {
    if (lastNotifiedCwdRef.current === selectedCwd) return;
    lastNotifiedCwdRef.current = selectedCwd;
    onCwdChange?.(selectedCwd, projectRootFor(selectedCwd));
  }, [selectedCwd, onCwdChange, projectRootFor]);

  // Sync the worktree switcher to the selected session's cwd. Sessions of all
  // worktrees in a project share one list, so clicking a session from another
  // worktree should move the effective cwd there. Only fires when the prop
  // value changes, so a manual switcher change is not snapped back.
  const lastSyncedCwdPropRef = useRef<string | null>(null);
  useEffect(() => {
    if (selectedCwdProp && selectedCwdProp !== lastSyncedCwdPropRef.current) {
      lastSyncedCwdPropRef.current = selectedCwdProp;
      setSelectedCwd(selectedCwdProp);
    }
  }, [selectedCwdProp]);
  useEffect(() => {
    if (cwdResetKey === 0) return;
    lastSyncedCwdPropRef.current = null;
    lastNotifiedCwdRef.current = null;
    setSelectedCwd(null);
  }, [cwdResetKey]);

  // Load worktrees for the current effective cwd
  const [wtRefreshKey, setWtRefreshKey] = useState(0);
  useLayoutEffect(() => {
    if (!selectedCwd) {
      setWorktreeState(null);
      setWorktreeLoadingCwd(null);
      return;
    }
    let cancelled = false;
    setWorktreeLoadingCwd(selectedCwd);
    fetch(`/api/worktrees?cwd=${encodeURIComponent(selectedCwd)}`)
      .then((r) => r.json())
      .then((d: { projectRoot?: string; isGit?: boolean; isTopLevel?: boolean; worktrees?: WorktreeEntry[]; error?: string }) => {
        if (cancelled) return;
        setWorktreeLoadingCwd(null);
        if (d.error || !d.projectRoot) {
          setWorktreeState(null);
          return;
        }
        if (botFolder === selectedCwd && botCheckout && !d.worktrees?.some((tree) => tree.path === botCheckout)) onBotCheckout?.(null);
        setWorktreeState({
          forCwd: selectedCwd,
          projectRoot: d.projectRoot,
          isGit: d.isGit ?? false,
          isTopLevel: d.isTopLevel ?? false,
          worktrees: d.worktrees ?? [],
        });
      })
      .catch(() => {
        if (!cancelled) {
          setWorktreeLoadingCwd(null);
          setWorktreeState(null);
        }
      });
    return () => { cancelled = true; };
  }, [selectedCwd, wtRefreshKey, refreshKey, explorerRefreshKey, fetch, botFolder, botCheckout, onBotCheckout]);

  // Auto-select cwd and restore session from URL on first load
  useEffect(() => {
    if (allSessions.length === 0 || skipInitialProjectSelection) return;

    if (selectedCwd === null) {
      // If restoring a session, set cwd to match that session
      if (initialSessionId && !restoredRef.current) {
        restoredRef.current = true;
        const target = allSessions.find((s) => s.id === initialSessionId);
        if (target) {
          setSelectedCwd(target.cwd);
          onSelectSession(target, true);
          return;
        }
        // Session not found — notify parent so it can show the placeholder
        onInitialRestoreDone?.();
      }
      // Start in the most recent project the user hasn't archived: one they worked in themselves, never a Bot's folder.
      let cancelled = false;
      void loadArchivedProjects().then(() => {
        if (cancelled) return;
        const archived = archivedProjectPaths();
        const projects = getRecentProjects(allSessions.filter((s) => !s.archived && !s.bot && !isBotWorkspace(s.cwd))).filter((root) => !archived.has(root));
        if (projects.length > 0) setSelectedCwd((current) => current ?? projects[0]);
      });
      return () => { cancelled = true; };
    }
  }, [allSessions, selectedCwd, initialSessionId, skipInitialProjectSelection, onSelectSession, onInitialRestoreDone, loadArchivedProjects, archivedProjectPaths]);

  // The center replaces its tabs when it adopts a new cwd. Open only after
  // that restore, and drop the request if the user has moved on.
  const pendingChat = useRef<{ cwd:string; engine:string } | null>(null);
  useEffect(() => {
    const item = pendingChat.current;
    if (!item) return;
    if (item.cwd !== selectedCwd) { pendingChat.current = null; return; }
    if (item.cwd !== hydratedCwd) return;
    pendingChat.current = null;
    if (item.engine === "pi") onNewSession?.(typeof crypto.randomUUID === "function" ? crypto.randomUUID() : String(Date.now()), item.cwd);
    if (item.engine === "codex") actions.newCodexChat(item.cwd);
    if (item.engine === "claude") actions.newClaudeChat(item.cwd);
  }, [selectedCwd, hydratedCwd, actions, onNewSession]);
  const selectCheckout = useCallback((path: string, main = false) => {
    if (botFolder) onBotCheckout?.(main ? null : { workspace: botFolder, path });
    else setSelectedCwd(path);
  }, [botFolder, onBotCheckout]);

  const [initError, setInitError] = useState<{ cwd: string; message: string } | null>(null);
  async function initializeGit(cwd: string) {
    if (wtBusy || !await confirmAction(`Initialize a local Git repository in ${cwd}? Files will stay in place. Nothing will be committed or pushed.`)) return;
    setWtBusy(true);
    setInitError(null);
    try {
      const response = await fetch("/api/git/init", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cwd }),
      });
      if (!response.ok) throw new Error((await response.json()).error || `HTTP ${response.status}`);
      onExplorerRefresh?.();
    } catch (error) {
      setInitError({ cwd, message: error instanceof Error ? error.message : String(error) });
    } finally {
      setWtBusy(false);
      setWtRefreshKey((key) => key + 1);
    }
  }

  const handleCreateWorktree = useCallback(async () => {
    const branch = wtNewBranch.trim();
    if (!branch || wtBusy || !worktreeState) return;
    setWtBusy(true);
    setWtError(null);
    try {
      const res = await fetch("/api/worktrees", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: worktreeState.projectRoot, branch }),
      });
      const data = await res.json().catch(() => ({})) as { path?: string; error?: string };
      if (!res.ok || data.error || !data.path) {
        setWtError(data.error ?? `HTTP ${res.status}`);
        return;
      }
      setWtNewOpen(false);
      setWtNewBranch("");
      setWtDropdownOpen(false);
      // Optimistically register the new worktree so projectRootFor() resolves
      // it to the main repo before the refetch lands (keeps AppShell from
      // treating the new cwd as a different project).
      setWorktreeState((prev) => prev ? {
        ...prev,
        forCwd: botFolder ?? data.path!,
        worktrees: [...prev.worktrees, { path: data.path!, branch, isMain: false }],
      } : prev);
      if (!botFolder && isolatedChat) pendingChat.current = { cwd:data.path, engine:isolatedChat };
      selectCheckout(data.path);
      setIsolatedChat("");
      setWtRefreshKey((k) => k + 1);
    } catch (e) {
      setWtError(e instanceof Error ? e.message : String(e));
    } finally {
      setWtBusy(false);
    }
  }, [wtNewBranch, wtBusy, worktreeState, fetch, isolatedChat, botFolder, selectCheckout]);

  const handleRemoveWorktree = useCallback(async (path: string, force: boolean) => {
    if (!worktreeState || wtBusy) return;
    setWtBusy(true);
    setWtError(null);
    try {
      const res = await fetch("/api/worktrees", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: worktreeState.projectRoot, path, force }),
      });
      const data = await res.json().catch(() => ({})) as { error?: string; dirty?: boolean };
      if (!res.ok) {
        if (data.dirty && !force) {
          // Dirty worktree — ask the user to confirm a force removal
          setWtConfirmRemove(path);
          return;
        }
        setWtError(data.error ?? `HTTP ${res.status}`);
        return;
      }
      setWtConfirmRemove(null);
      if (checkout === path) selectCheckout(worktreeState.projectRoot, true);
      setWtRefreshKey((k) => k + 1);
    } catch (e) {
      setWtError(e instanceof Error ? e.message : String(e));
    } finally {
      setWtBusy(false);
    }
  }, [worktreeState, wtBusy, fetch, checkout, selectCheckout]);

  // Close the worktree dropdown on outside click.
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (wtDropdownRef.current && !wtDropdownRef.current.contains(e.target as Node)) {
        setWtDropdownOpen(false);
        setWtNewOpen(false);
        setWtNewBranch("");
        setWtError(null);
        setWtConfirmRemove(null);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  // Clicking a session moves the effective cwd to that session's worktree.
  // Done on the click path (not via the selectedCwd prop sync) so it also
  // works when the prop value won't change — e.g. re-clicking the already
  // open session after manually switching worktrees.
  const handleSelectSessionFromList = useCallback((s: SessionInfo) => {
    // Ask the caller first — if it declines (returns false), don't move our
    // own selectedCwd state at all, or the onCwdChange effect below would
    // notice the drift and prompt the same discard confirm a second time.
    // A Promise only while a discard dialog is open; without one this stays in the click's tick.
    const result = onSelectSession(s);
    if (result instanceof Promise) {
      void result.then((accepted) => { if (accepted !== false && s.cwd) setSelectedCwd(s.cwd); });
      return;
    }
    if (result === false) return;
    if (s.cwd) setSelectedCwd(s.cwd);
  }, [onSelectSession]);

  const handleNewSession = useCallback(() => {
    if (!selectedCwd) return;
    // Generate a temporary UUID client-side — no backend call needed.
    // Pi will be spawned lazily when the user sends the first message.
    const tempId = typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
    onNewSession?.(tempId, selectedCwd);
  }, [selectedCwd, onNewSession]);

  // Sessions of every worktree in the selected project are shown together
  const selectedProject = projectRootFor(selectedCwd);
  const createGroupSession = useCallback(async (group: SessionGroup) => {
    const cwd = selectedProject === group.projectRoot && selectedCwd ? selectedCwd : group.projectRoot;
    const session = await createSessionInGroup(cwd, group.id);
    resetFilter(); selectSessionView("groups");
    setCreatedSessionReveal({ id: session.id, key: Date.now() });
    handleSelectSessionFromList(session);
    void loadSessions();
  }, [selectedProject, selectedCwd, createSessionInGroup, selectSessionView, handleSelectSessionFromList, loadSessions, resetFilter]);
  const notifications = useWorkspaceStatusSelector((snapshot) => snapshot.notifications);
  const replySessionIds = useMemo(() => {
    const ids = new Set<string>();
    const seen = new Set<string>();
    for (const entry of notifications ?? []) {
      if (entry.kind !== "pi" || entry.source === "dev-task" || seen.has(entry.targetId)) continue;
      seen.add(entry.targetId);
      if (entry.replyPending) ids.add(entry.targetId);
    }
    return ids;
  }, [notifications]);
  const activitySessions = useMemo(() => allSessions.filter((session) => Boolean(session.archived) === showArchivedSessions), [allSessions, showArchivedSessions]);
  const displayedProjectPath = botFolder ?? selectedProject ?? selectedCwd;
  const copyProjectPath = useCallback(async () => {
    if (!displayedProjectPath) return;
    try {
      await navigator.clipboard.writeText(displayedProjectPath);
    } catch {
      const area = document.createElement("textarea");
      area.value = displayedProjectPath;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      area.remove();
    }
    setProjectPathCopied(true);
    if (projectPathCopiedTimerRef.current) clearTimeout(projectPathCopiedTimerRef.current);
    projectPathCopiedTimerRef.current = setTimeout(() => setProjectPathCopied(false), 1600);
  }, [displayedProjectPath]);
  const filteredSessions = useMemo(() => {
    const scoped = selectedProject
      ? allSessions.filter((s) => (s.projectRoot ?? s.cwd) === selectedProject)
      : allSessions;
    const active = scoped.filter((s) => Boolean(s.archived) === showArchivedSessions);
    const titleMatches = new Set(filterSessionsByQuery(active, sessionSearch).map((session) => session.id));
    const needle = sessionSearch.trim().toLowerCase();
    const matches = active.filter((session) => titleMatches.has(session.id)
      || (session.projectRoot ?? session.cwd).toLowerCase().includes(needle)
      || sessionGroupFor(session, groups)?.name.toLowerCase().includes(needle));
    if (!needle || sessionView === "recent") return matches;
    return withSessionSearchAncestors(active, matches, (session) => JSON.stringify([
      session.projectRoot ?? session.cwd, sessionView === "groups" ? sessionGroupFor(session, groups)?.id ?? null : null,
    ]));
  }, [allSessions, selectedProject, sessionSearch, showArchivedSessions, groups, sessionView]);
  const currentFolder = worktreeState?.forCwd === selectedCwd && (!botFolder || selectedCwd === botFolder);
  const canInit = currentFolder && worktreeState && !worktreeState.isGit && !wtBusy;
  const showWorktreeSwitcher = Boolean(
    currentFolder
    && worktreeState?.isGit
    && worktreeState.isTopLevel
    && selectedCwd
    && selectedProject === worktreeState.projectRoot
  );
  const handledWorktrees=useRef(worktreeRequest);
  useEffect(()=>{
    if(!showWorktreeSwitcher||!worktreeRequest||handledWorktrees.current===worktreeRequest)return;
    handledWorktrees.current=worktreeRequest;
    setWtDropdownOpen(true);
    wtDropdownRef.current?.scrollIntoView({block:"nearest"});
  },[worktreeRequest,showWorktreeSwitcher]);
  const worktreeGuide = currentFolder && selectedCwd
    && worktreeState
    && selectedProject === worktreeState.projectRoot
    && !showWorktreeSwitcher
    ? (worktreeState.isGit
        ? {
            label: "Open repo root",
            title: "Open the repository root to manage worktrees.",
          }
        : {
            label: "Initialize Git",
            title: "Create a local Git repository in this folder",
          })
    : null;
  const worktreeLoading = Boolean(selectedCwd && worktreeLoadingCwd === selectedCwd);
  const inactiveWorktreeSelector = worktreeGuide
    ?? (worktreeLoading && !showWorktreeSwitcher
      ? {
          label: "Worktrees...",
          title: "Checking worktrees for this directory.",
        }
      : null);

  useEffect(() => {
    if (!piRevealRequest || botFolder) return;
    const target = allSessions.find((session) => session.id === piRevealRequest.id);
    // A chat of a Bot is in the Bot's own list.
    if (!target || isBotWorkspace(target.cwd)) return;
    selectSidebarMode("sessions");
    setSessionsExpanded(true);
    resetFilter(Boolean(target.archived));
  }, [piRevealRequest, allSessions, botFolder, selectSidebarMode, resetFilter]);

  // Where a Bot works is apart from the user's own, unless they put it in a group of theirs.
  const isBotWork = useCallback((session: SessionInfo) => Boolean(session.bot) && !sessionGroupFor(session, groups), [groups]);
  // So are sessions that only ever ran elsewhere; a group the user put one in makes it theirs.
  const isElsewhere = useCallback((session: SessionInfo) => isFromElsewhere(session) && !sessionGroupFor(session, groups), [groups]);
  const [ownSessions, botSessions, elsewhereSessions] = useMemo(() => {
    const own = filteredSessions.filter((session) => !isBotWork(session) && !isElsewhere(session));
    return [own, sortSessionsByRecent(filteredSessions.filter(isBotWork)), sortSessionsByRecent(filteredSessions.filter(isElsewhere))];
  }, [filteredSessions, isBotWork, isElsewhere]);
  // Build parent-child tree within the filtered set
  const sessionTree = useMemo(() => buildSessionTree(ownSessions), [ownSessions]);
  const recentSessions = useMemo(() => sortSessionsByRecent(ownSessions), [ownSessions]);
  const ownActivity = useMemo(() => activitySessions.filter((session) => !isBotWork(session) && !isElsewhere(session)), [activitySessions, isBotWork, isElsewhere]);
  const allSessionsById = useMemo(() => new Map(allSessions.map((session) => [session.id, session])), [allSessions]);
  // Lineage labels are derived once per session list rather than on every
  // render, and keep stable object identities for the memoized rows.
  const recentSessionOrigins = useMemo(() => new Map(recentSessions.map((session) => {
    const lineage = resolveSessionLineage(session, allSessionsById);
    const parentTitle = lineage.parent ? getSessionDisplayTitle(lineage.parent) : null;
    const rootTitle = lineage.depth > 1 ? getSessionDisplayTitle(lineage.root) : null;
    const projectPath = session.projectRoot ?? session.cwd;
    const projectLabel = !selectedProject ? projectPath.split(/[\\/]/).filter(Boolean).at(-1) : null;
    const relation = lineage.missingParent
      ? "Forked from unavailable session"
      : parentTitle
        ? `Forked from ${parentTitle}${lineage.depth > 1 ? ` · ${lineage.depth} levels` : ""}`
        : "Original session";
    return [session.id, {
      isFork: lineage.isFork,
      label: `${projectLabel ? `${projectLabel} · ` : ""}${relation}`,
      title: lineage.missingParent
        ? `${relation} (${session.parentSessionId})`
        : `${relation}${rootTitle ? ` · ${lineage.lineageComplete ? "original" : "earliest available"} ${rootTitle}` : ""} · ${session.messageCount} messages`,
    }];
  })), [recentSessions, allSessionsById, selectedProject]);
  const handleListSessionDeleted = useCallback((id: string) => {
    onSessionDeleted?.(id);
    void loadSessions();
  }, [onSessionDeleted, loadSessions]);

  const renderSessions = (members: SessionInfo[]) => buildSessionTree(members).map((node) => <SessionTreeItem key={node.session.id} node={node}
    groupCandidates={allSessions} expandForQuery={sessionSearch}
    selectedSessionId={selectedSessionId} revealRequest={piRevealRequest ?? createdSessionReveal} onRevealHandled={handleGroupRevealHandled}
    runningSessionIds={runningSessionIds} unreadSessionIds={unreadSessionIds}
    onSelectSession={handleSelectSessionFromList} onRenamed={loadSessions} onSessionDeleted={handleListSessionDeleted} depth={0} />);

  const canCreate = botFolder ? !!bot : !!selectedCwd;
  const listExpanded = !!botFolder || (sidebarMode === "sessions" ? sessionsExpanded : agentsExpanded);
  const listLabel = botFolder ? "Chats" : sidebarMode === "sessions" ? "Pi sessions" : "Agents";
  const listStyle: CSSProperties = workspace && splitExplorer
    ? { flex: `0 1 ${sessionPane.size}px`, height: sessionPane.size }
    : { flex: "1 1 auto" };

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      <div
        style={{
          padding: bot ? "12px 12px 0" : "12px 10px 10px",
          borderBottom: bot ? undefined : "1px solid var(--border)",
          flexShrink: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: bot ? 4 : 10 }}>
          <TianForgeTitle onOpenSettings={onOpenSettings} />
          <div style={{ display: "flex", gap: 6 }}>
            <button
              onClick={bot ? () => actions.newBotChat(bot) : handleNewSession}
              aria-label={botFolder ? "New chat" : undefined}
              disabled={!canCreate}
              style={{
                display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
                background: "var(--bg-hover)",
                border: "1px solid var(--border)",
                color: canCreate ? "var(--text-muted)" : "var(--text-dim)",
                cursor: canCreate ? "pointer" : "not-allowed",
                height: 32,
                paddingLeft: 10,
                paddingRight: 12,
                borderRadius: 7,
                fontSize: 12,
                fontWeight: 500,
                letterSpacing: "-0.01em",
                flexShrink: 0,
                transition: "background 0.12s, color 0.12s, border-color 0.12s",
              }}
              title={botFolder ? "New chat" : canCreate ? `New session in ${selectedCwd}` : "Select a project first"}
              onMouseEnter={(e) => {
                if (!canCreate) return;
                e.currentTarget.style.background = "var(--bg-selected)";
                e.currentTarget.style.color = "var(--accent)";
                e.currentTarget.style.borderColor = "rgba(37,99,235,0.35)";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = "var(--bg-hover)";
                e.currentTarget.style.color = canCreate ? "var(--text-muted)" : "var(--text-dim)";
                e.currentTarget.style.borderColor = "var(--border)";
              }}
            >
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                <line x1="6" y1="1" x2="6" y2="11" />
                <line x1="1" y1="6" x2="11" y2="6" />
              </svg>
              New
            </button>
            <button
              onClick={() => { void loadSessions(false); setAgentsRefreshKey((key) => key + 1); setExplorerKey((key) => key + 1); setWtRefreshKey((key) => key + 1); }}
              style={{
                display: "flex", alignItems: "center", justifyContent: "center",
                background: sessionRefreshDone ? "rgba(74,222,128,0.18)" : "var(--bg-hover)",
                border: `1px solid ${sessionRefreshDone ? "rgba(74,222,128,0.4)" : "var(--border)"}`,
                color: sessionRefreshDone ? "#4ade80" : "var(--text-muted)",
                cursor: "pointer",
                width: 32, height: 32,
                borderRadius: 7,
                padding: 0,
                flexShrink: 0,
                transition: "background 0.3s, color 0.3s, border-color 0.3s",
              }}
              onMouseEnter={(e) => {
                if (sessionRefreshDone) return;
                e.currentTarget.style.background = "var(--bg-selected)";
                e.currentTarget.style.color = "var(--accent)";
                e.currentTarget.style.borderColor = "rgba(37,99,235,0.35)";
              }}
              onMouseLeave={(e) => {
                if (sessionRefreshDone) return;
                e.currentTarget.style.background = "var(--bg-hover)";
                e.currentTarget.style.color = "var(--text-muted)";
                e.currentTarget.style.borderColor = "var(--border)";
              }}
              title="Refresh"
            >
              {sessionRefreshDone ? (
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#4ade80" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              ) : (
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                  <path d="M3 3v5h5" />
                </svg>
              )}
            </button>
          </div>
        </div>

        {!bot && <button
          type="button"
          onClick={() => void copyProjectPath()}
          disabled={!displayedProjectPath}
          aria-label={displayedProjectPath
            ? (projectPathCopied ? "Project path copied" : `Copy ${botFolder ? "Bot folder" : "project path"}: ${displayedProjectPath}`)
            : "No project selected"}
          title={displayedProjectPath
            ? (projectPathCopied ? "Copied" : `Copy path: ${displayedProjectPath}`)
            : "No project selected"}
          style={{
            width: "100%",
            minWidth: 0,
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "6px 9px",
            background: displayedProjectPath ? "var(--bg-hover)" : "rgba(37,99,235,0.06)",
            border: displayedProjectPath ? "1px solid var(--border)" : "1px solid rgba(37,99,235,0.4)",
            borderRadius: 7,
            cursor: displayedProjectPath ? "copy" : "default",
            fontSize: 12,
            color: "var(--text)",
            textAlign: "left",
            transition: "border-color 0.15s, background 0.15s, color 0.15s",
          }}
        >
          {displayedProjectPath ? (
            <PathLabel
              text={displayCwd(displayedProjectPath, homeDir)}
              style={{
                flex: 1,
                direction: "rtl",
                fontFamily: "var(--font-mono)",
                fontSize: 11,
                color: "var(--text)",
              }}
            />
          ) : (
            <span style={{ flex: 1, fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--text-dim)" }}>
              {initialSessionId && !restoredRef.current ? "" : "No project selected"}
            </span>
          )}
          {displayedProjectPath && (
            projectPathCopied ? (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#4ade80" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
                <polyline points="20 6 9 17 4 12" />
              </svg>
            ) : (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--text-muted)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
                <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
                <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
              </svg>
            )
          )}
        </button>}
        {/* Worktree switcher — shown only for git projects at a checkout top
            level (repo subdirs keep their own project identity, so switching
            from them would jump projects). Rendered whenever the selected cwd
            belongs to the loaded project (not just when forCwd matches), so
            switching between worktrees of one project keeps the row mounted
            instead of flickering while data refetches: all worktrees of a
            project share the same list anyway. */}
        {showWorktreeSwitcher && (() => {
          if (!worktreeState) return null;
          const currentWt = worktreeState.worktrees.find((w) => w.path === checkout)
            ?? worktreeState.worktrees.find((w) => w.isMain);
          return (
            <div ref={wtDropdownRef} style={{ position: "relative", marginTop: 6 }}>
              <button
                onClick={() => setWtDropdownOpen((v) => !v)}
                title={currentWt ? `Switch worktree: ${currentWt.path}` : "Switch worktree"}
                style={{
                  width: "100%",
                  height: 29,
                  boxSizing: "border-box",
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  padding: "0 10px",
                  background: "var(--bg-hover)",
                  border: "1px solid var(--border)",
                  borderRadius: 7,
                  cursor: "pointer",
                  fontSize: 11,
                  lineHeight: 1.35,
                  color: "var(--text-muted)",
                  textAlign: "left",
                }}
              >
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, color: currentWt && !currentWt.isMain ? "var(--accent)" : "var(--text-dim)" }}>
                  <line x1="6" y1="3" x2="6" y2="15" />
                  <circle cx="18" cy="6" r="3" />
                  <circle cx="6" cy="18" r="3" />
                  <path d="M18 9a9 9 0 0 1-9 9" />
                </svg>
                <PathLabel
                  text={currentWt ? (currentWt.branch ?? displayCwd(currentWt.path, homeDir)) : "…"}
                  style={{ flex: 1, fontFamily: "var(--font-mono)", color: "var(--text)" }}
                />
                {currentWt?.isMain && (
                  <span style={{ flexShrink: 0, color: "var(--text-dim)", fontSize: 10 }}>main</span>
                )}
                {worktreeState.worktrees.length > 1 && (
                  <span style={{ flexShrink: 0, color: "var(--text-dim)", fontSize: 10 }}>
                    {worktreeState.worktrees.length}
                  </span>
                )}
                <svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                  <polyline points="2 3.5 5 6.5 8 3.5" />
                </svg>
              </button>

              <AnimatedDropdown
                open={wtDropdownOpen}
                style={{
                  position: "absolute",
                  top: "calc(100% + 4px)",
                  left: 0,
                  right: 0,
                  zIndex: 100,
                  background: "var(--bg)",
                  border: "1px solid var(--border)",
                  borderRadius: 8,
                  boxShadow: "0 6px 20px rgba(0,0,0,0.10)",
                  overflow: "hidden",
                }}
              >
                  <div style={{ maxHeight: "min(40vh, 300px)", overflowY: "auto" }}>
                    {worktreeState.worktrees.map((wt) => {
                      const isCurrent = wt === currentWt;
                      if (wtConfirmRemove === wt.path) {
                        return (
                          <div key={wt.path} style={{ display: "flex", alignItems: "center", gap: 6, padding: "7px 10px", borderBottom: "1px solid var(--border)", background: "rgba(239,68,68,0.06)" }}>
                            <span style={{ flex: 1, fontSize: 11, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              Uncommitted changes. Force remove checkout?
                            </span>
                            <button
                              onClick={() => void handleRemoveWorktree(wt.path, true)}
                              disabled={wtBusy}
                              style={{ padding: "3px 9px", background: "#ef4444", border: "none", borderRadius: 5, color: "#fff", fontSize: 11, fontWeight: 600, cursor: "pointer", flexShrink: 0 }}
                            >
                              Force
                            </button>
                            <button
                              onClick={() => setWtConfirmRemove(null)}
                              style={{ padding: "3px 9px", background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 5, color: "var(--text-muted)", fontSize: 11, cursor: "pointer", flexShrink: 0 }}
                            >
                              Cancel
                            </button>
                          </div>
                        );
                      }
                      return (
                        <div
                          key={wt.path}
                          className="wt-row"
                          style={{ display: "flex", alignItems: "center", borderBottom: "1px solid var(--border)" }}
                        >
                          <button
                            onClick={() => {
                              selectCheckout(wt.path, wt.isMain);
                              setWtDropdownOpen(false);
                              setWtError(null);
                            }}
                            title={wt.path}
                            style={{
                              flex: 1,
                              minWidth: 0,
                              display: "flex",
                              alignItems: "center",
                              gap: 7,
                              padding: "8px 10px",
                              background: "var(--bg)",
                              border: "none",
                              color: isCurrent ? "var(--text)" : "var(--text-muted)",
                              cursor: "pointer",
                              textAlign: "left",
                              fontSize: 11,
                              fontFamily: "var(--font-mono)",
                            }}
                          >
                            {isCurrent ? (
                              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                                <polyline points="1.5 5 4 7.5 8.5 2.5" />
                              </svg>
                            ) : (
                              <span style={{ width: 10, flexShrink: 0 }} />
                            )}
                            <PathLabel text={wt.branch ?? displayCwd(wt.path, homeDir)} style={{ flex: 1 }} />
                            {wt.isMain && <span style={{ flexShrink: 0, color: "var(--text-dim)", fontSize: 10 }}>main</span>}
                          </button>
                          {!wt.isMain && (
                            <button
                              onClick={() => void handleRemoveWorktree(wt.path, false)}
                              disabled={wtBusy}
                              title={`Remove worktree checkout ${wt.path}; the branch is kept`}
                              style={{
                                display: "flex", alignItems: "center", justifyContent: "center",
                                width: 34, height: 28, padding: 0, marginRight: 4,
                                background: "none", border: "none",
                                color: "var(--text-dim)", cursor: "pointer",
                                borderRadius: 5, flexShrink: 0,
                                transition: "color 0.12s, background 0.12s",
                              }}
                              onMouseEnter={(e) => { e.currentTarget.style.color = "#ef4444"; e.currentTarget.style.background = "rgba(239,68,68,0.08)"; }}
                              onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-dim)"; e.currentTarget.style.background = "none"; }}
                            >
                              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <polyline points="3 6 5 6 21 6" />
                                <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                                <path d="M10 11v6M14 11v6" />
                                <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
                              </svg>
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {botFolder && <div style={{ padding: "6px 10px", fontSize: 11 }}>Switching changes Explorer and Git Review. Chats stay in the Bot workspace.</div>}
                  {currentWt?.unborn ? <div style={{ padding: "6px 10px", fontSize: 11 }}>Make the first commit before creating a worktree.</div> : !wtNewOpen ? (
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setIsolatedChat("");
                        setWtNewOpen(true);
                        setWtError(null);
                        setTimeout(() => wtNewInputRef.current?.focus(), 0);
                      }}
                      title="Create a worktree checkout for a branch"
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 7,
                        width: "100%",
                        padding: "8px 10px",
                        background: "none",
                        border: "none",
                        color: "var(--text-muted)",
                        cursor: "pointer",
                        textAlign: "left",
                        fontSize: 11,
                      }}
                    >
                      <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" style={{ flexShrink: 0 }}>
                        <line x1="5" y1="1" x2="5" y2="9" />
                        <line x1="1" y1="5" x2="9" y2="5" />
                      </svg>
                      <span>New worktree…</span>
                    </button>
                  ) : (
                    <div style={{ padding: "6px 8px" }}>
                      <input
                        ref={wtNewInputRef}
                        value={wtNewBranch}
                        onChange={(e) => {
                          setWtNewBranch(e.target.value);
                          setWtError(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void handleCreateWorktree();
                          }
                          if (e.key === "Escape") {
                            setWtNewOpen(false);
                            setWtNewBranch("");
                            setWtError(null);
                          }
                        }}
                        placeholder="branch name"
                        style={{
                          width: "100%",
                          fontSize: 11,
                          fontFamily: "var(--font-mono)",
                          padding: "5px 8px",
                          border: "1px solid var(--accent)",
                          borderRadius: 5,
                          outline: "none",
                          background: "var(--bg)",
                          color: "var(--text)",
                          boxSizing: "border-box",
                        }}
                      />
                      {!botFolder && <label style={{ display:"grid", gap:4, marginBlock:8, fontSize:12 }}>
                        Open after creation
                        <select value={isolatedChat} disabled={wtBusy} onChange={e=>setIsolatedChat(e.target.value)}
                          style={{ width:"100%", color:"var(--text)", background:"var(--bg)", border:"1px solid var(--border)", borderRadius:6, minHeight:36 }}>
                          <option value="">Worktree only</option>
                          {onNewSession && <option value="pi">New Pi chat</option>}
                          <option value="codex">New Codex chat</option>
                          <option value="claude">New Claude chat</option>
                        </select>
                      </label>}
                      <div style={{ display: "flex", gap: 5, marginTop: 5 }}>
                        <button
                          onClick={() => void handleCreateWorktree()}
                          disabled={wtBusy || !wtNewBranch.trim()}
                          style={{
                            flex: 1,
                            padding: "4px 0",
                            background: "var(--accent)",
                            border: "none",
                            borderRadius: 5,
                            color: "#fff",
                            fontSize: 11,
                            fontWeight: 600,
                            cursor: wtBusy || !wtNewBranch.trim() ? "not-allowed" : "pointer",
                            opacity: wtBusy || !wtNewBranch.trim() ? 0.65 : 1,
                          }}
                        >
                          {wtBusy ? "Creating…" : "Create"}
                        </button>
                        <button
                          onClick={() => { setWtNewOpen(false); setWtNewBranch(""); setWtError(null); }}
                          style={{
                            flex: 1,
                            padding: "4px 0",
                            background: "var(--bg-hover)",
                            border: "1px solid var(--border)",
                            borderRadius: 5,
                            color: "var(--text-muted)",
                            fontSize: 11,
                            cursor: "pointer",
                          }}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                  {wtError && (
                    <div style={{
                      padding: "5px 10px 8px",
                      color: "#dc2626",
                      fontSize: 11,
                      lineHeight: 1.35,
                      overflowWrap: "anywhere",
                    }}>
                      {wtError}
                    </div>
                  )}
              </AnimatedDropdown>
            </div>
          );
        })()}
        {canInit && initError?.cwd === selectedCwd && <div role="alert" style={{ fontSize: 12 }}>{initError.message}</div>}
        {!bot && inactiveWorktreeSelector && (
          <button
            type="button"
            disabled={!canInit}
            onClick={() => { if (selectedCwd && canInit) void initializeGit(selectedCwd); }}
            title={inactiveWorktreeSelector.title}
            style={{
              width: "100%",
              height: 29,
              boxSizing: "border-box",
              marginTop: 6,
              display: "flex",
              alignItems: "center",
              gap: 6,
              padding: "0 10px",
              border: "1px solid var(--border)",
              borderRadius: 7,
              background: "var(--bg-hover)",
              color: canInit ? "var(--text)" : "var(--text-dim)",
              fontSize: 11,
              lineHeight: 1.35,
              whiteSpace: "nowrap",
              textAlign: "left",
              cursor: canInit ? "pointer" : "default",
              opacity: canInit ? 1 : 0.82,
            }}
          >
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <line x1="6" y1="3" x2="6" y2="15" />
              <circle cx="18" cy="6" r="3" />
              <circle cx="6" cy="18" r="3" />
              <path d="M18 9a9 9 0 0 1-9 9" />
            </svg>
            <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{inactiveWorktreeSelector.label}</span>
          </button>
        )}
      </div>
      {(!botFolder || onMobileModule) && <nav className="sidebar-module-nav" aria-label="Sidebar modules" style={sidebarModuleNavStyle}>
        {botFolder ? <SidebarModuleButton active={!filesOnly} onClick={() => onMobileModule?.("sessions")} label="Chats" title="Bot chats" /> : <>
          <SidebarModuleButton active={!filesOnly && sidebarMode === "sessions"} onClick={() => { onMobileModule?.("sessions"); selectSidebarMode("sessions"); }} label="Pi" title="Pi sessions" />
          <SidebarModuleButton active={!filesOnly && sidebarMode === "agents"} onClick={() => { onMobileModule?.("agents"); selectSidebarMode("agents"); }} label="Agents" title="Agent sessions and terminals" />
        </>}
        {onMobileModule && workspace && <SidebarModuleButton active={filesOnly} onClick={() => { setExplorerOpen(true); onMobileModule("explorer"); }} label="Files" title={botFolder ? "Bot files" : "Project files"} />}
      </nav>}

      {botFolder && !bot && <p className="bot-empty">Loading…</p>}
      {bot && <div style={{ ...(filesOnly ? { flex: "0 0 auto" } : listStyle), display: "flex", minHeight: filesOnly ? undefined : 186, flexDirection: "column" }}>
        <BotChats key={bot.id} bot={bot} filesOnly={filesOnly}
          copied={projectPathCopied} copyFolder={() => void copyProjectPath()}
          initializeGit={canInit && selectedCwd ? () => void initializeGit(selectedCwd) : undefined}
          refreshKey={agentsRefreshKey} activeId={activeChatId} reveal={piRevealRequest} onRevealed={onPiRevealHandled} />
      </div>}

      {/* Session list */}
      {!botFolder && !filesOnly && sidebarMode === "sessions" && <>
      <div style={{ ...sidebarSectionHeaderStyle, padding: "4px 7px 4px 0", cursor: "default" }}>
        <button type="button" onClick={() => setSessionsExpanded((value) => !value)} aria-expanded={sessionsExpanded} style={{ minWidth: 0, flex: 1, height: 25, display: "flex", alignItems: "center", gap: 6, padding: "0 0 0 10px", border: 0, background: "none", color: "inherit", cursor: "pointer", font: "inherit", fontWeight: "inherit", letterSpacing: "inherit", textTransform: "inherit", textAlign: "left" }}>
          <svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{ transform: sessionsExpanded ? "rotate(90deg)" : "none", transition: "transform 0.15s", flexShrink: 0 }}><polyline points="3 2 7 5 3 8" /></svg>
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>Pi Sessions</span>
        </button>
        <button type="button" aria-label="New session group" title={selectedProject ? "Group conversations for a feature" : "Select a project first"} disabled={!selectedProject}
          onClick={() => { if (selectedProject) setGroupEditor({ projectRoot: selectedProject }); }}
          style={{ display: "grid", placeItems: "center", width: 26, height: 25, padding: 0, border: 0, background: "none", color: "var(--text-muted)", opacity: selectedProject ? 1 : .4, cursor: selectedProject ? "pointer" : "default" }}><FolderPlus size={14} /></button>
        <div role="group" aria-label="Session display" style={{ display: "flex", flexShrink: 0, padding: 2, border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg)" }}>
          <SessionViewButton view="groups" active={sessionView === "groups"} onClick={() => selectSessionView("groups")} />
          <SessionViewButton view="tree" active={sessionView === "tree"} onClick={() => selectSessionView("tree")} />
          <SessionViewButton view="recent" active={sessionView === "recent"} onClick={() => selectSessionView("recent")} />
        </div>
      </div>
      {sessionsExpanded && <div style={{ ...listStyle, overflowY: "auto", padding: "0", minHeight: 80 }}>
        <div style={{ margin: "0 8px 6px" }}><ChatListTools kind="Pi" {...filter} /></div>
        {loading && (
          <div style={{ padding: "16px 14px", color: "var(--text-muted)", fontSize: 12 }}>
            Loading...
          </div>
        )}
        {error && (
          <div style={{ padding: "12px 14px", color: "#f87171", fontSize: 12 }}>
            {error}
          </div>
        )}
        {!loading && !error && filteredSessions.length === 0 && !(sessionView === "groups" && !sessionSearch && !showArchivedSessions && groups.some((group) => !selectedProject || group.projectRoot === selectedProject)) && (
          <div style={{ padding: "16px 14px", color: "var(--text-muted)", fontSize: 12 }}>
            {sessionSearch ? "No sessions found" : showArchivedSessions ? "No archived Pi sessions" : "No sessions found"}
          </div>
        )}
        {sessionView === "tree" && sessionTree.map((node) => (
          <SessionTreeItem
            key={node.session.id}
            node={node}
            groupCandidates={allSessions}
            expandForQuery={sessionSearch}
            selectedSessionId={selectedSessionId}
            revealRequest={piRevealRequest}
            onRevealHandled={onPiRevealHandled}
            runningSessionIds={runningSessionIds}
            unreadSessionIds={unreadSessionIds}
            onSelectSession={handleSelectSessionFromList}
            onRenamed={loadSessions}
            onSessionDeleted={handleListSessionDeleted}
            depth={0}
          />
        ))}
        {sessionView === "recent" && recentSessions.map((session) => (
          <SessionItem
            key={session.id}
            session={session}
            groupCandidates={allSessions}
            revealKey={piRevealRequest?.id === session.id ? piRevealRequest.key : undefined}
            onRevealHandled={onPiRevealHandled}
            isSelected={session.id === selectedSessionId}
            isRunning={runningSessionIds.has(session.id)}
            isUnread={unreadSessionIds.has(session.id)}
            onSelect={handleSelectSessionFromList}
            onRenamed={loadSessions}
            onDeleted={handleListSessionDeleted}
            listOrigin={recentSessionOrigins.get(session.id)}
          />
        ))}
        {sessionView === "groups" && <GroupedSessionList sessions={recentSessions} groups={groups} selectedProject={selectedProject} query={sessionSearch} showEmpty={!showArchivedSessions}
          onNewSession={createGroupSession} activitySessions={ownActivity} runningIds={runningSessionIds} replyIds={replySessionIds}
          reveal={piRevealRequest ?? createdSessionReveal} onEdit={(group) => setGroupEditor({ projectRoot: group.projectRoot, group })}
          renderSessions={renderSessions}
        />}
        <BotFolder listKey={`pi:${selectedProject ?? ""}`} items={botSessions} query={sessionSearch} reveal={piRevealRequest} render={renderSessions}
          activity={(items) => sessionGroupActivity(items, runningSessionIds, replySessionIds)} />
        <ElsewhereFolder listKey={`pi:${selectedProject ?? ""}`} items={elsewhereSessions} query={sessionSearch} reveal={piRevealRequest} render={renderSessions}
          activity={(items) => sessionGroupActivity(items, runningSessionIds, replySessionIds)} />
      </div>}
      </>}

      {/* Optional external agents — separate from the Pi session browser and file explorer. */}
      {!botFolder && !filesOnly && sidebarMode === "agents" && workspace && onNewAgent && <>
        <AgentsPanel cwd={workspace} projectRoot={selectedProject ?? undefined} refreshKey={agentsRefreshKey} style={agentsExpanded && splitExplorer ? { flex: `0 1 ${sessionPane.size}px`, height: sessionPane.size, minHeight: 90 } : agentsExpanded ? { flex: "1 1 0", minHeight: 90 } : { flex: "0 0 auto" }} onExpandedChange={setAgentsExpanded} onNewAgent={onNewAgent} onOpenCodexSession={actions.openCodexChat} onNewCodexChat={actions.newCodexChat} onOpenClaudeChat={actions.openClaudeChat} onNewClaudeChat={actions.newClaudeChat} onForkClaudeChat={actions.forkClaudeChat} onOpenTerminal={actions.openTerminal} onTerminalRemoved={onAgentTerminalRemoved} onCodexSessionChanged={onCodexSessionChanged} active={activeAgent} reveal={agentRevealRequest} onRevealHandled={onAgentRevealHandled} />
      </>}

      {/* One Explorer for Pi, Agents and Bot chats. */}
      {workspace && (
        <>
        {splitExplorer && listExpanded && <div className="resize-handle resize-handle--h" onMouseDown={sessionPane.onDragStart} role="separator" aria-orientation="horizontal" aria-label={`Resize ${listLabel} and Explorer`} title="Drag to resize panels" />}
        <div
          style={{
            borderTop: "1px solid var(--border)",
            display: requestedModule && !filesOnly ? "none" : "flex",
            flexDirection: "column",
            flex: explorerOpen ? "1 1 0" : "0 0 auto",
            minHeight: 0,
            overflow: "hidden",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", flexShrink: 0 }}>
            <button
              onClick={() => setExplorerOpen((v) => !v)}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                flex: 1,
                padding: "6px 10px",
                background: "none",
                border: "none",
                color: "var(--text-muted)",
                cursor: "pointer",
                fontSize: 11,
                fontWeight: 600,
                letterSpacing: "0.05em",
                textTransform: "uppercase",
                textAlign: "left",
              }}
            >
              <svg
                width="9" height="9" viewBox="0 0 10 10" fill="none"
                stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
                style={{ transform: explorerOpen ? "rotate(90deg)" : "none", transition: "transform 0.15s", flexShrink: 0 }}
              >
                <polyline points="3 2 7 5 3 8" />
              </svg>
              Explorer
            </button>
            {currentFolder && worktreeState?.isGit && (!botFolder || worktreeState.isTopLevel) && (
              <button
                onClick={actions.toggleGitReview}
                title={gitReviewOpen ? "Close Git Review" : "Open Git Review"}
                aria-label={gitReviewOpen ? "Close Git Review" : "Open Git Review"}
                aria-pressed={gitReviewOpen}
                style={{
                  display: "flex", alignItems: "center", justifyContent: "center",
                  width: 26, height: 26, padding: 0,
                  background: gitReviewOpen ? "var(--bg-selected)" : "none",
                  border: "none",
                  color: gitReviewOpen ? "var(--accent)" : "var(--text-dim)",
                  cursor: "pointer",
                  borderRadius: 5,
                  flexShrink: 0,
                  transition: "color 0.3s, background 0.3s",
                }}
                onMouseEnter={(e) => { e.currentTarget.style.color = gitReviewOpen ? "var(--accent)" : "var(--text-muted)"; e.currentTarget.style.background = "var(--bg-hover)"; }}
                onMouseLeave={(e) => { e.currentTarget.style.color = gitReviewOpen ? "var(--accent)" : "var(--text-dim)"; e.currentTarget.style.background = gitReviewOpen ? "var(--bg-selected)" : "none"; }}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="6" cy="6" r="2" /><circle cx="18" cy="6" r="2" /><circle cx="12" cy="18" r="2" />
                  <path d="M8 6h8M6 8v4a6 6 0 0 0 6 6M18 8v4a6 6 0 0 1-6 6" />
                </svg>
              </button>
            )}
            {explorerOpen && (
              <button onClick={() => fileExplorerRef.current?.openFolderUploadPicker()} disabled={explorerUploadBusy} title="Upload folder to project root" aria-label="Upload folder" style={{ display: "grid", placeItems: "center", width: 26, height: 26, padding: 0, border: 0, borderRadius: 5, background: "none", color: "var(--text-dim)", cursor: explorerUploadBusy ? "default" : "pointer" }}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 6h6l2 2h10v11H3z"/><path d="M12 16v-5m-2 2 2-2 2 2"/></svg>
              </button>
            )}
            {explorerOpen && (
              <button
                onClick={() => fileExplorerRef.current?.openUploadPicker()}
                disabled={explorerUploadBusy}
                title="Upload files to project root"
                aria-label="Upload files"
                style={{
                  display: "flex", alignItems: "center", justifyContent: "center",
                  width: 26, height: 26, padding: 0,
                  background: "none",
                  border: "none",
                  color: "var(--text-dim)",
                  cursor: explorerUploadBusy ? "default" : "pointer",
                  borderRadius: 5,
                  flexShrink: 0,
                  opacity: explorerUploadBusy ? 0.6 : 1,
                  transition: "color 0.3s, background 0.3s",
                }}
                onMouseEnter={(e) => { if (explorerUploadBusy) return; e.currentTarget.style.color = "var(--text-muted)"; e.currentTarget.style.background = "var(--bg-hover)"; }}
                onMouseLeave={(e) => { if (explorerUploadBusy) return; e.currentTarget.style.color = "var(--text-dim)"; e.currentTarget.style.background = "none"; }}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <path d="m17 8-5-5-5 5" />
                  <path d="M12 3v12" />
                </svg>
              </button>
            )}
            <button
              onClick={() => {
                if (onExplorerRefresh) onExplorerRefresh();
                else setExplorerKey((k) => k + 1);
                setExplorerRefreshDone(true);
                if (explorerRefreshTimerRef.current) clearTimeout(explorerRefreshTimerRef.current);
                explorerRefreshTimerRef.current = setTimeout(() => setExplorerRefreshDone(false), 2000);
              }}
              title="Refresh explorer"
              style={{
                display: "flex", alignItems: "center", justifyContent: "center",
                width: 26, height: 26, padding: 0, marginRight: 6,
                background: explorerRefreshDone ? "rgba(74,222,128,0.18)" : "none",
                border: "none",
                color: explorerRefreshDone ? "#4ade80" : "var(--text-dim)",
                cursor: "pointer",
                borderRadius: 5,
                flexShrink: 0,
                transition: "color 0.3s, background 0.3s",
              }}
              onMouseEnter={(e) => { if (explorerRefreshDone) return; e.currentTarget.style.color = "var(--text-muted)"; e.currentTarget.style.background = "var(--bg-hover)"; }}
              onMouseLeave={(e) => { if (explorerRefreshDone) return; e.currentTarget.style.color = "var(--text-dim)"; e.currentTarget.style.background = "none"; }}
            >
              {explorerRefreshDone ? (
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#4ade80" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              ) : (
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                  <path d="M3 3v5h5" />
                </svg>
              )}
            </button>
          </div>
          {explorerOpen && (
            <div style={{ flex: 1, overflowY: "auto", overflowX: "hidden" }}>
              <FileExplorer
                ref={fileExplorerRef}
                key={botFolder ? checkout : "project"}
                cwd={checkout ?? workspace}
                onOpenFile={openExplorerFile}
                refreshKey={explorerKey}
                onAtMention={botCheckout && onAtMention ? (path, dir) => onAtMention(`${botCheckout}/${path}`, dir) : onAtMention}
                onAtMentions={botCheckout && onAtMentions ? (paths) => onAtMentions(paths.map((path) => `${botCheckout}/${path}`)) : onAtMentions}
                onUploadBusyChange={setExplorerUploadBusy}
                onPathRenamed={onExplorerPathRenamed}
                onPathDeleted={onExplorerPathDeleted}
                revealRequest={explorerRevealRequest}
              />
            </div>
          )}
        </div>
        </>
      )}
      {groupEditor && <SessionGroupEditor group={groupEditor.group} projectRoot={groupEditor.projectRoot} sessions={allSessions} groups={groups}
        onClose={() => setGroupEditor(null)} onSaved={() => selectSessionView("groups")} />}
    </div>
  );
}

const SessionTreeItem = memo(function SessionTreeItem({
  node,
  groupCandidates,
  expandForQuery,
  revealRequest,
  onRevealHandled,
  selectedSessionId,
  runningSessionIds,
  unreadSessionIds,
  onSelectSession,
  onRenamed,
  onSessionDeleted,
  depth,
}: {
  node: SessionTreeNode;
  groupCandidates: SessionInfo[];
  expandForQuery?: string;
  revealRequest?: { id: string; key: number } | null;
  onRevealHandled?: () => void;
  selectedSessionId: string | null;
  runningSessionIds: Set<string>;
  unreadSessionIds: Set<string>;
  onSelectSession: (s: SessionInfo) => void;
  onRenamed?: () => void;
  onSessionDeleted?: (id: string) => void;
  depth: number;
}) {
  const [collapsed, setCollapsed] = useSessionListCollapse(`tree:${node.session.id}`, expandForQuery);
  useEffect(() => {
    if (!revealRequest) return;
    const pending = [...node.children];
    while (pending.length) {
      const child = pending.pop()!;
      if (child.session.id === revealRequest.id) { setCollapsed(false); return; }
      pending.push(...child.children);
    }
  }, [node, revealRequest, setCollapsed]);
  const hasChildren = node.children.length > 0;
  const toggleCollapsed = useCallback(() => setCollapsed(!collapsed), [collapsed, setCollapsed]);

  return (
    <div>
      <div style={{ position: "relative" }}>
        {/* Indent line for child sessions */}
        {depth > 0 && (
          <div style={{
            position: "absolute",
            left: depth * 12 + 6,
            top: 0, bottom: 0,
            width: 1,
            background: "var(--border)",
            pointerEvents: "none",
          }} />
        )}
        <SessionItem
          session={node.session}
          groupCandidates={groupCandidates}
          revealKey={revealRequest?.id === node.session.id ? revealRequest.key : undefined}
          onRevealHandled={onRevealHandled}
          isSelected={node.session.id === selectedSessionId}
          isRunning={runningSessionIds.has(node.session.id)}
          isUnread={unreadSessionIds.has(node.session.id)}
          onSelect={onSelectSession}
          onRenamed={onRenamed}
          onDeleted={onSessionDeleted}
          depth={depth}
          hasChildren={hasChildren}
          collapsed={collapsed}
          onToggleCollapse={toggleCollapsed}
        />
      </div>
      {hasChildren && !collapsed && (
        <div>
          {node.children.map((child) => (
            <SessionTreeItem
              key={child.session.id}
              node={child}
              groupCandidates={groupCandidates}
              expandForQuery={expandForQuery}
              revealRequest={revealRequest}
              onRevealHandled={onRevealHandled}
              selectedSessionId={selectedSessionId}
              runningSessionIds={runningSessionIds}
              unreadSessionIds={unreadSessionIds}
              onSelectSession={onSelectSession}
              onRenamed={onRenamed}
              onSessionDeleted={onSessionDeleted}
              depth={depth + 1}
            />
          ))}
        </div>
      )}
    </div>
  );
});

function SessionViewButton({ view, active, onClick }: { view: "tree" | "recent" | "groups"; active: boolean; onClick: () => void }) {
  const isTree = view === "tree";
  const label = view === "groups" ? "Session groups" : isTree ? "Tree view" : "Recent sessions";
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={active}
      title={view === "groups" ? "Group conversations by feature" : isTree ? "Show fork hierarchy" : "Show latest activity first"}
      onClick={onClick}
      style={{
        width: 25,
        height: 21,
        display: "grid",
        placeItems: "center",
        padding: 0,
        border: 0,
        borderRadius: 4,
        background: active ? "var(--bg-selected)" : "transparent",
        color: active ? "var(--accent)" : "var(--text-dim)",
        cursor: "pointer",
      }}
    >
      {view === "groups" ? <Folder size={13} /> : isTree ? (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 2.5v8M3 5.5h4M7 5.5v3M7 8.5h4" />
          <circle cx="3" cy="2.5" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="7" cy="5.5" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="11" cy="8.5" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="3" cy="11.5" r="1.2" fill="currentColor" stroke="none" />
        </svg>
      ) : (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
          <path d="M5 3h8M5 8h8M5 13h8" />
          <circle cx="2.5" cy="3" r=".9" fill="currentColor" stroke="none" />
          <circle cx="2.5" cy="8" r=".9" fill="currentColor" stroke="none" />
          <circle cx="2.5" cy="13" r=".9" fill="currentColor" stroke="none" />
        </svg>
      )}
    </button>
  );
}

const SessionItem = memo(function SessionItem({
  session,
  groupCandidates,
  isSelected,
  isRunning,
  isUnread,
  onSelect,
  onRenamed,
  onDeleted,
  depth = 0,
  hasChildren = false,
  collapsed = false,
  onToggleCollapse,
  listOrigin,
  revealKey,
  onRevealHandled,
}: {
  session: SessionInfo;
  groupCandidates: SessionInfo[];
  revealKey?: number;
  onRevealHandled?: () => void;
  isSelected: boolean;
  isRunning?: boolean;
  isUnread?: boolean;
  onSelect: (session: SessionInfo) => void;
  onRenamed?: () => void;
  onDeleted?: (id: string) => void;
  depth?: number;
  hasChildren?: boolean;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  listOrigin?: { isFork: boolean; label: string; title: string };
}) {
  const { useSessionGroupSnapshot } = sessionGroupsFor(useWorkspaceScope());
  const replyRequested = useWorkspaceStatusSelector((snapshot) => snapshot.notifications?.find((entry) => entry.kind === "pi" && entry.targetId === session.id && entry.replyPending)?.detail ?? null);
  const groups = useSessionGroupSnapshot(), group = sessionGroupFor(session, groups);
  const [moving, setMoving] = useState(false);
  const fullTitle = getSessionDisplayTitle(session), title = session.bot && !group ? botSessionTitle(fullTitle) : fullTitle, project = session.projectRoot ?? session.cwd;
  const waits = replyRequested && !isRunning;
  return <>
    <ChatRow chat={{ engine: "pi", id: session.id, cwd: session.cwd, projectRoot: session.projectRoot, title }} givenName={session.name ?? ""} archived={Boolean(session.archived)} selected={isSelected} at={session.modified} depth={depth}
      status={isRunning ? "running" : waits ? "approval" : isUnread ? "unread" : null}
      tooltip={[title, `Project: ${project}`, `Working directory: ${session.cwd}`, group && `Group: ${group.name}`, session.worktreeBranch && `Worktree: ${session.worktreeBranch}`, listOrigin?.title, `${session.modified} · ${session.messageCount} messages`].filter(Boolean).join("\n")}
      leading={(depth > 0 || listOrigin?.isFork) && <GitFork size={12} color="var(--text-dim)" aria-label="Fork" />}
      detail={waits ? <span title={replyRequested} style={{ color: getProductStatus("approval").color, fontWeight: 600 }}>Reply requested</span>
        : listOrigin ? listOrigin.label : [sessionProjectLabel(project), group?.name, session.worktreeBranch, `${session.messageCount} msgs`].filter(Boolean).join(" · ")}
      menu={<MenuButton onClick={() => setMoving(true)}>{group ? `Group: ${group.name}…` : "Move to group…"}</MenuButton>}
      trailing={hasChildren && <button type="button" className="chat-row-arrow" aria-expanded={!collapsed} title={collapsed ? "Expand forks" : "Collapse forks"} onClick={onToggleCollapse}><ChevronDown size={13} aria-hidden="true" /></button>}
      revealKey={revealKey} onRevealed={onRevealHandled} onOpen={() => onSelect(session)}
      onChanged={(action) => { if (action === "delete") onDeleted?.(session.id); else onRenamed?.(); }} />
    {moving && <SessionGroupMove session={session} sessions={groupCandidates} groups={groups} onClose={() => setMoving(false)} />}
  </>;
});

const sessionSidebarFor = workspaceService(scope => {
  const { workspaceStorage } = scope;
  function loadUnreadSessionIds(): Set<string> {
    if (typeof window === "undefined") return new Set();
    try {
      const raw = workspaceStorage.getItem(UNREAD_SESSIONS_STORAGE_KEY);
      if (!raw) return new Set();
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) return new Set(parsed.filter((id): id is string => typeof id === "string"));
      return new Set();
    } catch {
      return new Set();
    }
  }

  function saveUnreadSessionIds(ids: Set<string>): void {
    if (typeof window === "undefined") return;
    try {
      if (ids.size === 0) workspaceStorage.removeItem(UNREAD_SESSIONS_STORAGE_KEY);
      else workspaceStorage.setItem(UNREAD_SESSIONS_STORAGE_KEY, JSON.stringify([...ids]));
    } catch {
      // ignore storage quota / privacy-mode errors
    }
  }

  return { loadUnreadSessionIds, saveUnreadSessionIds };
});
