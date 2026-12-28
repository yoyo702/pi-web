"use client";
import { Columns2 } from "lucide-react";
import { paneProps, type ChatPair } from "@/components/workspace/CenterWorkspace";
import { Transfer, chatPorts, type Handoff } from "@/components/composer/ChatBridge";
import { WorkspaceGitStatus } from "./hub/HubStatus";

import { archivedProjectsFor } from "@/hooks/useArchivedProjects";
import { sessionNetworkFor } from "@/lib/session-network";
import { workspaceStatusFor } from "@/hooks/useWorkspaceStatus";
import { recentFilesFor } from "@/hooks/useRecentFiles";
import { draftStoreFor } from "@/lib/draft-store";
import { hubEmbedFor } from "@/lib/hub-embed";
import { activityNotificationsFor } from "@/lib/activity-notifications";
import { favoriteFilesFor } from "@/hooks/useFavoriteFiles";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { workspaceService } from "@/lib/workspace-scope";
import { startVisiblePoll } from "@/lib/visible-poll";

import { useSyncExternalStore, useState, useContext, useCallback, useReducer, useRef, useEffect, useLayoutEffect, useMemo } from "react";
import { NetworkNotice } from "./NetworkNotice";
import { observeRequests } from "@/lib/network-metrics";
import dynamic from "next/dynamic";
import { useRouter, useSearchParams } from "next/navigation";
import { useGlobalKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import { hasVisibleModal } from "@/lib/escape-abort";
import { SessionSidebar } from "./SessionSidebar";
import { ProjectRail } from "./ProjectRail";
import { ProjectBottomBar } from "./ProjectBottomBar";
import { useBottomBar } from "@/hooks/useBottomBar";
import { useBots } from "@/hooks/useBots";
import { botIdOfWorkspace, isBotWorkspace, type BotChat, type BotView } from "@/lib/bot-types";
import { BotPage, NewBotPage, type BotPageId } from "./bots/BotPage";
import { BotPanel, type BotPanelTab } from "./bots/BotPanel";
import { fetchJsonFor } from "@/lib/fetch-json";
import { HubObscured, useHubPresence } from "@/hooks/useHubNotifications";
import { useHubEmbed } from "@/hooks/useHubEmbed";
import { useHubChoice, useHubProjects } from "@/hooks/useHubProjects";

import { BOTTOM_BAR_MAX } from "@/lib/bottom-bar";
import { useProjectGitStatus } from "@/hooks/useProjectGitStatus";
import { ProjectChats } from "./ProjectChats";
import { NewAgentDialog } from "./agents/NewAgentDialog";
import { dialogOverlayStyle } from "./agents/ConfirmDialog";
import { useDialogEscape } from "./agents/use-dialog-escape";
import { TabBar } from "./TabBar";
import { claudeChatTabId, codexChatTabId, fileTabId, tabAgent, terminalTabId, DEV_TASKS_TAB_ID, GIT_REVIEW_TAB_ID, turnChangesTabId, type CenterTab, type DevTasksTarget, type ClaudeChatTab, type ClaudePermissionMode, type CodexChatTab, type Tab, type TabStatus, type TerminalTab } from "@/lib/workspace/tabs";
import type { AgentRevealRequest } from "./agents/AgentsPanel";
import { centerReducer, sideReducer, initialCenterState, initialSideState, type TerminalSplit } from "@/lib/workspace/panel-state";
import { loadCenterState, saveCenterState, loadSideState, saveSideState, type SideSnapshotCache } from "@/lib/workspace/panel-storage";
import { getMissingSplitTerminalTabs } from "@/lib/terminal-restore";
import { CenterWorkspace } from "./workspace/CenterWorkspace";
import { SidePanel } from "./workspace/SidePanel";
import { TopBar } from "./workspace/TopBar";
import { TerminalTabView, CodexChatTabView, ClaudeChatTabView, DevTasksTabView, FileTabView, GitTabView, TurnChangesTabView } from "./workspace/tab-views";
import { WorkspaceActionsProvider, type ClaudeChatTarget, type ClaudeForkTarget, type CodexChatTarget, type WorkspaceActions } from "./workspace/WorkspaceActions";

// Heavy on-demand panels are declared in ./workspace/tab-views (dynamic,
// ssr: false) so they stay out of the initial chat bundle.
const SettingsPanel = dynamic(() => import("./SettingsPanel").then((m) => m.SettingsPanel), { ssr: false });
import { ProductStatusDot } from "./ProductStatus";
import { UnreadNotificationBadge } from "./RecentNotifications";
import { ActivityCenter } from "./ActivityCenter";
import { QuickSwitcher } from "./QuickSwitcher";
import type { SettingsSection } from "@/lib/settings-sections";
import { useTheme } from "@/hooks/useTheme";
import { useIsMobile } from "@/hooks/useIsMobile";
import { getFileDirectory, getFileName } from "@/lib/file-paths";
import { randomId } from "@/lib/random-id";

import { buildAtMentionText, buildFileAtMentionsText, buildFileLineMentionText } from "@/lib/file-fuzzy";
import { getInitialNavigation } from "@/lib/initial-navigation";
import type { SessionInfo, SessionTreeNode } from "@/lib/types";
import type { ChatInputHandle } from "./ChatInput";
import type { TerminalProvider, TerminalSession } from "@/lib/agents/terminal";
import type { TerminalConnectionState } from "@/hooks/useTerminalSocket";
import { useWorkspaceTerminals } from "@/hooks/useWorkspaceTerminals";
import { usePanelResize } from "@/hooks/usePanelResize";
import { useSessionMeta } from "@/hooks/useSessionMeta";
import { useMobileOverlayHistory } from "@/hooks/useMobileOverlayHistory";
import { useProjectWorkspaces } from "@/hooks/useProjectWorkspaces";
import { useArchivedProjects } from "@/hooks/useArchivedProjects";
import { useWorkspaceActivity } from "@/hooks/useWorkspaceActivity";

import { useWorkspaceStatusSelector } from "@/hooks/useWorkspaceStatus";
import { useChatStorage } from "@/hooks/useChatStorage";
import { ServerRestartNotice } from "./ServerRestartNotice";
import { ServerMemoryNotice } from "./ServerMemoryNotice";
import { PendingRepliesNotice } from "./ReplyReminder";
import { busyChatForTab, type BusyChat } from "@/lib/chat-tab-close";
import { claudeReopenSettings, codexReopenSettings } from "@/lib/chat-reopen";
import { activityTotals } from "@/lib/activity-center";
import { notificationOpenWorkspace, notificationTarget, unreadNotificationsForTab } from "@/lib/activity-notifications";
import { Activity, ArrowLeft, Bot, CheckSquare, ChevronDown, Files, GitBranch, Maximize2, Minimize2, PanelLeftOpen, PanelRightClose, PanelRightOpen, PanelsTopLeft, Plus, TerminalSquare, X } from "lucide-react";
import { projectLabel, upsertProjectWorkspace, type ActivationResult, type ProjectWorkspace } from "@/lib/project-workspaces";
import { getProductStatus } from "@/lib/product-status";
import { windowTitle } from "@/lib/window-title";
import { confirmAction } from "@/lib/confirm-action";
import { createDiscardQuestion } from "@/lib/discard-question";
import { agentsAreWorking, type ActivityTarget } from "@/lib/rail-activity";

const rightPanelHeaderButtonStyle: React.CSSProperties = { width: 36, height: 36, display: "grid", placeItems: "center", padding: 0, border: 0, borderLeft: "1px solid var(--border)", background: "transparent", color: "var(--text-muted)", cursor: "pointer" };
const rightPanelToolMenuStyle: React.CSSProperties = { position: "absolute", zIndex: 500, top: 38, right: 2, width: 190, display: "grid", gap: 2, padding: 5, border: "1px solid var(--border)", borderRadius: 8, background: "var(--bg-panel)", boxShadow: "0 14px 36px rgba(0,0,0,.26)" };
const rightPanelToolItemStyle: React.CSSProperties = { minHeight: 32, display: "flex", alignItems: "center", gap: 8, padding: "0 9px", border: 0, borderRadius: 5, background: "transparent", color: "var(--text)", cursor: "pointer", font: "12px/1.2 inherit", textAlign: "left" };

/** What to open in another project's side panel once it is active. */
type SideOpenTarget = { kind: "file"; path: string } | { kind: "git" } | ({ kind: "dev-tasks" } & DevTasksTarget);

/** Settings the caller knows; merging an unknown one would wipe what an open tab saved. */
function definedOnly<T extends Record<string, unknown>>(values: T): Partial<T> {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as Partial<T>;
}

/** Runs `next` once a project record succeeded; stays synchronous unless a dialog made it a Promise. */
function afterRecorded(recorded: boolean | Promise<boolean>, next: () => boolean): boolean | Promise<boolean> {
  return typeof recorded === "boolean" ? recorded && next() : recorded.then((ok) => ok && next());
}

export function AppShell() {
  const scope = useWorkspaceScope();
  const { fetch, workspaceStorage, workspaceMachine, workspaceApi } = scope;
  const { restoreArchivedProject, archiveProjectWorkspace } = archivedProjectsFor(scope);
  const { replaceProjectUrl, fetchFreshSessionInfo } = appShellFor(scope);
  const { readSessionList, readSessionListWithin } = sessionNetworkFor(scope);
  const { workspaceStatusStore } = workspaceStatusFor(scope);
  const { recordRecentFile } = recentFilesFor(scope);
  const { getDraft, setDraft } = draftStoreFor(scope);
  const { sendToHub } = hubEmbedFor(scope);
  const { markNotificationsRead } = activityNotificationsFor(scope);
  const { toggleFavoriteFile } = favoriteFilesFor(scope);

  useEffect(observeRequests, []);
  const chatStorage = useChatStorage();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [initialNavigation] = useState(() => getInitialNavigation(searchParams));
  const [activeCwd, setActiveCwd] = useState<string | null>(null);
  const {
    projectWorkspaces, setProjectWorkspaces, activeProjectId, setActiveProjectId, projectWorkspacesHydrated,
    rememberRecentProject,
    projectSyncError, refreshProjects,
    reorderProjectWorkspaces: handleReorderProjectWorkspaces,
    renameProjectWorkspace: handleRenameProjectWorkspace,
    togglePinnedProjectWorkspace: handleTogglePinnedProjectWorkspace,
  } = useProjectWorkspaces();
  // Bots are no projects: only what looks across everything (activity, conversations, search) gets both.
  const bots = useBots();
  const projects = useMemo(() => projectWorkspaces.filter((workspace) => !isBotWorkspace(workspace.id)), [projectWorkspaces]);
  const places = useMemo(() => [...projects, ...bots.map((bot): ProjectWorkspace => ({
    id: bot.workspace, projectRoot: bot.workspace, cwd: bot.workspace, sessionId: null, lastActive: 0, ...projectWorkspaces.find((workspace) => workspace.id === bot.workspace), label: bot.name,
  }))], [bots, projects, projectWorkspaces]);
  const [projectSelectionDismissed, setProjectSelectionDismissed] = useState(false);
  const [sidebarCwdResetKey, setSidebarCwdResetKey] = useState(0);
  const { isDark, toggleTheme } = useTheme();
  const isMobile = useIsMobile();
  const [selectedSession, setSelectedSession] = useState<SessionInfo | null>(null);
  // When user clicks +, we only store the cwd — no fake session id
  const [newSessionCwd, setNewSessionCwd] = useState<string | null>(null);
  const [initialCwdStatus, setInitialCwdStatus] = useState<"idle" | "validating" | "ready" | "error">(
    () => initialNavigation.requestedCwd ? "validating" : "idle",
  );
  const [initialCwdError, setInitialCwdError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [sessionKey, setSessionKey] = useState(0);
  const [explorerRefreshKey, setExplorerRefreshKey] = useState(0);
  const [modelsRefreshKey, setModelsRefreshKey] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // A Bot's settings take the whole area beside the rail; its panel sits beside its chats.
  const [botPage, setBotPage] = useState<{ id: string; page: BotPageId } | null>(null);
  const botPageDirty = useRef(false);
  const noteBotPageDirty = useCallback((dirty: boolean) => { botPageDirty.current = dirty; }, []);
  const [botPanel, setBotPanel] = useState<BotPanelTab | null>("tasks");
  /** What to open in a Bot once its tabs are loaded: a chat, or an empty one. */
  const [botOpening, setBotOpening] = useState<{ workspace: string; chat: BotChat | null; draft?: string } | null>(null);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("general");
  const [quickSwitcherOpen, setQuickSwitcherOpen] = useState(false);
  const [syncHost, setSyncHost] = useState<HTMLDivElement | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [mobileSidebarReady, setMobileSidebarReady] = useState(false);
  const [mobileSidebarModule, setMobileSidebarModule] = useState<"sessions" | "agents" | "explorer">("sessions");
  const [mobileExplorerRevealKey, setMobileExplorerRevealKey] = useState(0);
  const [worktreeRequest,requestWorktrees]=useState(0);
  const [explorerRevealRequest, setExplorerRevealRequest] = useState<{ path: string; key: number } | null>(null);
  const [piRevealRequest, setPiRevealRequest] = useState<{ id: string; key: number } | null>(null);
  const [agentRevealRequest, setAgentRevealRequest] = useState<AgentRevealRequest | null>(null);
  // On mobile the sidebar is an overlay drawer; hide it by default so the chat
  // is visible on load. Runs once the breakpoint resolves after hydration.
  useEffect(() => {
    if (isMobile) setSidebarOpen(false);
  }, [isMobile]);
  useEffect(() => {
    setMobileSidebarReady(true);
  }, []);
  const chatInputRef = useRef<ChatInputHandle | null>(null);

  // Branch navigator state — populated by ChatWindow via onBranchDataChange
  const [branchTree, setBranchTree] = useState<SessionTreeNode[]>([]);
  const [branchActiveLeafId, setBranchActiveLeafId] = useState<string | null>(null);
  const branchLeafChangeFnRef = useRef<((leafId: string | null) => void) | null>(null);

  const handleBranchDataChange = useCallback((tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void) => {
    setBranchTree(tree);
    setBranchActiveLeafId(activeLeafId);
    branchLeafChangeFnRef.current = onLeafChange;
  }, []);

  const handleBranchLeafChange = useCallback((leafId: string | null) => {
    branchLeafChangeFnRef.current?.(leafId);
  }, []);

  const [systemPrompt, setSystemPrompt] = useState<string | null>(null);

  const handleSystemPromptChange = useCallback((prompt: string | null) => {
    setSystemPrompt(prompt);
  }, []);

  // The system prompt is only known once the session's agent is running.
  // Opening a saved session does not start it (that parses the whole session
  // file), so the System panel starts it on demand instead of asking the user
  // to send a message first.
  const [systemPromptLoading, setSystemPromptLoading] = useState(false);
  const selectedSessionIdRef = useRef<string | null>(null);
  selectedSessionIdRef.current = selectedSession?.id ?? null;
  const loadSystemPrompt = useCallback(async (sessionId: string) => {
    setSystemPromptLoading(true);
    try {
      const response = await fetch(`/api/agent/${encodeURIComponent(sessionId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "get_state" }),
      });
      const body = await response.json().catch(() => ({})) as { data?: { systemPrompt?: unknown } };
      if (response.ok && typeof body.data?.systemPrompt === "string" && selectedSessionIdRef.current === sessionId) {
        setSystemPrompt(body.data.systemPrompt);
      }
    } catch {
      // Leave the prompt unknown; the panel keeps its "send a message" hint.
    } finally {
      setSystemPromptLoading(false);
    }
  }, [fetch]);

  // Single active panel — only one dropdown open at a time
  const [activeTopPanel, setActiveTopPanel] = useState<"branches" | "system" | "session" | null>(null);
  const [activityCenterOpen, setActivityCenterOpen] = useState(false);

  const toggleTopPanel = useCallback((panel: "branches" | "system" | "session") => {
    if (isMobile) setSidebarOpen(false);
    const opening = activeTopPanel !== panel;
    setActiveTopPanel(opening ? panel : null);
    if (opening && panel === "system" && systemPrompt === null && selectedSession && !systemPromptLoading) {
      void loadSystemPrompt(selectedSession.id);
    }
  }, [activeTopPanel, isMobile, loadSystemPrompt, selectedSession, systemPrompt, systemPromptLoading]);

  const openSessionStatsPanel = useCallback(() => {
    if (isMobile) setSidebarOpen(false);
    setActiveTopPanel("session");
  }, [isMobile]);

  const handleSidebarToggle = useCallback(() => {
    if (isMobile) setActiveTopPanel(null);
    setSidebarOpen((open) => !open);
  }, [isMobile]);

  // Center workspace (per cwd) and right panel (per project) state. See
  // lib/workspace/panel-state.ts for the transitions.
  const [center, dispatchCenter] = useReducer(centerReducer, undefined, initialCenterState);
  const [side, dispatchSide] = useReducer(sideReducer, undefined, initialSideState);
  const [centerHydratedCwd, setCenterHydratedCwd] = useState<string | null>(null);
  const [sideHydratedProject, setSideHydratedProject] = useState<string | null>(null);
  const sideCacheRef = useRef<SideSnapshotCache>(new Map());
  const { tabs: workspaceTabs, activeId: activeWorkspaceTabId, split: terminalSplit } = center;
  const { tabs: fileTabs, activeId: activeFileTabId, open: rightPanelOpen } = side;
  const activeAgent = useMemo(() => {
    const tab = workspaceTabs.find((candidate) => candidate.id === activeWorkspaceTabId);
    return (tab && tabAgent(tab)) ?? undefined;
  }, [workspaceTabs, activeWorkspaceTabId]);
  // File tabs in the side panel are not kept mounted the way center-workspace
  // tabs are (see workspace/SidePanel.tsx) — switching away from, or closing,
  // a dirty file tab would otherwise discard its draft silently. FileTabView
  // reports dirty state up via onDirtyChange; confirmDiscardFileTab gates
  // every action that would drop the active tab's editor. Permission alone
  // clears nothing: the editor reports that when it really goes.
  const dirtyFileTabsRef = useRef<Set<string>>(new Set());
  const [dirtyTabId, setDirtyTabId] = useState<string>();
  const handleFileTabDirtyChange = useCallback((tabId: string, dirty: boolean) => {
    setDirtyTabId(current => dirty ? tabId : current === tabId ? undefined : current);
    if (dirty) dirtyFileTabsRef.current.add(tabId);
    else dirtyFileTabsRef.current.delete(tabId);
  }, []);
  const confirmDiscardFileTab = useCallback(async (tabId: string): Promise<boolean> => {
    if (!dirtyFileTabsRef.current.has(tabId)) return true;
    const tab = side.tabs.find((t) => t.id === tabId);
    return confirmAction(`Discard unsaved changes to ${tab?.label ?? "this file"}?`);
  }, [side.tabs]);
  // Switching or closing the active project hydrates/clears the *entire*
  // side-panel tab set for the new project scope (see the activeProjectId
  // layout effect above), which would silently drop every dirty file tab at
  // once rather than just the active one — confirmDiscardFileTab alone only
  // guards a single tab. Gate every user-initiated project switch/close with
  // this instead, passing the switch's token. What then leaves the project
  // clears the set, together with the project change.
  const projectSwitchTokenRef = useRef(0);
  /** Token of the switch whose folder the server is still checking; 0 for none. */
  const projectCheckRef = useRef(0);
  const [confirmLeavingProject] = useState(() => createDiscardQuestion({ unsaved: () => dirtyFileTabsRef.current.size, latest: () => projectSwitchTokenRef.current }));
  const setRightPanelOpen = useCallback((open: boolean) => dispatchSide({ type: "setOpen", open }), []);
  const setTerminalSplit = useCallback((split: TerminalSplit | null | ((current: TerminalSplit | null) => TerminalSplit | null)) => dispatchCenter({ type: "setSplit", split }), []);
  const activateWorkspaceTab = useCallback((id: string) => dispatchCenter({ type: "activate", id }), []);
  const splitRestoreAttemptRef = useRef<string | null>(null);

  useEffect(() => {
    splitRestoreAttemptRef.current = null;
    dispatchCenter({ type: "hydrate", state: activeCwd ? loadCenterState(workspaceStorage, activeCwd) : initialCenterState() });
    setCenterHydratedCwd(activeCwd);
  }, [activeCwd, workspaceStorage]);
  const centerHydratedCwdRef = useRef(centerHydratedCwd);
  useEffect(() => { centerHydratedCwdRef.current = centerHydratedCwd; }, [centerHydratedCwd]);
  useEffect(() => {
    if (activeCwd && centerHydratedCwd === activeCwd) saveCenterState(workspaceStorage, activeCwd, center);
  }, [activeCwd, center, centerHydratedCwd, workspaceStorage]);
  // Layout effects so a project switch never paints the previous project's tabs.
  useLayoutEffect(() => {
    dispatchSide({ type: "hydrate", state: activeProjectId ? loadSideState(workspaceStorage, activeProjectId, sideCacheRef.current) : initialSideState() });
    setSideHydratedProject(activeProjectId);
  }, [activeProjectId, workspaceStorage]);
  useLayoutEffect(() => {
    if (activeProjectId && sideHydratedProject === activeProjectId) saveSideState(workspaceStorage, activeProjectId, side, sideCacheRef.current);
  }, [activeProjectId, side, sideHydratedProject, workspaceStorage]);
  // Project switches save synchronously before the scope changes.
  const panelSnapshotRef = useRef({ activeCwd, activeProjectId, center, side, centerHydratedCwd, sideHydratedProject });
  panelSnapshotRef.current = { activeCwd, activeProjectId, center, side, centerHydratedCwd, sideHydratedProject };
  const persistCurrentProjectPanels = useCallback(() => {
    const current = panelSnapshotRef.current;
    if (current.activeCwd && current.centerHydratedCwd === current.activeCwd) saveCenterState(workspaceStorage, current.activeCwd, current.center);
    if (current.activeProjectId && current.sideHydratedProject === current.activeProjectId) saveSideState(workspaceStorage, current.activeProjectId, current.side, sideCacheRef.current);
  }, [workspaceStorage]);
  const [activeTerminalPaneId, setActiveTerminalPaneId] = useState<string | null>(null);
  const { terminals: terminalList, loaded: terminalsLoaded, update: updateTerminals } = useWorkspaceTerminals(activeCwd ?? "");
  const terminals = useMemo(() => Object.fromEntries(terminalList.map((terminal) => [terminal.id, terminal])), [terminalList]);
  const [newTerminalProvider, setNewTerminalProvider] = useState<TerminalProvider | null>(null);
  const [pendingTerminalClose, setPendingTerminalClose] = useState<{ tabId: string; terminal: TerminalSession } | null>(null);
  const [terminalCloseBusy, setTerminalCloseBusy] = useState(false);
  const [terminalCloseError, setTerminalCloseError] = useState<string | null>(null);
  const codexRuntimes = useWorkspaceStatusSelector((snapshot) => snapshot.codexRuntimes);
  const claudeRuntimes = useWorkspaceStatusSelector((snapshot) => snapshot.claudeRuntimes);
  const [pendingChatClose, setPendingChatClose] = useState<{ tabId: string; label: string; chat: BusyChat } | null>(null);
  // Bulk close (Close Others / Close All): busy tab ids still waiting behind
  // the one currently shown in pendingTerminalClose/pendingChatClose. Those
  // two are single-slot, so only one confirmation dialog is ever mounted;
  // this queue is what lets bulk-close confirm the rest one at a time
  // instead of losing all but the last busy tab.
  const [pendingCloseQueue, setPendingCloseQueue] = useState<string[]>([]);
  const [terminalRestartingId, setTerminalRestartingId] = useState<string | null>(null);
  const [terminalRestartError, setTerminalRestartError] = useState<string | null>(null);
  const terminalRestoreInFlightRef = useRef(new Set<string>());
  const [terminalRestoreErrors, setTerminalRestoreErrors] = useState<Record<string, string>>({});
  const closeMobileOverlays = useCallback(() => {
    setSidebarOpen(false);
    setRightPanelOpen(false);
    setActiveTopPanel(null);
  }, [setRightPanelOpen]);
  const { prepare: prepareMobileOverlayHistory, consumeForNavigation: consumeMobileOverlayForNavigation } = useMobileOverlayHistory({
    isMobile,
    ready: mobileSidebarReady,
    overlayOpen: sidebarOpen || rightPanelOpen,
    onBack: closeMobileOverlays,
  });
  // Collapse the center chat column to give the right panel the full width
  // (a "focus the file/git view" mode). Only meaningful while the right panel
  // is open, so reopening later never leaves both main columns hidden.
  const [chatCollapsed, setChatCollapsed] = useState(false);
  const [rightPanelFullscreen, setRightPanelFullscreen] = useState(false);
  const [rightPanelMenuOpen, setRightPanelMenuOpen] = useState(false);
  const rightPanelMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!rightPanelMenuOpen && !rightPanelFullscreen) return;
    const onPointerDown = (event: PointerEvent) => { if (rightPanelMenuOpen && !rightPanelMenuRef.current?.contains(event.target as Node)) setRightPanelMenuOpen(false); };
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") { setRightPanelMenuOpen(false); setRightPanelFullscreen(false); } };
    document.addEventListener("pointerdown", onPointerDown); document.addEventListener("keydown", onKeyDown);
    return () => { document.removeEventListener("pointerdown", onPointerDown); document.removeEventListener("keydown", onKeyDown); };
  }, [rightPanelFullscreen, rightPanelMenuOpen]);
  useEffect(() => { if (!rightPanelOpen) { setRightPanelFullscreen(false); setRightPanelMenuOpen(false); } }, [rightPanelOpen]);
  useEffect(() => { if (!rightPanelOpen) setChatCollapsed(false); }, [rightPanelOpen]);

  const restoreChat = useCallback(() => setChatCollapsed(false), []);
  const { layoutRootRef, layoutStyle, isResizing, beginSidebarResize, beginRightPanelResize, restoreChatFromResize } = usePanelResize({ onRestoreChat: restoreChat });

  const chatHidden = chatCollapsed && rightPanelOpen && !isMobile;
  // Same @mention format as the chat input's @ autocomplete, so the agent's
  // read tool resolves it the same way (it strips the @ prefix).
  const handleAtMention = useCallback((relativePath: string, isDir: boolean) => {
    chatInputRef.current?.insertText(buildAtMentionText(relativePath, isDir));
  }, []);

  const handleAtMentions = useCallback((relativePaths: string[]) => {
    const mentions = buildFileAtMentionsText(relativePaths);
    if (mentions) chatInputRef.current?.insertText(mentions);
  }, []);

  const handleFileLineMention = useCallback((relativePath: string, startLine: number, endLine: number) => {
    chatInputRef.current?.insertText(buildFileLineMentionText(relativePath, startLine, endLine));
  }, []);

  const { embedded: inHub, machineName, barProjects: hubBarProjects, barFull: hubBarFull } = useHubEmbed();
  const hubChoice = useHubChoice();
  const { chosenByHub, isOpening: isOpeningForHub } = hubChoice;
  const initialSessionId = chosenByHub ? null : initialNavigation.sessionId;
  // True once the initial ?session= URL param has been resolved (or confirmed absent)
  const [initialSessionRestored, setInitialSessionRestored] = useState<boolean>(() => !initialSessionId);
  // Suppresses sessionKey bump in handleCwdChange during the initial URL restore
  const suppressCwdBumpRef = useRef(false);
  const projectValidation = useRef<AbortController | null>(null);
  const activatedCwd = useRef<string | null>(null);
  const sidebarSessions = useRef<SessionInfo[]>([]);
  const handleSessionsLoaded = useCallback((sessions: SessionInfo[]) => {
    sidebarSessions.current = sessions;
  }, []);
  useEffect(() => () => projectValidation.current?.abort(), []);

  // Central choke point for every path that can move activeProjectId to a
  // different project (session pick, cwd/worktree change, new session, etc.).
  // Any such move hydrates/clears the whole side-panel tab set for the new
  // project scope, so gate it here once rather than at each call site.
  // Returns false (and does nothing) if the user cancels a cross-project
  // switch — callers must bail out without applying any of their own side
  // effects in that case. Same-project calls (including mount-time restore,
  // where activeProjectId is whatever was just set, or the no-project-yet
  // case, where dirtyFileTabsRef is necessarily empty) never prompt.
  //
  // The result is a plain boolean unless the user has to be asked: with no dirty
  // file tab nothing awaits, so the caller's own state updates stay in the same
  // tick as before (restore paths rely on that ordering). With a dialog it is a
  // Promise. It is a switch of its own then: an older one gives way to it, and
  // a newer one cancels it.
  const recordProjectWorkspace = useCallback((cwd: string, projectRoot = cwd, sessionId?: string | null): boolean | Promise<boolean> => {
    const leaving = projectRoot !== panelSnapshotRef.current.activeProjectId;
    const commit = () => {
      if (leaving) dirtyFileTabsRef.current.clear();
      setProjectSelectionDismissed(false);
      setActiveProjectId(projectRoot);
      setProjectWorkspaces((current) => upsertProjectWorkspace(current, { projectRoot, cwd, sessionId }));
      void restoreArchivedProject(projectRoot);
      return true;
    };
    if (leaving && dirtyFileTabsRef.current.size > 0) {
      const switchToken = ++projectSwitchTokenRef.current;
      return confirmLeavingProject(switchToken).then((ok) => ok && switchToken === projectSwitchTokenRef.current && commit());
    }
    return commit();
  }, [confirmLeavingProject, restoreArchivedProject, setActiveProjectId, setProjectWorkspaces]);

  useEffect(() => {
    const requestedCwd = initialNavigation.requestedCwd;
    if (!requestedCwd) return;
    // Also ends a validation that is still under way.
    if (chosenByHub) { setInitialCwdStatus("idle"); return; }

    const controller = new AbortController();
    setInitialCwdStatus("validating");
    setInitialCwdError(null);

    void fetch("/api/cwd/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: requestedCwd }),
      signal: controller.signal,
    })
      .then(async (response) => {
        const data = await response.json().catch(() => ({})) as { cwd?: string; error?: string };
        if (controller.signal.aborted) return;
        if (!response.ok || !data.cwd) {
          throw new Error(data.error ?? `HTTP ${response.status}`);
        }

        // The sidebar will notify us when it adopts this cwd. Avoid remounting
        // the just-created empty chat during that initial synchronization.
        suppressCwdBumpRef.current = true;
        setNewSessionCwd(data.cwd);
        setInitialCwdStatus("ready");
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setInitialCwdError(error instanceof Error ? error.message : String(error));
        setInitialCwdStatus("error");
      });

    return () => controller.abort();
  }, [chosenByHub, fetch, initialNavigation]);

  const handleCwdChange = useCallback((cwd: string | null, projectRoot?: string | null) => {
    // Skip if cwd is null (initial mount) or during the initial URL restore.
    if (!cwd) {
      setActiveCwd(cwd);
      return;
    }
    const newProject = projectRoot ?? cwd;
    // The sidebar echoes a project activation when it adopts the new cwd.
    // The workspace, last session and panels were already recorded together.
    // A worktree without sessions is its own project to a sidebar that has not
    // listed the worktrees yet; the activation knew better.
    if (suppressCwdBumpRef.current && cwd === panelSnapshotRef.current.activeCwd &&
        (newProject === panelSnapshotRef.current.activeProjectId || newProject === cwd)) {
      suppressCwdBumpRef.current = false;
      return;
    }
    const selectedProject = selectedSession ? selectedSession.projectRoot ?? selectedSession.cwd : null;
    // Ask before any state changes if this would silently swap the side panel
    // out from under a dirty draft; on cancel, don't touch activeCwd either.
    const apply = () => {
      setActiveCwd(cwd);
      if (suppressCwdBumpRef.current) {
        suppressCwdBumpRef.current = false;
        return;
      }
      // Worktrees of one repo share a project root. Moving the effective cwd
      // within the same project (e.g. switching worktree, or clicking a session
      // that lives in another worktree) must not close the open session.
      if (selectedSession && (selectedSession.projectRoot ?? selectedSession.cwd) === newProject) {
        return;
      }
      // Close any session that belongs to a different project — it no longer
      // matches the selected project directory.
      setSelectedSession(null);
      setNewSessionCwd((prev) => {
        if (prev && prev !== cwd) return null;
        return prev;
      });
      setSessionKey((k) => k + 1);
      setBranchTree([]);
      setBranchActiveLeafId(null);
      setSystemPrompt(null);
      setActiveTopPanel(null);
      if (!workspaceMachine()) router.replace("/", { scroll: false });
    };
    const recorded = recordProjectWorkspace(cwd, newProject, selectedProject === newProject ? selectedSession?.id : undefined);
    if (typeof recorded === "boolean") {
      if (recorded) apply();
    } else {
      void recorded.then((ok) => { if (ok) apply(); });
    }
  }, [recordProjectWorkspace, router, selectedSession, workspaceMachine]);

  // A switch already validated its destination before mounting any views.
  // Consume that grant once. Sidebar/worktree changes still need their own.
  useEffect(() => {
    const validated = activatedCwd.current;
    activatedCwd.current = null;
    if (!activeCwd || activeCwd === validated) return;
    const controller = new AbortController();
    void fetch("/api/cwd/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: activeCwd }),
      signal: controller.signal,
    }).then((response) => {
      if (!response.ok || controller.signal.aborted) return;
      setExplorerRefreshKey((key) => key + 1);
      setRefreshKey((key) => key + 1);
      setModelsRefreshKey((key) => key + 1);
    }).catch(() => {});
    return () => controller.abort();
  }, [activeCwd, fetch]);

  const handleSelectSession = useCallback((session: SessionInfo, isRestore = false): boolean | Promise<boolean> => {
    // On cancel, abort the whole selection — no session/tab/cwd change. The
    // boolean return lets SessionSidebar's own optimistic selectedCwd update
    // (which would otherwise re-trigger this same guard a second time via the
    // onCwdChange effect) skip itself too, instead of drifting out of sync.
    // A Promise only while a discard dialog is open; otherwise everything below runs synchronously.
    return afterRecorded(recordProjectWorkspace(session.cwd, session.projectRoot ?? session.cwd, session.id), () => {
      projectValidation.current?.abort();
      activateWorkspaceTab("pi");
      setNewSessionCwd(null);
      setSelectedSession(session);
      setSessionKey((k) => k + 1);
      setSystemPrompt(null);
      setInitialSessionRestored(true);
      // On mobile, collapse the overlay drawer so the chat is revealed after pick.
      if (isMobile && !isRestore) setSidebarOpen(false);
      if (isRestore) {
        // Suppress the redundant sessionKey bump that would come from the
        // onCwdChange effect firing after setSelectedCwd in the sidebar
        suppressCwdBumpRef.current = true;
      }
      // Skip router.replace when restoring from URL — the param is already correct
      // and calling replace in production Next.js triggers a Suspense remount loop
      if (!isRestore) {
        consumeMobileOverlayForNavigation();
        if (!workspaceMachine()) router.replace(`?session=${encodeURIComponent(session.id)}`, { scroll: false });
      }
      return true;
    });
  }, [recordProjectWorkspace, activateWorkspaceTab, isMobile, consumeMobileOverlayForNavigation, workspaceMachine, router]);

  const handleNewSession = useCallback((_sessionId: string, cwd: string): boolean | Promise<boolean> => {
    return afterRecorded(recordProjectWorkspace(cwd, activeProjectId ?? cwd, null), () => {
      projectValidation.current?.abort();
      activateWorkspaceTab("pi");
      setSelectedSession(null);
      setNewSessionCwd(cwd);
      setSessionKey((k) => k + 1);
      setBranchTree([]);
      setBranchActiveLeafId(null);
      setSystemPrompt(null);
      setActiveTopPanel(null);
      if (isMobile) setSidebarOpen(false);
      consumeMobileOverlayForNavigation();
      if (!workspaceMachine()) router.replace("/", { scroll: false });
      return true;
    });
  }, [recordProjectWorkspace, activeProjectId, activateWorkspaceTab, isMobile, consumeMobileOverlayForNavigation, workspaceMachine, router]);

  const activateProjectWorkspace = useCallback(async (workspace: ProjectWorkspace, onActivated?: (activation: { token: number; cwd: string }) => void, mayDiscard = false): Promise<ActivationResult> => {
    // Activation is the trust boundary. Always ask the current server to
    // validate the path, even if the picker or a previous render already did.
    // This keeps restored workspaces and Fast Refresh/server-restart state in
    // sync instead of trusting stale client memory.
    // Supersede earlier requests at click time, not in response order.
    const token = ++projectSwitchTokenRef.current;
    projectCheckRef.current = token;
    projectValidation.current?.abort();
    const controller = new AbortController();
    projectValidation.current = controller;
    let authorizedCwd: string;
    let timedOut = false;
    const superseded = () => token !== projectSwitchTokenRef.current || (controller.signal.aborted && !timedOut);
    // A hung server must not leave the switch (and the clicked tab's highlight) pending forever.
    const deadline = setTimeout(() => { timedOut = true; controller.abort(); }, 10_000);
    try {
      const validate = () => fetch("/api/cwd/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: workspace.cwd }),
        signal: controller.signal,
      });
      let response = await validate();
      // The hub answers the first request after this machine restarted like
      // this, and does not repeat it by itself. Asking again changes nothing.
      if (response.status === 503) response = await validate();
      const data = await response.json().catch(() => ({})) as { cwd?: string; error?: string };
      if (superseded()) return { ok: false, reason: "superseded" };
      if (controller.signal.aborted || !response.ok || !data.cwd) return { ok: false, reason: "unavailable", message: data.error, folderMissing: response.status === 400 };
      authorizedCwd = data.cwd;
    } catch {
      return { ok: false, reason: superseded() ? "superseded" : "unavailable" };
    } finally {
      clearTimeout(deadline);
      if (projectCheckRef.current === token) projectCheckRef.current = 0;
    }
    const authorizedWorkspace = authorizedCwd === workspace.cwd
      ? workspace
      : {
          ...workspace,
          cwd: authorizedCwd,
          id: workspace.id === workspace.cwd ? authorizedCwd : workspace.id,
          projectRoot: workspace.projectRoot === workspace.cwd ? authorizedCwd : workspace.projectRoot,
        };
    // Only ask if this activation actually swaps the side-panel scope away
    // from the current project (re-activating the same project, e.g. the
    // initial-restore-on-mount effect, never touches its own tabs).
    const leaving = authorizedWorkspace.id !== panelSnapshotRef.current.activeProjectId;
    if (leaving && !mayDiscard && dirtyFileTabsRef.current.size > 0 && !await confirmLeavingProject(token)) return { ok: false, reason: superseded() ? "superseded" : "cancelled" };
    // The dialog can outlive a newer selection; only the latest switch may continue.
    if (superseded()) return { ok: false, reason: "superseded" };
    if (leaving) dirtyFileTabsRef.current.clear();
    persistCurrentProjectPanels();
    rememberRecentProject(authorizedWorkspace);
    // Reuse only the sidebar metadata for this exact workspace. ChatWindow
    // still reconciles the actual history with the server on every mount.
    const known = authorizedWorkspace.sessionId ? sidebarSessions.current.find(session =>
      session.id === authorizedWorkspace.sessionId && session.cwd === authorizedCwd &&
      (session.projectRoot ?? session.cwd) === authorizedWorkspace.projectRoot
    ) : undefined;
    activatedCwd.current = authorizedCwd !== panelSnapshotRef.current.activeCwd ? authorizedCwd : null;
    setActiveProjectId(authorizedWorkspace.id);
    setProjectSelectionDismissed(false);
    setProjectWorkspaces((current) => upsertProjectWorkspace(current, { ...authorizedWorkspace, label: current.find((project) => project.id === authorizedWorkspace.id)?.label ?? authorizedWorkspace.label, lastActive: Date.now() }));
    // Opening an archived project (from search, the picker or its activity) restores it.
    void restoreArchivedProject(authorizedWorkspace.id);
    setActiveCwd(authorizedWorkspace.cwd);
    activateWorkspaceTab("pi");
    setSelectedSession(known ?? null);
    setNewSessionCwd(known ? null : authorizedWorkspace.cwd);
    setSessionKey((key) => key + 1);
    setBranchTree([]);
    setBranchActiveLeafId(null);
    setSystemPrompt(null);
    setActiveTopPanel(null);
    suppressCwdBumpRef.current = activatedCwd.current !== null;
    replaceProjectUrl(known);
    onActivated?.({ token, cwd: authorizedWorkspace.cwd });
    if (known || !authorizedWorkspace.sessionId) return { ok: true };
    try {
      const data = await readSessionList();
      const session = data.sessions?.find((candidate) => candidate.id === authorizedWorkspace.sessionId);
      if (!session || controller.signal.aborted || token !== projectSwitchTokenRef.current) return { ok: true };
      // The project switch itself was already confirmed above; this just fills
      // in the session that goes with it, so this call should always no-op
      // through to true (activeProjectId already matches by now). Still check
      // the return value for correctness/future-proofing.
      if (!await recordProjectWorkspace(session.cwd, session.projectRoot ?? authorizedWorkspace.projectRoot, session.id)) return { ok: true };
      if (controller.signal.aborted || token !== projectSwitchTokenRef.current) return { ok: true };
      setNewSessionCwd(null);
      setSelectedSession(session);
      setSessionKey((key) => key + 1);
      replaceProjectUrl(session);
    } catch { /* keep the project open with a fresh Pi tab */ }
    return { ok: true };
  }, [confirmLeavingProject, persistCurrentProjectPanels, rememberRecentProject, setActiveProjectId, setProjectWorkspaces, restoreArchivedProject, activateWorkspaceTab, replaceProjectUrl, fetch, readSessionList, recordProjectWorkspace]);

  const { fetchJsonWithTimeout } = fetchJsonFor(scope);
  /** A Bot opens where this browser left it, else in its latest chat on any agent; null when another place was chosen meanwhile. */
  const withLatestChat = useCallback(async (workspace: ProjectWorkspace): Promise<ProjectWorkspace | null> => {
    const bot = botIdOfWorkspace(workspace.id);
    if (!bot || workspace.sessionId || projectWorkspaces.some((item) => item.id === workspace.id)) return workspace;
    const token = projectSwitchTokenRef.current;
    const chats = await fetchJsonWithTimeout<{ chats?: BotChat[] }>(`/api/bots/chats?id=${encodeURIComponent(bot)}`, { cache: "no-store" }, 10_000).then(({ response, body }) => response.ok ? body.chats ?? [] : [], () => []);
    if (token !== projectSwitchTokenRef.current) return null;
    const [latest] = chats;
    if (latest?.engine === "pi") return { ...workspace, sessionId: latest.id };
    setBotOpening({ workspace: workspace.id, chat: latest ?? null });
    return workspace;
  }, [fetchJsonWithTimeout, projectWorkspaces]);
  /** Leaves a Bot's settings; false when the user stays for what is not saved. */
  const leaveBotPage = useCallback(async () => {
    if (botPageDirty.current && !await confirmAction("You have changes to this Bot that are not saved. Discard them?")) return false;
    botPageDirty.current = false;
    setBotPage(null);
    return true;
  }, []);
  const openWorkspace = useCallback((workspace: ProjectWorkspace) => {
    void leaveBotPage().then((left) => left ? withLatestChat(workspace) : null).then((target) => { if (target) void activateProjectWorkspace(target); });
  }, [activateProjectWorkspace, leaveBotPage, withLatestChat]);
  // Whatever else moves the page to another place leaves the settings too.
  useEffect(() => { if (!botPageDirty.current) setBotPage(null); }, [activeCwd, activeWorkspaceTabId, selectedSession?.id]);

  const handleAddProjectWorkspace = useCallback(async (path: string) => {
    const workspace: ProjectWorkspace = { id: path, projectRoot: path, cwd: path, label: projectLabel(path), sessionId: null, lastActive: Date.now() };
    await activateProjectWorkspace(workspace);
  }, [activateProjectWorkspace]);

  /** `mayDiscard`: the user agreed to lose its unsaved files. */
  const closeProject = useCallback((workspace: ProjectWorkspace, mayDiscard = false): boolean => {
    if (workspace.id === activeProjectId) persistCurrentProjectPanels();
    const remaining = projectWorkspaces.filter((candidate) => candidate.id !== workspace.id && !isBotWorkspace(candidate.id));
    setProjectWorkspaces((current) => current.filter((candidate) => candidate.id !== workspace.id));
    if (workspace.id !== activeProjectId) return true;
    const next = remaining[0];
    if (next) void activateProjectWorkspace(next, undefined, mayDiscard);
    else {
      projectSwitchTokenRef.current += 1;
      dirtyFileTabsRef.current.clear();
      setActiveProjectId(null);
      setProjectSelectionDismissed(true);
      setSidebarCwdResetKey((key) => key + 1);
      setActiveCwd(null);
      setSelectedSession(null);
      setNewSessionCwd(null);
      setSessionKey((key) => key + 1);
      if (!workspaceMachine()) router.replace("/", { scroll: false });
    }
    return true;
  }, [activeProjectId, persistCurrentProjectPanels, projectWorkspaces, setProjectWorkspaces, activateProjectWorkspace, setActiveProjectId, workspaceMachine, router]);
  // A Bot is deleted from its settings, here or on another device; its page goes with it.
  const knownBots = useRef(bots);
  useEffect(() => {
    const gone = knownBots.current.filter((bot) => !bots.some(({ id }) => id === bot.id));
    knownBots.current = bots;
    for (const workspace of projectWorkspaces) if (gone.some((bot) => bot.workspace === workspace.id)) closeProject(workspace);
  }, [bots, closeProject, projectWorkspaces]);
  /** False when the project stays open: the user kept unsaved files, or chose another project meanwhile. */
  const handleCloseProjectWorkspace = useCallback((workspace: ProjectWorkspace): boolean | Promise<boolean> => {
    // Closing the active project clears or hands off its entire side-panel
    // tab set (see activateProjectWorkspace's own guard, and the no-`next`
    // branch above) — ask before dropping any of it. A Promise only while that dialog is open.
    if (workspace.id === activeProjectId && dirtyFileTabsRef.current.size > 0) {
      const switchToken = ++projectSwitchTokenRef.current;
      return confirmLeavingProject(switchToken).then((ok) => ok && switchToken === projectSwitchTokenRef.current && closeProject(workspace, true));
    }
    return closeProject(workspace);
  }, [activeProjectId, confirmLeavingProject, closeProject]);

  const handleArchiveProjectWorkspace = useCallback((workspace: ProjectWorkspace): boolean | Promise<boolean> =>
    afterRecorded(handleCloseProjectWorkspace(workspace), () => {
      void archiveProjectWorkspace(workspace);
      return true;
    }), [archiveProjectWorkspace, handleCloseProjectWorkspace]);

  // The archive is shared by every device; drop projects archived elsewhere
  // from this browser's rail (the open one stays until the user leaves it).
  const archivedProjects = useArchivedProjects();
  useEffect(() => {
    const archived = new Set(archivedProjects.map((project) => project.path));
    setProjectWorkspaces((current) => current.some((workspace) => workspace.id !== activeProjectId && archived.has(workspace.id))
      ? current.filter((workspace) => workspace.id === activeProjectId || !archived.has(workspace.id))
      : current);
  }, [activeProjectId, archivedProjects, setProjectWorkspaces]);

  useEffect(() => {
    if (!projectWorkspacesHydrated || activeCwd || !activeProjectId || initialSessionId || isOpeningForHub) return;
    // While the restored project cannot be opened, every change of the list from another device comes
    // through here: it must not take the place of a project the user just clicked.
    if (projectCheckRef.current) return;
    const workspace = projectWorkspaces.find((candidate) => candidate.id === activeProjectId);
    if (workspace) void activateProjectWorkspace(workspace);
  }, [activeCwd, activeProjectId, activateProjectWorkspace, initialSessionId, isOpeningForHub, projectWorkspaces, projectWorkspacesHydrated]);

  // Global keyboard shortcuts (handles Esc, Ctrl+Alt+N etc.)
  useGlobalKeyboardShortcuts({
    onNewSession: (cwd: string) => handleNewSession(`kb-${Date.now()}`, cwd),
    activeCwd,
    onOpenSettings: () => setSettingsOpen(true),
    onOpenQuickSwitcher: () => setQuickSwitcherOpen(true),
  });

  // Client-built transient SessionInfo (new session / fork) lacks the
  // server-computed projectRoot, which the same-project check in
  // handleCwdChange relies on. Hydrate it from the session list so switching
  // worktrees right after creating a session doesn't close the chat.
  const hydrateSelectedSession = useCallback((sessionId: string) => {
    void fetch("/api/sessions")
      .then((r) => (r.ok ? (r.json() as Promise<{ sessions: SessionInfo[] }>) : null))
      .then((d) => {
        const full = d?.sessions.find((s) => s.id === sessionId);
        if (!full) return;
        setSelectedSession((prev) => (prev && prev.id === sessionId && !prev.projectRoot ? full : prev));
      })
      .catch(() => {});
  }, [fetch]);

  // Called by ChatWindow when a new session gets its real id from pi
  const handleSessionCreated = useCallback((session: SessionInfo) => {
    afterRecorded(recordProjectWorkspace(session.cwd, session.projectRoot ?? activeProjectId ?? session.cwd, session.id), () => {
      setNewSessionCwd(null);
      setSelectedSession(session);
      setRefreshKey((k) => k + 1);
      hydrateSelectedSession(session.id);
      if (!workspaceMachine()) router.replace(`?session=${encodeURIComponent(session.id)}`, { scroll: false });
      return true;
    });
  }, [recordProjectWorkspace, activeProjectId, hydrateSelectedSession, workspaceMachine, router]);

  const handleAgentEnd = useCallback(() => {
    setRefreshKey((k) => k + 1);
    setExplorerRefreshKey((k) => k + 1);
  }, []);

  const closeTopPanels = useCallback(() => setActiveTopPanel(null), []);
  const handleAutoNamed = useCallback((sessionId: string, title: string) => {
    setRefreshKey((key) => key + 1);
    setSelectedSession((current) => current?.id === sessionId ? { ...current, name: title } : current);
  }, []);
  const {
    sessionStats, handleSessionStatsChange, contextUsage, handleContextUsageChange,
    copiedSessionField, handleCopySessionField, autoNameStatus, handleAutoName,
  } = useSessionMeta({ sessionId: selectedSession?.id ?? null, onAutoNameStart: closeTopPanels, onAutoNamed: handleAutoNamed });

  const handleExplorerRefresh = useCallback(() => {
    setExplorerRefreshKey((k) => k + 1);
  }, []);

  // Git status, the file tree, and open-file diffs are only bumped on our own
  // agent_end and on manual actions. Work done outside TianForge pi (terminal `pi`,
  // a git commit/checkout, or editing files in another app) leaves them stale.
  // Refresh those views (and the session list, so sessions created in the
  // terminal appear) both when the tab regains focus and on a low-frequency
  // poll while the tab is visible — a cheap safety net so idle tabs still catch
  // up. Throttled so focus + poll don't double-fire or hammer `git status`.
  const lastFocusRefreshRef = useRef(0);
  useEffect(() => {
    const EXTERNAL_POLL_MS = 20000;
    const refreshExternal = () => {
      const now = Date.now();
      if (now - lastFocusRefreshRef.current < 1500) return;
      lastFocusRefreshRef.current = now;
      setExplorerRefreshKey((k) => k + 1);
      setRefreshKey((k) => k + 1);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") refreshExternal();
    };
    const stopPoll = startVisiblePoll(refreshExternal, EXTERNAL_POLL_MS, undefined, () => agentsAreWorking(workspaceStatusStore.getSnapshot()));
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", refreshExternal);
    return () => {
      stopPoll();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", refreshExternal);
    };
  }, [workspaceStatusStore]);

  const handleSessionForked = useCallback((newSessionId: string) => {
    setRefreshKey((k) => k + 1);
    setSessionKey((k) => k + 1);
    setNewSessionCwd(null);
    setSelectedSession((prev) => ({
      ...(prev ?? { path: "", cwd: "", created: "", modified: "", messageCount: 0, firstMessage: "" }),
      id: newSessionId,
    }));
    hydrateSelectedSession(newSessionId);
    if (!workspaceMachine()) router.replace(`?session=${encodeURIComponent(newSessionId)}`, { scroll: false });
  }, [hydrateSelectedSession, workspaceMachine, router]);

  const handleInitialRestoreDone = useCallback(() => {
    setInitialSessionRestored(true);
  }, []);

  const handleSessionDeleted = useCallback((sessionId: string) => {
    setRefreshKey((k) => k + 1);
    if (selectedSession?.id === sessionId) {
      const cwd = selectedSession.cwd;
      setSelectedSession(null);
      setNewSessionCwd(cwd ?? null);
      setSessionKey((k) => k + 1);
      setBranchTree([]);
      setBranchActiveLeafId(null);
      setSystemPrompt(null);
      setActiveTopPanel(null);
      if (!workspaceMachine()) router.replace("/", { scroll: false });
    }
  }, [selectedSession?.id, selectedSession?.cwd, workspaceMachine, router]);

  const handleOpenFile = useCallback(async (filePath: string, fileName: string, sourceSessionId?: string | null) => {
    if (activeFileTabId && activeFileTabId !== fileTabId(filePath) && dirtyFileTabsRef.current.has(activeFileTabId) && !await confirmDiscardFileTab(activeFileTabId)) return;
    dispatchSide({ type: "openFile", filePath, label: fileName, sourceSessionId });
    // Files outside the project (e.g. opened from a chat) aren't its recent files.
    if (activeProjectId && [activeProjectId, activeCwd].some((root) => root && filePath.startsWith(`${root}/`))) recordRecentFile(filePath, activeProjectId);
    // On mobile the file panel is full-screen; close the drawer so it shows.
    if (isMobile) setSidebarOpen(false);
  }, [activeCwd, activeFileTabId, activeProjectId, confirmDiscardFileTab, isMobile, recordRecentFile]);

  const handleRevealFileInExplorer = useCallback((filePath: string) => {
    setExplorerRevealRequest((current) => ({ path: filePath, key: (current?.key ?? 0) + 1 }));
    setSidebarOpen(true);
    if (isMobile) {
      prepareMobileOverlayHistory();
      setMobileSidebarModule("explorer");
      setRightPanelOpen(false);
    }
  }, [isMobile, prepareMobileOverlayHistory, setRightPanelOpen]);

  const clearPiRevealRequest = useCallback(() => setPiRevealRequest(null), []);
  /** A Pi session in its list, or any chat of a Bot. */
  const revealSession = useCallback((id: string) => {
    setPiRevealRequest({ id, key: Date.now() });
    setSidebarOpen(true);
    if (isMobile) {
      prepareMobileOverlayHistory();
      setMobileSidebarModule("sessions");
      setRightPanelOpen(false);
    }
  }, [isMobile, prepareMobileOverlayHistory, setRightPanelOpen]);
  const handleRevealPiSession = useCallback(() => { if (selectedSession) revealSession(selectedSession.id); }, [revealSession, selectedSession]);

  const clearAgentRevealRequest = useCallback(() => setAgentRevealRequest(null), []);
  const handleRevealAgent = useCallback((tab: Tab) => {
    const agent = tabAgent(tab);
    if (!agent) return;
    setAgentRevealRequest({ ...agent, key: Date.now() });
    setSidebarOpen(true);
    if (isMobile) {
      prepareMobileOverlayHistory();
      setMobileSidebarModule("agents");
      setRightPanelOpen(false);
    }
  }, [isMobile, prepareMobileOverlayHistory, setRightPanelOpen]);

  const handleExplorerPathRenamed = useCallback(async (oldPath: string, newPath: string, isDir: boolean) => {
    // pathRenamed (lib/workspace/panel-state.ts) gives a renamed file tab a
    // new id/filePath, which remounts its FileViewer under a new key and
    // drops any in-progress draft with no chance for FileViewer's own
    // dirty-tracking effect to intercept it. The rename has already happened
    // on disk by the time this fires, so we can't undo it — at minimum,
    // confirm before letting the tab (and its draft) go.
    const isUnder = (value: string) => value === oldPath || (isDir && value.startsWith(`${oldPath}/`));
    const affectsDirtyTab = side.tabs.some((tab) => tab.kind === "file" && isUnder(tab.filePath) && dirtyFileTabsRef.current.has(tab.id));
    if (affectsDirtyTab && !await confirmAction("Renaming will discard unsaved changes to an open file. Continue?")) return;
    dispatchSide({ type: "pathRenamed", oldPath, newPath, isDir });
  }, [side.tabs]);

  // Deleting from the Explorer has already removed the file on disk, so a
  // dirty tab's draft can't be saved anymore: close it (pathDeleted) and say
  // so with a non-blocking notice instead of letting the edits vanish silently.
  const [discardedDraftNotice, setDiscardedDraftNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!discardedDraftNotice) return;
    const timer = window.setTimeout(() => setDiscardedDraftNotice(null), 8000);
    return () => window.clearTimeout(timer);
  }, [discardedDraftNotice]);
  const handleExplorerPathDeleted = useCallback((deletedPath: string, isDir: boolean) => {
    const isUnder = (value: string) => value === deletedPath || (isDir && value.startsWith(`${deletedPath}/`));
    const dirtyTabs = side.tabs.filter((tab) => tab.kind === "file" && isUnder(tab.filePath) && dirtyFileTabsRef.current.has(tab.id));
    for (const tab of dirtyTabs) dirtyFileTabsRef.current.delete(tab.id);
    if (dirtyTabs.length > 0) {
      setDiscardedDraftNotice(dirtyTabs.length === 1
        ? `${dirtyTabs[0].label} was deleted. Unsaved changes were discarded.`
        : `${dirtyTabs.length} open files were deleted. Unsaved changes were discarded.`);
    }
    dispatchSide({ type: "pathDeleted", path: deletedPath, isDir });
  }, [side.tabs]);

  const handleCloseFileTabs = useCallback(async (tabIds: string[]) => {
    // One dialog at a time, in tab order. Locked tabs stay, so there is nothing to ask about.
    const locked = new Set(side.tabs.filter((tab) => tab.locked).map((tab) => tab.id));
    const ids: string[] = [];
    for (const id of tabIds) if (!locked.has(id) && (!dirtyFileTabsRef.current.has(id) || await confirmDiscardFileTab(id))) ids.push(id);
    if (ids.length > 0) dispatchSide({ type: "close", ids });
  }, [confirmDiscardFileTab, side.tabs]);
  const handleCloseFileTab = useCallback((tabId: string) => handleCloseFileTabs([tabId]), [handleCloseFileTabs]);
  const handleToggleFileTabLocked = useCallback((tabId: string) => dispatchSide({ type: "toggleLock", id: tabId }), []);

  // Cmd/Ctrl+Shift+T undo support. A "closed batch" is every tab removed by
  // one user action: a single tab close is a batch of one; Close Others/All
  // (closeWorkspaceTabsSequentially below) is a batch of everything it
  // closed, including busy tabs confirmed one at a time from
  // pendingCloseQueue. History is kept per project (keyed by cwd, the same
  // scope workspaceTabs/localStorage persistence already uses) so closing a
  // tab in project A and switching to B never lets the shortcut inject A's
  // tab into B; each project's stack is capped so it can't grow unbounded
  // across a long session — 10 batches is generous for an undo feature
  // nobody is expected to reach for more than a step or two back.
  const CLOSED_BATCH_STACK_CAP = 10;
  type ClosableTab = TerminalTab | CodexChatTab | ClaudeChatTab;
  const closedBatchStackByCwdRef = useRef<Map<string, ClosableTab[][]>>(new Map());
  // Non-null exactly while closeWorkspaceTabsSequentially's tabs (idle ones
  // synchronously, busy ones as their confirmation dialogs resolve) are still
  // being collected into one batch for one project (its cwd captured at
  // batch-open time); null the rest of the time, so a lone removeWorkspaceTab
  // call pushes its own batch of one instead.
  const activeCloseBatchRef = useRef<{ cwd: string; tabs: ClosableTab[] } | null>(null);
  const pushClosedBatch = useCallback((cwd: string, batch: ClosableTab[]) => {
    if (batch.length === 0) return;
    const stacks = closedBatchStackByCwdRef.current;
    const existing = stacks.get(cwd) ?? [];
    stacks.set(cwd, [...existing, batch].slice(-CLOSED_BATCH_STACK_CAP));
  }, []);
  const finalizeActiveCloseBatch = useCallback(() => {
    const active = activeCloseBatchRef.current;
    activeCloseBatchRef.current = null;
    if (active) pushClosedBatch(active.cwd, active.tabs);
  }, [pushClosedBatch]);

  const removeWorkspaceTab = useCallback((tabId: string) => {
    const closed = workspaceTabs.find((tab) => tab.id === tabId);
    // The Pi tab is never actually removed (centerReducer's "remove" case
    // no-ops for it) and isn't a valid "open" tab, so it's never recorded.
    // There's also nothing to scope the batch to without an active project.
    if (closed && closed.kind !== "pi" && activeCwd) {
      if (activeCloseBatchRef.current && activeCloseBatchRef.current.cwd === activeCwd) activeCloseBatchRef.current.tabs.push(closed);
      else pushClosedBatch(activeCwd, [closed]);
    }
    dispatchCenter({ type: "remove", id: tabId });
  }, [workspaceTabs, activeCwd, pushClosedBatch]);

  // Cmd/Ctrl+Shift+T reopens the last closed batch of workspace tabs (a
  // single tab, or every tab one Close Others/Close All action closed) for
  // the *current* project. ProjectRail binds the same chord (bubble phase,
  // on `document`) for 6 seconds after a whole project is closed, to undo
  // that instead — see docs/prd/multi-project-workspaces.md. This listener is
  // bubble phase on `window`, so it fires after any document-level bubble
  // listener (bubbling goes target -> ... -> document -> window); it checks
  // event.defaultPrevented first so ProjectRail's handler — which calls
  // preventDefault() whenever it acts — always wins, undoing the project
  // close instead of a tab close. It also bails while any modal or menu is
  // visible (hasVisibleModal), matching the Settings/Quick Switcher
  // shortcuts in hooks/useKeyboardShortcuts.ts, so it never fires underneath
  // one.
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.key.toLowerCase() !== "t") return;
      if (!activeCwd || hasVisibleModal(document)) return;
      const stacks = closedBatchStackByCwdRef.current;
      const stack = stacks.get(activeCwd);
      if (!stack || stack.length === 0) return;
      const batch = stack[stack.length - 1];
      event.preventDefault();
      stacks.set(activeCwd, stack.slice(0, -1));
      // centerReducer's "open" case reuses an existing tab of the same id
      // (or the same chat session's tab), so if any of these were already
      // reopened by hand in the meantime this just re-activates them rather
      // than creating duplicates — no extra guard needed here.
      for (const tab of batch) dispatchCenter({ type: "open", tab });
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [activeCwd]);

  // Whether closing a tab needs to confirm first (a running terminal or a
  // busy chat), and what to show if so. Shared by the single-tab close path
  // and the bulk-close queue below so they never disagree about "busy".
  type BusyTabConfirmation =
    | { kind: "terminal"; terminal: TerminalSession }
    | { kind: "chat"; label: string; chat: BusyChat };
  const classifyBusyTab = useCallback((tabId: string): BusyTabConfirmation | null => {
    const tab = workspaceTabs.find((item) => item.id === tabId);
    const terminal = tab && "terminalId" in tab && tab.terminalId ? terminals[tab.terminalId] : null;
    if (terminal?.state === "running") return { kind: "terminal", terminal };
    const chat = tab ? busyChatForTab(tab, codexRuntimes ?? [], claudeRuntimes ?? []) : null;
    if (tab && chat) return { kind: "chat", label: tab.label, chat };
    return null;
  }, [claudeRuntimes, codexRuntimes, terminals, workspaceTabs]);

  const openBusyTabConfirmation = useCallback((tabId: string, busy: BusyTabConfirmation) => {
    setTerminalCloseError(null);
    if (busy.kind === "terminal") setPendingTerminalClose({ tabId, terminal: busy.terminal });
    else setPendingChatClose({ tabId, label: busy.label, chat: busy.chat });
  }, []);

  // Locked tabs only close after being unlocked from the tab context menu.
  const isWorkspaceTabLocked = useCallback((tabId: string) => workspaceTabs.some((tab) => tab.id === tabId && tab.locked), [workspaceTabs]);
  const handleCloseWorkspaceTab = useCallback((tabId: string) => {
    if (isWorkspaceTabLocked(tabId)) return;
    const busy = classifyBusyTab(tabId);
    if (busy) { openBusyTabConfirmation(tabId, busy); return; }
    removeWorkspaceTab(tabId);
  }, [classifyBusyTab, isWorkspaceTabLocked, openBusyTabConfirmation, removeWorkspaceTab]);

  // Bulk close (Close Others / Close All): idle tabs close immediately
  // through the same removal funnel as a single close. Busy tabs cannot all
  // go through handleCloseWorkspaceTab at once — pendingTerminalClose and
  // pendingChatClose are single-slot state, so calling it once per busy tab
  // in a loop would just overwrite the dialog with the next one, silently
  // dropping every busy tab but the last. Instead, only the first busy tab's
  // confirmation opens now; the rest wait in pendingCloseQueue and are
  // confirmed one at a time by advanceCloseQueue below, so exactly one
  // RunningCloseDialog is ever mounted.
  const closeWorkspaceTabsSequentially = useCallback((requestedIds: string[]) => {
    const ids = requestedIds.filter((id) => !isWorkspaceTabLocked(id));
    // Opens the batch that removeWorkspaceTab (idle tabs, below, and busy
    // ones later via advanceCloseQueue) accumulates into instead of each
    // pushing its own single-tab batch. Scoped to the project active right
    // now, same as removeWorkspaceTab; if there's no active project there's
    // nothing to scope a batch to, so it's left null and removeWorkspaceTab
    // simply won't record anything either.
    activeCloseBatchRef.current = activeCwd ? { cwd: activeCwd, tabs: [] } : null;
    const busyIds: string[] = [];
    for (const id of ids) {
      const busy = classifyBusyTab(id);
      if (busy) busyIds.push(id);
      else removeWorkspaceTab(id);
    }
    if (busyIds.length === 0) { finalizeActiveCloseBatch(); return; }
    const [firstId, ...rest] = busyIds;
    const firstBusy = classifyBusyTab(firstId);
    if (!firstBusy) { removeWorkspaceTab(firstId); finalizeActiveCloseBatch(); return; } // raced idle between classify and here
    setPendingCloseQueue(rest);
    openBusyTabConfirmation(firstId, firstBusy);
  }, [activeCwd, classifyBusyTab, isWorkspaceTabLocked, openBusyTabConfirmation, removeWorkspaceTab, finalizeActiveCloseBatch]);

  // Called after a busy tab's dialog resolves by keeping it running or
  // stopping it (never after Cancel, which clears the queue instead — see
  // the dialogs' onCancel below). Skips (and immediately closes) any queued
  // tab that stopped being busy in the meantime; opens the next dialog as
  // soon as it finds one that's still busy.
  const advanceCloseQueue = useCallback(() => {
    let queue = pendingCloseQueue;
    while (queue.length > 0) {
      const [nextId, ...rest] = queue;
      const busy = classifyBusyTab(nextId);
      if (busy) { setPendingCloseQueue(rest); openBusyTabConfirmation(nextId, busy); return; }
      removeWorkspaceTab(nextId);
      queue = rest;
    }
    setPendingCloseQueue([]);
    // The queue is fully drained (every busy tab either closed or raced
    // idle above) — the batch closeWorkspaceTabsSequentially opened is done.
    finalizeActiveCloseBatch();
  }, [pendingCloseQueue, classifyBusyTab, openBusyTabConfirmation, removeWorkspaceTab, finalizeActiveCloseBatch]);

  // Resolves the open busy-tab dialog. Keep running just closes the tab (the
  // terminal process, or the chat's server runtime finishing the turn or
  // holding the approval with no viewer, carries on). Stop first stops the
  // terminal, or sends the same interrupt as the chat's Stop button.
  const closeBusyTab = useCallback(async (kind: "terminal" | "chat", stop: boolean) => {
    const target = kind === "terminal" ? pendingTerminalClose : pendingChatClose;
    if (!target) return;
    const finish = () => {
      if (kind === "terminal") setPendingTerminalClose(null);
      else setPendingChatClose(null);
      removeWorkspaceTab(target.tabId);
      advanceCloseQueue();
    };
    if (!stop) { finish(); return; }
    setTerminalCloseBusy(true);
    setTerminalCloseError(null);
    const fallbackError = kind === "terminal" ? "Unable to stop terminal" : "Unable to stop the chat";
    try {
      if (pendingTerminalClose && kind === "terminal") {
        const response = await fetch(`/api/terminals/${encodeURIComponent(pendingTerminalClose.terminal.id)}/stop`, { method: "POST" });
        const data = await response.json() as { terminal?: TerminalSession; error?: string };
        if (!response.ok) throw new Error(data.error || fallbackError);
        if (data.terminal) updateTerminals((current) => [...current.filter((item) => item.id !== data.terminal!.id), data.terminal!]);
      } else if (pendingChatClose && kind === "chat") {
        const { chat } = pendingChatClose;
        const response = await fetch(`/api/${chat.kind}/chat/${encodeURIComponent(chat.id)}/interrupt`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(chat.kind === "claude" ? { cwd: chat.cwd } : {}),
        });
        const data = await response.json().catch(() => ({})) as { error?: string; code?: string };
        // The turn ended meanwhile: there is nothing left to stop.
        if (!response.ok && data.code !== "no_active_turn") throw new Error(data.error || fallbackError);
      }
      finish();
    } catch (cause) { setTerminalCloseError(cause instanceof Error ? cause.message : fallbackError); }
    finally { setTerminalCloseBusy(false); }
  }, [advanceCloseQueue, fetch, pendingChatClose, pendingTerminalClose, removeWorkspaceTab, updateTerminals]);

  // Cancel stops the bulk-close queue outright (see the dialogs below). Only
  // one of the two pending slots is ever set, so clearing both is safe.
  const cancelPendingClose = useCallback(() => {
    if (terminalCloseBusy) return;
    setPendingTerminalClose(null);
    setPendingChatClose(null);
    setPendingCloseQueue([]);
    finalizeActiveCloseBatch();
  }, [finalizeActiveCloseBatch, terminalCloseBusy]);

  const handleSelectWorkspaceTab = useCallback((tabId: string) => {
    dispatchCenter({ type: "select", id: tabId });
    setActiveTopPanel(null);
  }, []);

  const beginTerminalSplitResize = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const container = event.currentTarget.parentElement;
    const split = terminalSplit;
    if (!container || !split) return;
    event.preventDefault();
    const onMove = (moveEvent: PointerEvent) => {
      const rect = container.getBoundingClientRect();
      const direction = isMobile ? "vertical" : split.direction;
      const raw = direction === "horizontal" ? (moveEvent.clientX - rect.left) / rect.width * 100 : (moveEvent.clientY - rect.top) / rect.height * 100;
      setTerminalSplit((current) => current ? { ...current, ratio: Math.max(20, Math.min(80, raw)) } : null);
    };
    const onUp = () => { document.removeEventListener("pointermove", onMove); document.removeEventListener("pointerup", onUp); };
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onUp, { once: true });
  }, [isMobile, terminalSplit, setTerminalSplit]);

  const handleCodexSessionChanged = useCallback((change: { id: string; action: "rename" | "archive" | "unarchive" | "delete"; name?: string }) => {
    if (change.action === "rename" && change.name) {
      const name = change.name;
      dispatchCenter({ type: "update", update: (tab) => tab.kind !== "pi" && tab.sourceSessionId === change.id ? { ...tab, label: name, ...(tab.kind === "codex-chat" || tab.kind === "claude-chat" ? { sessionName: name } : {}) } : tab });
      return;
    }
    if (change.action !== "archive" && change.action !== "delete") return;
    dispatchCenter({ type: "removeWhere", predicate: (tab) => (tab.kind === "codex-chat" || tab.kind === "claude-chat") && tab.sourceSessionId === change.id });
  }, []);

  const handleAgentTerminalRemoved = useCallback((terminalId: string) => {
    updateTerminals((current) => current.filter((terminal) => terminal.id !== terminalId));
    dispatchCenter({ type: "removeWhere", predicate: (tab) => "terminalId" in tab && tab.terminalId === terminalId });
  }, [updateTerminals]);

  const [gitTarget, setGitTarget] = useState<{ tab: "branch" | "changes" }>();
  const openGitReview = useCallback(async (tab?: "branch" | "changes") => {
    if (!activeCwd) return;
    if (activeFileTabId && activeFileTabId !== GIT_REVIEW_TAB_ID && dirtyFileTabsRef.current.has(activeFileTabId) && !await confirmDiscardFileTab(activeFileTabId)) return;
    setGitTarget(tab ? { tab } : undefined);
    dispatchSide({ type: "openGitReview" });
    if (isMobile) setSidebarOpen(false);
  }, [activeCwd, activeFileTabId, confirmDiscardFileTab, isMobile]);

  const devTasksTab = side.tabs.find((tab) => tab.id === DEV_TASKS_TAB_ID);
  const openDevTasks = useCallback(async (target: DevTasksTarget) => {
    const taskId = target.taskId || undefined;
    const draftId = taskId ? undefined : target.draftId || undefined;
    const specId = taskId ? target.specId || undefined : undefined;
    const section = taskId ? target.section || undefined : undefined;
    // Pointing at another spec of the shown task keeps the same task view (and its unsaved edits).
    const same = devTasksTab?.kind === "dev-tasks" && devTasksTab.taskId === taskId && devTasksTab.draftId === draftId;
    // Retargeting the dev-tasks tab replaces what it shows, so its unsaved edits need the same check as switching tabs.
    if (activeFileTabId && !(activeFileTabId === DEV_TASKS_TAB_ID && same) && dirtyFileTabsRef.current.has(activeFileTabId) && !await confirmDiscardFileTab(activeFileTabId)) return;
    dispatchSide({ type: "openDevTasks", ...(taskId ? { taskId, ...(specId ? { specId } : {}), ...(section ? { section } : {}) } : draftId ? { draftId } : {}) });
    if (isMobile) setSidebarOpen(false);
  }, [activeFileTabId, confirmDiscardFileTab, devTasksTab, isMobile]);
  const navigateDevTasks = useCallback((target: DevTasksTarget) => dispatchSide({ type: "openDevTasks", ...target }), []);
  const handleDevTasksDirtyChange = useCallback((dirty: boolean) => handleFileTabDirtyChange(DEV_TASKS_TAB_ID, dirty), [handleFileTabDirtyChange]);
  /**
   * Puts text in front of a Pi composer and shows it; never sends. With `sessionId` only that chat
   * receives it: the open one directly, another one through its saved draft before it is selected.
   * Resolves to null on success, else a message for the user (nothing was inserted anywhere).
   */
  const insertPiDraft = useCallback(async (prompt: string, sessionId?: string): Promise<string | null> => {
    if (!chatStorage.ready) return "Chat drafts are still loading. Nothing was sent. Try again shortly.";
    // On phones the right panel covers the chat.
    const reveal = () => { if (isMobile) setRightPanelOpen(false); };
    if (!sessionId || selectedSession?.id === sessionId) {
      if (!chatInputRef.current) return "Open a Pi chat and try again. Nothing was sent.";
      // An empty prompt only brings the chat forward (e.g. the plan was confirmed and the chat continues by itself).
      if (prompt) chatInputRef.current.prependText(prompt);
      activateWorkspaceTab("pi");
      reveal();
      return null;
    }
    let record: SessionInfo | undefined;
    try {
      const body = await readSessionListWithin(10_000);
      record = body.sessions.find((item) => item.id === sessionId);
    } catch { /* reported below */ }
    if (!record) return `Could not open the main chat (Pi session ${sessionId}). It may have been deleted. No prompt was inserted into another chat.`;
    const name = record.name || record.firstMessage || sessionId;
    const previous = getDraft(sessionId);
    // ChatInput restores this draft when the session's composer mounts.
    setDraft(sessionId, { value: [prompt, previous?.value].filter((text) => text?.trim()).join("\n\n"), images: previous?.images ?? [] });
    if (!await handleSelectSession(record)) {
      setDraft(sessionId, previous ?? { value: "", images: [] });
      return `Could not switch to the main chat “${name}”. No prompt was inserted.`;
    }
    reveal();
    return null;
  }, [activateWorkspaceTab, chatStorage.ready, getDraft, handleSelectSession, isMobile, readSessionListWithin, selectedSession?.id, setDraft, setRightPanelOpen]);

  const handleOpenGitReview = useCallback(() => {
    if (rightPanelOpen && activeFileTabId === GIT_REVIEW_TAB_ID) {
      handleCloseFileTab(GIT_REVIEW_TAB_ID);
      return;
    }
    openGitReview();
  }, [rightPanelOpen, activeFileTabId, handleCloseFileTab, openGitReview]);

  const openTerminalTab = useCallback((terminal: TerminalSession, preferredLabel?: string) => {
    dispatchCenter({ type: "open", tab: { id: terminalTabId(terminal.id), label: preferredLabel || terminal.title || (terminal.provider === "shell" ? "Terminal" : `${terminal.provider} terminal`), kind: "terminal", terminalId: terminal.id, terminalProvider: terminal.provider, terminalPermissionMode: terminal.permissionMode, terminalLaunchMode: terminal.launchMode, terminalNoAltScreen: terminal.noAltScreen, terminalModel: terminal.model, terminalWebSearch: terminal.webSearch, terminalChatMode: terminal.chatMode, cwd: terminal.cwd, sourceSessionId: terminal.sourceSessionId, status: terminal.state === "running" ? "running" : "ended" } });
  }, []);

  const handleTerminalCreated = useCallback((terminal: TerminalSession, preferredLabel?: string) => {
    updateTerminals((current) => [...current.filter((item) => item.id !== terminal.id), terminal]);
    openTerminalTab(terminal, preferredLabel);
    setNewTerminalProvider(null);
    if (isMobile) setSidebarOpen(false);
  }, [isMobile, openTerminalTab, updateTerminals]);

  const restartUnavailableTerminal = useCallback(async (tab: TerminalTab): Promise<TerminalSession | null> => {
    if (!tab.terminalProvider || !tab.cwd) return null;
    if (terminalRestoreInFlightRef.current.has(tab.id)) return null;
    terminalRestoreInFlightRef.current.add(tab.id);
    setTerminalRestartingId(tab.id);
    setTerminalRestartError(null);
    setTerminalRestoreErrors((current) => { const next = { ...current }; delete next[tab.id]; return next; });
    try {
      if (tab.terminalId) await fetch(`/api/terminals/${encodeURIComponent(tab.terminalId)}`, { method: "DELETE" }).catch(() => undefined);
      // Only a terminal that was originally launched with `resume` keeps a
      // source session id that still refers to itself. A `fork` terminal's
      // sourceSessionId is the PARENT session it forked from, so restarting
      // it with `--resume <sourceSessionId>` would resume into the parent's
      // session instead of starting a fresh one. A terminal launched `new`
      // never learns a retroactive session id (Claude has no equivalent of
      // Codex's unknownCodexTerminals reconciliation), so it also restarts
      // fresh.
      const canResume = (tab.terminalProvider === "codex" || tab.terminalProvider === "claude") && tab.terminalLaunchMode === "resume" && Boolean(tab.sourceSessionId);
      const response = await fetch("/api/terminals", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider: tab.terminalProvider, cwd: tab.cwd, permissionMode: tab.terminalPermissionMode, launchMode: canResume ? "resume" : "new", sourceSessionId: canResume ? tab.sourceSessionId : undefined, noAltScreen: tab.terminalNoAltScreen, model: tab.terminalModel, webSearch: tab.terminalWebSearch, chatMode: tab.terminalChatMode }) });
      const data = await response.json() as { terminal?: TerminalSession; error?: string };
      if (!response.ok || !data.terminal) throw new Error(data.error || "Unable to restart terminal");
      const renamedResponse = await fetch(`/api/terminals/${encodeURIComponent(data.terminal.id)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: tab.label }) });
      const renamedData = await renamedResponse.json() as { terminal?: TerminalSession };
      const restarted = renamedResponse.ok && renamedData.terminal ? renamedData.terminal : { ...data.terminal, title: tab.label };
      updateTerminals((current) => [...current.filter((item) => item.id !== restarted.id && item.id !== tab.terminalId), restarted]);
      dispatchCenter({ type: "update", update: (item) => item.id === tab.id && item.kind === "terminal" ? { ...item, terminalId: restarted.id, terminalProvider: restarted.provider, terminalPermissionMode: restarted.permissionMode, terminalLaunchMode: restarted.launchMode, terminalNoAltScreen: restarted.noAltScreen, terminalModel: restarted.model, terminalWebSearch: restarted.webSearch, terminalChatMode: restarted.chatMode, sourceSessionId: restarted.sourceSessionId, status: "running" } : item });
      setTerminalSplit((current) => current && tab.terminalId && current.secondaryTerminalId === tab.terminalId ? { ...current, secondaryTerminalId: restarted.id } : current);
      return restarted;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Unable to restart terminal";
      setTerminalRestartError(message);
      setTerminalRestoreErrors((current) => ({ ...current, [tab.id]: message }));
      return null;
    } finally { terminalRestoreInFlightRef.current.delete(tab.id); setTerminalRestartingId((current) => current === tab.id ? null : current); }
  }, [fetch, updateTerminals, setTerminalSplit]);

  const handleOpenCodexChat = useCallback((terminal: TerminalSession) => {
    dispatchCenter({ type: "open", tab: { id: codexChatTabId(terminal.id), label: "Codex Chat", kind: "codex-chat", terminalId: terminal.id, sourceSessionId: terminal.sourceSessionId, cwd: terminal.cwd, model: terminal.model } });
  }, []);

  const handleOpenCodexSessionChat = useCallback((target: CodexChatTarget) => {
    if (isMobile) setSidebarOpen(false);
    const settings = { sessionName: target.sessionName || undefined, cwd: target.cwd, ...definedOnly({ model: target.model, reasoningEffort: target.reasoningEffort, serviceTier: target.serviceTier, approvalPolicy: target.approvalPolicy }) };
    // An empty name falls back to the panel's own title and the thread's name;
    // an open tab keeps its label then (e.g. the first message of a new chat).
    const fields = { label: target.sessionName || "Codex Chat", ...settings };
    dispatchCenter({ type: "open", tab: { id: codexChatTabId(target.sessionId), kind: "codex-chat", sourceSessionId: target.sessionId, ...fields }, mergeExisting: target.sessionName ? fields : settings });
  }, [isMobile]);

  const handleNewCodexChat = useCallback((cwd: string) => {
    if (isMobile) setSidebarOpen(false);
    dispatchCenter({ type: "open", tab: { id: codexChatTabId(`new-${randomId()}`), label: "New Codex chat", kind: "codex-chat", cwd, newChat: true, approvalPolicy: "untrusted" } });
  }, [isMobile]);

  const handleCodexChatCreated = useCallback((tabId: string, cwd: string, threadId: string, title: string) => {
    const update = (tab: CenterTab): CenterTab => tab.id === tabId && tab.kind === "codex-chat" ? { ...tab, sourceSessionId: threadId, newChat: false, label: title || tab.label } : tab;
    dispatchCenter({ type: "update", update });
    // The project was switched while Codex started the chat: fix its saved tab, or going back would start a second chat.
    if (cwd !== centerHydratedCwdRef.current) {
      const saved = loadCenterState(workspaceStorage, cwd);
      saveCenterState(workspaceStorage, cwd, { ...saved, tabs: saved.tabs.map(update) });
    }
  }, [workspaceStorage]);

  const handleOpenClaudeSessionChat = useCallback((target: ClaudeChatTarget) => {
    if (isMobile) setSidebarOpen(false);
    const settings = { sessionName: target.sessionName || undefined, cwd: target.cwd, ...definedOnly({ model: target.model, permissionMode: target.permissionMode }) };
    const fields = { label: target.sessionName || "Claude Chat", ...settings };
    dispatchCenter({ type: "open", tab: { id: claudeChatTabId(target.sessionId), kind: "claude-chat", sourceSessionId: target.sessionId, ...fields }, mergeExisting: target.sessionName ? fields : settings });
  }, [isMobile]);

  const handleNewClaudeChat = useCallback((cwd: string) => {
    if (isMobile) setSidebarOpen(false);
    dispatchCenter({ type: "open", tab: { id: claudeChatTabId(`new-${randomId()}`), label: "New Claude chat", kind: "claude-chat", cwd, newChat: true, permissionMode: "default" } });
  }, [isMobile]);

  const handleForkClaudeChat = useCallback((target: ClaudeForkTarget) => {
    const id = claudeChatTabId(`new-${randomId()}`);
    if (target.draft) setDraft(`claude:${id}`, { value: target.draft, images: [] });
    const label = `${target.sessionName || "Claude Chat"} (fork)`;
    dispatchCenter({ type: "open", tab: { id, label, sessionName: label, kind: "claude-chat", cwd: target.cwd, newChat: true, forkOf: { sessionId: target.sessionId, ...definedOnly({ at: target.at }) }, permissionMode: target.permissionMode ?? "default", ...definedOnly({ model: target.model }) } });
  }, [setDraft]);

  const handleClaudeChatCreated = useCallback((tabId: string, cwd: string, sessionId: string, title: string) => {
    const update = (tab: CenterTab): CenterTab => tab.id === tabId && tab.kind === "claude-chat" ? { ...tab, sourceSessionId: sessionId, newChat: false, forkOf: undefined, label: title || tab.label } : tab;
    dispatchCenter({ type: "update", update });
    if (cwd !== centerHydratedCwdRef.current) {
      const saved = loadCenterState(workspaceStorage, cwd);
      saveCenterState(workspaceStorage, cwd, { ...saved, tabs: saved.tabs.map(update) });
    }
  }, [workspaceStorage]);

  const handleClaudeTabConfiguration = useCallback((tabId: string, configuration: { model?: string; permissionMode?: ClaudePermissionMode }) => {
    dispatchCenter({ type: "update", update: (tab) => tab.id === tabId && tab.kind === "claude-chat" ? { ...tab, ...configuration } : tab });
  }, []);

  const handleTerminalChanged = useCallback((terminal: TerminalSession) => {
    updateTerminals((current) => [...current.filter((item) => item.id !== terminal.id), terminal]);
    dispatchCenter({ type: "update", update: (tab) => tab.kind === "terminal" && tab.terminalId === terminal.id ? { ...tab, label: terminal.title || tab.label, terminalPermissionMode: terminal.permissionMode, terminalLaunchMode: terminal.launchMode, terminalNoAltScreen: terminal.noAltScreen, terminalModel: terminal.model, terminalWebSearch: terminal.webSearch, terminalChatMode: terminal.chatMode, sourceSessionId: terminal.sourceSessionId, status: terminal.state === "running" ? "running" : "ended" } : tab });
  }, [updateTerminals]);

  const handleTerminalConnection = useCallback((terminalId: string, connection: TerminalConnectionState) => {
    const status: TabStatus = connection === "connected" ? "running" : connection === "offline" ? "offline" : connection === "disconnected" ? "failed" : "connecting";
    dispatchCenter({ type: "update", update: (tab) => tab.kind === "terminal" && tab.terminalId === terminalId && tab.status !== status ? { ...tab, status } : tab });
  }, []);

  const handleCodexTabStatus = useCallback((tabId: string, status: "idle" | "running" | "approval") => {
    dispatchCenter({ type: "update", update: (tab) => tab.id === tabId && tab.status !== status ? { ...tab, status } : tab });
  }, []);

  const handleCodexTabConfiguration = useCallback((tabId: string, configuration: { model?: string; reasoningEffort?: string; serviceTier?: string; approvalPolicy?: "untrusted" | "on-request" | "never" }) => {
    dispatchCenter({ type: "update", update: (tab) => tab.id === tabId && tab.kind === "codex-chat" ? { ...tab, ...configuration } : tab });
  }, []);

  useEffect(() => {
    if (!activeCwd || centerHydratedCwd !== activeCwd || !terminalsLoaded) return;
    const available = new Set(terminalList.map((terminal) => terminal.id));
    const gone = (tab: CenterTab) => tab.kind === "terminal" && Boolean(tab.terminalId) && !available.has(tab.terminalId!) && tab.status !== "ended";
    // Dispatch only for a change: this effect runs whenever the tabs change, and
    // a no-op dispatch still re-renders, which (while other tab updates are
    // pending) yields a new tabs array and runs it again, without end.
    if (workspaceTabs.some(gone)) dispatchCenter({ type: "update", update: (tab) => gone(tab) ? { ...tab, status: "ended" } as CenterTab : tab });
    if (terminalSplit) {
      const restoreTabs = getMissingSplitTerminalTabs(workspaceTabs.filter((tab): tab is TerminalTab => tab.kind === "terminal"), terminalSplit, available);
      const restoreKey = `${activeCwd}:${terminalSplit.primaryTabId}:${terminalSplit.secondaryTerminalId}`;
      if (restoreTabs.length > 0 && splitRestoreAttemptRef.current !== restoreKey) {
        splitRestoreAttemptRef.current = restoreKey;
        void Promise.all(restoreTabs.map((tab) => restartUnavailableTerminal(tab)));
      }
    }
  }, [activeCwd, centerHydratedCwd, restartUnavailableTerminal, terminalList, terminalSplit, terminalsLoaded, workspaceTabs]);

  const workspaceActivity = useWorkspaceActivity(places);
  const projectGitStatus = useProjectGitStatus(projects, explorerRefreshKey);
  const bottomBar = useBottomBar();
  const bottomBarIds = useMemo(() => new Set(inHub ? hubBarProjects : bottomBar.entries.map((entry) => entry.id)), [bottomBar.entries, hubBarProjects, inHub]);
  const { add: addToBottomBar, remove: removeFromBottomBar, sync: syncBottomBar } = bottomBar;
  useEffect(() => { syncBottomBar(projects); }, [projects, syncBottomBar]);
  const handleSelectBottomBar = useCallback(async (workspace: ProjectWorkspace) => { await activateProjectWorkspace(workspace); }, [activateProjectWorkspace]);
  const handleToggleBottomBar = useCallback((workspace: ProjectWorkspace) => {
    if (inHub) sendToHub({ type: "toggle-bar", projectRoot: workspace.projectRoot, cwd: workspace.cwd, label: workspace.label });
    else if (bottomBarIds.has(workspace.id)) removeFromBottomBar(workspace.id); else addToBottomBar(workspace);
  }, [inHub, sendToHub, bottomBarIds, removeFromBottomBar, addToBottomBar]);
  const { refreshSessionLabels } = workspaceActivity;
  const openActivityCenter = useCallback(() => {
    refreshSessionLabels();
    setActivityCenterOpen(true);
  }, [refreshSessionLabels]);
  const closeActivityCenter = useCallback(() => setActivityCenterOpen(false), []);

  // Rail activity items open a specific session/terminal/Codex chat, possibly
  // in another project. The open waits until that project's center panel state
  // is hydrated (and, for terminals, its terminal list is loaded): the project
  // switch restores saved tabs, which would otherwise replace the opened tab.
  // `token` is the project switch that must still be current when it runs
  // (null while activation is in flight); activation may canonicalize the cwd,
  // so the cwd to wait for comes from the activation itself.
  const [activityOpenIntent, setActivityOpenIntent] = useState<{ seq: number; item: ActivityTarget; token: number | null; cwd: string | null } | null>(null);
  const activityOpenSeqRef = useRef(0);
  // A Pi item carries the SessionInfo the rail cached when the session started
  // running, so its name can be stale. Look up the current record as soon as
  // the item is clicked (in parallel with any project activation) and open with
  // that, falling back to the cached record.
  const activityFreshSessionRef = useRef<{ seq: number; session: Promise<SessionInfo> } | null>(null);
  const openHubConversation = useCallback(({ kind, id, title }: import("@/lib/hub-protocol").HubConversation, projectRoot: string, { token, cwd }: { token: number; cwd: string }) => {
    const item = notificationTarget({ kind, targetId: id, title, projectRoot, cwd });
    const seq = ++activityOpenSeqRef.current;
    activityFreshSessionRef.current = item.kind === "pi" ? { seq, session: fetchFreshSessionInfo(item.session) } : null;
    setActivityOpenIntent({ seq, item, token, cwd });
  }, [fetchFreshSessionInfo]);
  const handleChosenByHub = useCallback(() => setInitialSessionRestored(true), []);
  useHubProjects({
    choice: hubChoice,
    workspaces: projectWorkspacesHydrated ? places : null,
    // The rail's entry changes project and folder together. Nothing is open before there is a folder.
    shown: (activeCwd && places.find((workspace) => workspace.id === activeProjectId)) || null,
    isDark,
    activate: activateProjectWorkspace,
    resume: withLatestChat,
    onConversation: openHubConversation,
    onChosen: handleChosenByHub,
    unsavedFiles: dirtyFileTabsRef,
  });

  const handleOpenActivityItem = useCallback((workspace: ProjectWorkspace, item: ActivityTarget) => {
    const seq = ++activityOpenSeqRef.current;
    activityFreshSessionRef.current = item.kind === "pi" ? { seq, session: fetchFreshSessionInfo(item.session) } : null;
    // Terminals are grouped under a workspace by cwd or project root, but the
    // center only loads the active cwd's terminals. A terminal in another
    // directory of the project (e.g. the main checkout while a worktree is
    // active) needs the workspace activated in that directory.
    const targetCwd = item.kind === "terminal" ? item.cwd : null;
    if (workspace.id === activeProjectId && activeCwd && (!targetCwd || targetCwd === activeCwd)) {
      setActivityOpenIntent({ seq, item, token: projectSwitchTokenRef.current, cwd: activeCwd });
      return;
    }
    setActivityOpenIntent({ seq, item, token: null, cwd: null });
    let activated = false;
    void activateProjectWorkspace(targetCwd ? { ...workspace, cwd: targetCwd } : workspace, ({ token, cwd }) => {
      activated = true;
      setActivityOpenIntent((current) => current?.seq === seq ? { ...current, token, cwd } : current);
    }).finally(() => {
      if (activated) return;
      // Activation failed (e.g. the path is no longer authorized): fall back
      // to the activity center instead of leaving the click with no effect.
      setActivityOpenIntent((current) => current?.seq === seq ? null : current);
      if (activityOpenSeqRef.current === seq) openActivityCenter();
    });
  }, [activateProjectWorkspace, activeCwd, activeProjectId, fetchFreshSessionInfo, openActivityCenter]);

  // A file picked in the quick switcher, or Git Review picked in the activity
  // center, for another project opens once that project is active and its
  // side panels are loaded.
  const [sideOpenIntent, setSideOpenIntent] = useState<{ target: SideOpenTarget; key: string; token: number | null } | null>(null);
  const openSideTarget = useCallback((target: SideOpenTarget) => {
    if (target.kind === "file") handleOpenFile(target.path, getFileName(target.path));
    else if (target.kind === "dev-tasks") openDevTasks({ taskId: target.taskId, draftId: target.draftId, specId: target.specId, section: target.section });
    else openGitReview();
  }, [handleOpenFile, openDevTasks, openGitReview]);
  const openInProject = useCallback((workspace: ProjectWorkspace, target: SideOpenTarget) => {
    if (workspace.id === activeProjectId) {
      openSideTarget(target);
      return;
    }
    const key = target.kind === "file" ? `file:${target.path}` : `${target.kind}:${workspace.id}`;
    setSideOpenIntent({ target, key, token: null });
    let activated = false;
    void activateProjectWorkspace(workspace, ({ token }) => {
      activated = true;
      setSideOpenIntent((current) => current?.key === key ? { ...current, token } : current);
    }).finally(() => {
      if (!activated) setSideOpenIntent((current) => current?.key === key && current.token === null ? null : current);
    });
  }, [activateProjectWorkspace, activeProjectId, openSideTarget]);
  const handleOpenProjectFile = useCallback((workspace: ProjectWorkspace, filePath: string) => openInProject(workspace, { kind: "file", path: filePath }), [openInProject]);
  const handleOpenProjectGit = useCallback((workspace: ProjectWorkspace) => openInProject(workspace, { kind: "git" }), [openInProject]);
  useEffect(() => {
    const intent = sideOpenIntent;
    if (!intent || intent.token === null) return;
    // The user moved to another project before it could open.
    if (intent.token !== projectSwitchTokenRef.current) {
      setSideOpenIntent(null);
      return;
    }
    if (!activeProjectId || sideHydratedProject !== activeProjectId) return;
    setSideOpenIntent(null);
    openSideTarget(intent.target);
  }, [activeProjectId, openSideTarget, sideHydratedProject, sideOpenIntent]);
  const sideOpenIntentKey = sideOpenIntent?.key ?? null;
  useEffect(() => {
    if (sideOpenIntentKey === null) return;
    const timer = setTimeout(() => setSideOpenIntent((current) => current?.key === sideOpenIntentKey ? null : current), 10_000);
    return () => clearTimeout(timer);
  }, [sideOpenIntentKey]);

  // An intent that cannot run soon (e.g. the terminal list never loads) is
  // dropped rather than popping a tab open much later.
  const activityOpenIntentSeq = activityOpenIntent?.seq ?? null;
  useEffect(() => {
    if (activityOpenIntentSeq === null) return;
    const timer = setTimeout(() => setActivityOpenIntent((current) => current?.seq === activityOpenIntentSeq ? null : current), 10_000);
    return () => clearTimeout(timer);
  }, [activityOpenIntentSeq]);

  useEffect(() => {
    const intent = activityOpenIntent;
    if (!intent || intent.token === null) return;
    // The user moved to another project (or cwd) before it could open.
    if (intent.token !== projectSwitchTokenRef.current || activeCwd !== intent.cwd) {
      setActivityOpenIntent(null);
      return;
    }
    if (!activeCwd || centerHydratedCwd !== activeCwd) return;
    if (intent.item.kind === "terminal" && !terminalsLoaded) return;
    setActivityOpenIntent(null);
    const { item } = intent;
    if (item.kind === "terminal") {
      // Only open a terminal this cwd actually has: a tab without a live record
      // shows "unavailable", and its Restart would delete the real process
      // (or the record was removed after the item was listed).
      const current = terminals[item.id];
      if (!current) return;
      if (isMobile) closeMobileOverlays();
      openTerminalTab(current);
      return;
    }
    if (isMobile) closeMobileOverlays();
    if (item.kind === "pi") {
      // Supersede the activation's pending restore of the project's last session.
      const token = ++projectSwitchTokenRef.current;
      const selectedAtOpen = selectedSessionIdRef.current;
      const pending = activityFreshSessionRef.current?.seq === intent.seq ? activityFreshSessionRef.current.session : Promise.resolve(item.session);
      activityFreshSessionRef.current = null;
      void pending.then((session) => {
        // Superseded while the lookup was in flight: another project switch,
        // another activity item, or the user picked a session themselves.
        if (token !== projectSwitchTokenRef.current || intent.seq !== activityOpenSeqRef.current || selectedSessionIdRef.current !== selectedAtOpen) return;
        handleSelectSession(session);
      });
    } else if (item.kind === "claude") {
      const existing = workspaceTabs.find((tab) => tab.kind === "claude-chat" && (tab.id === claudeChatTabId(item.id) || tab.sourceSessionId === item.id));
      if (existing) activateWorkspaceTab(existing.id);
      // No tab: take the model and permission its process runs with.
      else handleOpenClaudeSessionChat({ sessionId: item.id, sessionName: "", cwd: item.cwd, ...claudeReopenSettings(claudeRuntimes?.find((runtime) => runtime.sessionId === item.id)) });
    } else {
      const threadId = item.id;
      const existing = workspaceTabs.find((tab) => tab.kind === "codex-chat" && (tab.id === codexChatTabId(threadId) || tab.sourceSessionId === threadId));
      if (existing) activateWorkspaceTab(existing.id);
      // A running runtime was started from a chat tab; reopen it with the
      // settings that runtime uses (new-chat defaults if it has gone). No
      // session name, so the panel shows the thread's own name.
      else handleOpenCodexSessionChat({ sessionId: threadId, sessionName: "", cwd: item.cwd, ...codexReopenSettings(codexRuntimes?.find((runtime) => runtime.threadId === threadId)) });
    }
  }, [activateWorkspaceTab, activeCwd, activityOpenIntent, centerHydratedCwd, claudeRuntimes, closeMobileOverlays, codexRuntimes, handleOpenClaudeSessionChat, handleOpenCodexSessionChat, handleSelectSession, isMobile, openTerminalTab, terminals, terminalsLoaded, workspaceTabs]);

  // A clicked system notification (public/sw.js) opens its entry: in this
  // window through a service worker message, or in a new one through
  // `/?notification=<id>`. It waits for the notification log and the initial
  // project, so the startup restore cannot replace what it opens.
  const [pendingNotificationId, setPendingNotificationId] = useState<string | null>(null);
  const notificationLog = useWorkspaceStatusSelector((snapshot) => snapshot.notifications);
  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get("notification");
    if (requested) {
      setPendingNotificationId(requested);
      if (!workspaceMachine()) router.replace("/", { scroll: false });
    }
    if (!("serviceWorker" in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; id?: unknown } | null;
      if (data?.type !== "pi-web:open-notification" || typeof data.id !== "string") return;
      setPendingNotificationId(data.id);
      (event.source as ServiceWorker | null)?.postMessage({ type: "pi-web:notification-received", id: data.id });
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    // A click that reached this window before it was listening is sent again now.
    navigator.serviceWorker.controller?.postMessage({ type: "pi-web:ready" });
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- read once on mount
  }, []);
  useEffect(() => {
    if (!pendingNotificationId || !notificationLog || !projectWorkspacesHydrated || (activeProjectId && !activeCwd)) return;
    setPendingNotificationId(null);
    closeActivityCenter();
    const notification = notificationLog.find((entry) => entry.id === pendingNotificationId);
    if (notification && !notification.read) void markNotificationsRead({ ids: [notification.id] });
    // Pruned from the log: the activity center lists what is left.
    if (!notification) { openActivityCenter(); return; }
    // A closed project is reopened (activation adds it back to the rail).
    handleOpenActivityItem(notificationOpenWorkspace(notification, places).workspace, notificationTarget(notification));
  }, [activeCwd, activeProjectId, closeActivityCenter, handleOpenActivityItem, markNotificationsRead, notificationLog, openActivityCenter, pendingNotificationId, places, projectWorkspacesHydrated]);

  // Notifications about the tab being looked at are read: when they arrive
  // while the window has focus, and when the tab or the window gets it (on a
  // phone, not while the sidebar covers the tab).
  const [windowFocused, setWindowFocused] = useState(false);
  useEffect(() => {
    const update = () => setWindowFocused(document.visibilityState === "visible" && document.hasFocus());
    update();
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  const obscured = useContext(HubObscured);
  const viewedTab = windowFocused && !settingsOpen && !obscured && !(isMobile && (sidebarOpen || rightPanelOpen)) ? workspaceTabs.find((tab) => tab.id === activeWorkspaceTabId) : undefined;
  const viewedPiSessionId = selectedSession?.id ?? null;
  useHubPresence(workspaceMachine(), viewedTab, viewedPiSessionId);
  useEffect(() => {
    if (viewedTab && notificationLog) void markNotificationsRead({ ids: unreadNotificationsForTab(notificationLog, viewedTab, viewedPiSessionId) });
  }, [markNotificationsRead, notificationLog, viewedPiSessionId, viewedTab]);

  // The context value is ref-backed so its identity never changes. Consumers
  // derive callbacks from it (e.g. ChatWindow's onOpenFile) and MessageView's
  // memo comparator relies on stable callback identity; recreating the value on
  // every tab/terminal change would re-render the whole message list.
  const botHere = bots.find((bot) => bot.workspace === activeCwd);
  const activeCenterTab = workspaceTabs.find((tab) => tab.id === activeWorkspaceTabId);
  const openInBot = (bot: BotView, chat: BotChat | null, draft?: string) => {
    setBotOpening({ workspace: bot.workspace, chat, ...(draft && { draft }) });
    if (bot.workspace === activeCwd) return;
    void activateProjectWorkspace({ id: bot.workspace, projectRoot: bot.workspace, cwd: bot.workspace, label: bot.name, lastActive: Date.now(), ...projectWorkspaces.find((item) => item.id === bot.workspace), sessionId: null });
  };
  const openInBotRef = useRef(openInBot);
  openInBotRef.current = openInBot;
  // Its saved tabs are restored first, which would replace what is opened before.
  useEffect(() => {
    if (!botOpening || !botHere || botOpening.workspace !== botHere.workspace || centerHydratedCwd !== botHere.workspace) return;
    const { chat, draft } = botOpening, { agent, workspace: cwd } = botHere, model = agent.model?.modelId;
    const start = randomId(), id = agent.engine === "claude" ? claudeChatTabId(`new-${start}`) : codexChatTabId(`new-${start}`), key = agent.engine === "pi" ? `new:${cwd}` : `${agent.engine}:${id}`;
    if (draft && !chat) { const previous = getDraft(key); setDraft(key, { value: [draft, previous?.value].filter((part) => part?.trim()).join("\n\n"), images: previous?.images ?? [] }); }
    setBotOpening(null);
    if (chat) handleOpenActivityItem({ id: cwd, projectRoot: cwd, cwd, label: botHere.name, sessionId: null, lastActive: Date.now() }, notificationTarget({ kind: chat.engine, targetId: chat.id, title: chat.title, projectRoot: cwd, cwd }));
    else if (agent.engine === "claude") dispatchCenter({ type: "open", tab: { id, label: "New chat", kind: "claude-chat", cwd, newChat: true, permissionMode: "default", ...definedOnly({ model }) } });
    else if (agent.engine === "codex") dispatchCenter({ type: "open", tab: { id, label: "New chat", kind: "codex-chat", cwd, newChat: true, approvalPolicy: "on-request", ...definedOnly({ model, reasoningEffort: agent.effort || undefined }) } });
    else { activateWorkspaceTab("pi"); handleNewSession("", cwd); }
  }, [activateWorkspaceTab, botHere, botOpening, centerHydratedCwd, getDraft, handleNewSession, handleOpenActivityItem, setDraft]);
  // The panel opens with a Bot until it is closed there.
  const botPanelKey = botHere && `tianforge:bot-panel-closed:${botHere.id}`;
  useEffect(() => {
    if (!botPanelKey || isMobile || sideHydratedProject !== activeProjectId) return;
    setBotPanel((current) => current ?? "tasks");
    try { if (workspaceStorage.getItem(botPanelKey) !== "1") setRightPanelOpen(true); } catch { setRightPanelOpen(true); }
  }, [activeProjectId, botPanelKey, isMobile, setRightPanelOpen, sideHydratedProject, workspaceStorage]);
  const closeBotPanel = () => { setRightPanelOpen(false); try { if (botPanelKey && !isMobile) workspaceStorage.setItem(botPanelKey, "1"); } catch { /* It opens again next time. */ } };
  // A file opened from it takes its place.
  useEffect(() => { if (activeFileTabId) setBotPanel(null); }, [activeFileTabId]);
  const botPanelTab = botHere && (botPanel ?? (activeFileTabId ? null : "tasks"));
  const latestWorkspaceActions: WorkspaceActions = {
    openDevelopmentTask: (cwd, target) => {
      setActivityCenterOpen(false);
      const devTarget = { kind: "dev-tasks" as const, ...(target?.taskId ? { taskId: target.taskId, ...(target.specId ? { specId: target.specId } : {}), ...(target.section ? { section: target.section } : {}) } : target?.draftId ? { draftId: target.draftId } : {}) };
      const workspace = cwd === activeCwd ? null : notificationOpenWorkspace({ cwd }, projectWorkspaces).workspace;
      if (!workspace || workspace.id === activeProjectId) openDevTasks(target ?? {});
      else openInProject(workspace, devTarget);
    },
    showWorktrees: () => {
      setSidebarOpen(true);
      if(isMobile){
        prepareMobileOverlayHistory();
        setMobileSidebarModule("sessions");
        setRightPanelOpen(false);
      }
      requestWorktrees(n=>n+1);
    },
    quoteRecordedLine: (draft, text) => {
      const candidates = [...chatPorts(scope).entries()].filter(([, port]) => port.draft === draft);
      const target = candidates.find(([id]) => id === activeWorkspaceTabId) ?? candidates[0];
      if (!target || !workspaceTabs.some(tab => tab.id === target[0])) return false;
      target[1].insert(text);
      activateWorkspaceTab(target[0]);
      if (isMobile) setRightPanelOpen(false);
      return true;
    },
    openSession: ({ kind, sessionId, cwd, projectRoot, title }) => {
      const target = { kind, targetId: sessionId, cwd, projectRoot, title };
      handleOpenActivityItem(notificationOpenWorkspace(target, places).workspace, notificationTarget(target));
    },
    openBot: ({ workspace, name }) => openWorkspace(places.find((item) => item.id === workspace)
      ?? { id: workspace, projectRoot: workspace, cwd: workspace, label: name, sessionId: null, lastActive: Date.now() }),
    openBotChat: (bot, chat) => { if (isMobile) setSidebarOpen(false); void leaveBotPage().then((left) => { if (left) openInBot(bot, chat); }); },
    newBotChat: (bot) => { if (isMobile) setSidebarOpen(false); void leaveBotPage().then((left) => { if (left) openInBot(bot, null); }); },
    chatChanged: ({ engine, id }, action, name) => {
      if (engine !== "pi") handleCodexSessionChanged({ id, action, name });
      else if (action === "delete") handleSessionDeleted(id);
      else setRefreshKey((key) => key + 1);
    },
    manageBots: (id, page = "identity") => { setActivityCenterOpen(false); if (isMobile) setSidebarOpen(false); void leaveBotPage().then((left) => { if (left) setBotPage({ id, page }); }); },
    revealChat: ({ engine, id, cwd }) => {
      if (engine === "pi" || isBotWorkspace(cwd)) return revealSession(id);
      handleRevealAgent(workspaceTabs.find((tab) => (tab.kind === "codex-chat" || tab.kind === "claude-chat") && tab.sourceSessionId === id)
        ?? { id, label: "", kind: `${engine}-chat`, sourceSessionId: id });
    },
    showBotPanel: (tab) => { setBotPanel(tab); if (isMobile) prepareMobileOverlayHistory(); setRightPanelOpen(true); },
    quoteInChat: (text) => ports.get(activeWorkspaceTabId)?.insert(text),
    refreshFiles: handleExplorerRefresh,
    insertPiDraft,
    isFileDirty: (path) => dirtyFileTabsRef.current.has(fileTabId(path)),
    openTurnChanges: async (target) => {
      const id = turnChangesTabId(target.sessionId, target.replyEntryId, target.filePath, target.provider);
      if (activeFileTabId && activeFileTabId !== id && dirtyFileTabsRef.current.has(activeFileTabId) && !await confirmDiscardFileTab(activeFileTabId)) return;
      dispatchSide({ type: "openTurnChanges", ...target });
      if (isMobile) setSidebarOpen(false);
    },
    openFile: (filePath, options) => handleOpenFile(filePath, getFileName(filePath), options?.sourceSessionId),
    toggleGitReview: handleOpenGitReview,
    openTerminal: handleTerminalCreated,
    openCodexChat: handleOpenCodexSessionChat,
    newCodexChat: handleNewCodexChat,
    openClaudeChat: handleOpenClaudeSessionChat,
    newClaudeChat: handleNewClaudeChat,
    forkClaudeChat: handleForkClaudeChat,
    closeTab: (tabId) => (fileTabs.some((tab) => tab.id === tabId) ? handleCloseFileTab(tabId) : handleCloseWorkspaceTab(tabId)),
    revealInExplorer: handleRevealFileInExplorer,
    // A file outside the project is starred with its own folder as its project.
    toggleFavoriteFile: (filePath) => void toggleFavoriteFile(filePath, activeProjectId && [activeProjectId, activeCwd].some((root) => root && filePath.startsWith(`${root}/`)) ? activeProjectId : getFileDirectory(filePath)),
  };
  const workspaceActionsRef = useRef(latestWorkspaceActions);
  workspaceActionsRef.current = latestWorkspaceActions;
  const workspaceActions = useMemo<WorkspaceActions>(() => ({
    openDevelopmentTask: (cwd, target) => workspaceActionsRef.current.openDevelopmentTask(cwd, target),
    showWorktrees: () => workspaceActionsRef.current.showWorktrees?.(),
    quoteRecordedLine: (draft, text) => workspaceActionsRef.current.quoteRecordedLine!(draft, text),
    openSession: (target) => workspaceActionsRef.current.openSession(target),
    openBot: (bot) => workspaceActionsRef.current.openBot(bot),
    openBotChat: (bot, chat) => workspaceActionsRef.current.openBotChat(bot, chat),
    newBotChat: (bot) => workspaceActionsRef.current.newBotChat(bot),
    chatChanged: (chat, action, name) => workspaceActionsRef.current.chatChanged(chat, action, name),
    manageBots: (id, page) => workspaceActionsRef.current.manageBots(id, page),
    revealChat: (chat) => workspaceActionsRef.current.revealChat(chat),
    showBotPanel: (tab) => workspaceActionsRef.current.showBotPanel(tab),
    quoteInChat: (text) => workspaceActionsRef.current.quoteInChat(text),
    refreshFiles: () => workspaceActionsRef.current.refreshFiles(),
    insertPiDraft: (prompt, sessionId) => workspaceActionsRef.current.insertPiDraft(prompt, sessionId),
    isFileDirty: (path) => workspaceActionsRef.current.isFileDirty(path),
    openTurnChanges: (target) => workspaceActionsRef.current.openTurnChanges(target),
    openFile: (filePath, options) => workspaceActionsRef.current.openFile(filePath, options),
    toggleGitReview: () => workspaceActionsRef.current.toggleGitReview(),
    openTerminal: (terminal, label) => workspaceActionsRef.current.openTerminal(terminal, label),
    openCodexChat: (target) => workspaceActionsRef.current.openCodexChat(target),
    newCodexChat: (cwd) => workspaceActionsRef.current.newCodexChat(cwd),
    openClaudeChat: (target) => workspaceActionsRef.current.openClaudeChat(target),
    newClaudeChat: (cwd) => workspaceActionsRef.current.newClaudeChat(cwd),
    forkClaudeChat: (target) => workspaceActionsRef.current.forkClaudeChat(target),
    closeTab: (tabId) => workspaceActionsRef.current.closeTab(tabId),
    revealInExplorer: (filePath) => workspaceActionsRef.current.revealInExplorer(filePath),
    toggleFavoriteFile: (filePath) => workspaceActionsRef.current.toggleFavoriteFile(filePath),
  }), []);

  const handleViewFullHistory = useCallback(() => {
    if (!selectedSession) return;
    window.open(
      workspaceApi(`/api/sessions/${encodeURIComponent(selectedSession.id)}/export?inline=1`),
      "_blank",
      "noopener,noreferrer",
    );
  }, [selectedSession, workspaceApi]);

  // Show chat area if a session is selected, or if we have a cwd to start a new session in
  const effectiveNewSessionCwd = newSessionCwd ?? (selectedSession === null && activeCwd ? activeCwd : null);
  const showChat = selectedSession !== null || effectiveNewSessionCwd !== null;
  // While restoring initial session from URL, don't show the placeholder
  const showPlaceholder = initialSessionRestored && !showChat;

  const activeFileTab = fileTabs.find((t) => t.id === activeFileTabId) ?? null;
  // Counts across every workspace, like the activity center it opens.
  const { active: activityCount, approval: approvalCount } = activityTotals(workspaceActivity.activityById, workspaceActivity.closedProjects);
  const ports = chatPorts(scope);
  const chatToolsReady = useSyncExternalStore(ports.subscribe, () => !!ports.get(activeWorkspaceTabId), () => false);
  const [sources, setSources] = useState<Record<string, Pick<Handoff, "from" | "draft" | "entry">>>({});
  const handoff = useCallback(({ target, cwd, text, from, draft, entry }: Handoff) => {
    const origin = ports.get(from);
    if (!chatStorage.ready || origin?.draft !== draft || origin.cwd !== cwd || activeWorkspaceTabId !== from)
      return "The source chat changed. Reopen the handoff.";
    let id: string;
    if (target.startsWith("bot:")) {
      const bot = bots.find((item) => item.workspace === target.slice(4));
      if (!bot) return "This Bot no longer exists.";
      openInBotRef.current(bot, null, text);
      return null;
    }
    if (target === "pi") {
      const pi = ports.get("pi");
      if (!pi || pi.cwd !== cwd) return "Open a Pi chat in this directory first.";
      pi.insert(text);
      id = "pi";
      activateWorkspaceTab(id);
    } else {
      const key = "new-" + randomId();
      id = target === "codex" ? codexChatTabId(key) : claudeChatTabId(key);
      setDraft(target + ":" + id, { value: text, images: [] });
      dispatchCenter({ type: "open", tab: target === "codex"
        ? { id, label: "New Codex chat", kind: "codex-chat", cwd, newChat: true, approvalPolicy: "untrusted" }
        : { id, label: "New Claude chat", kind: "claude-chat", cwd, newChat: true, permissionMode: "default" } });
    }
    const targetKey = target === "pi" ? ports.get("pi")!.draft : id;
    setSources(old => Object.fromEntries([...Object.entries(old).filter(([k]) => k !== targetKey).slice(-49), [targetKey, { from, draft, entry }]]));
    if (isMobile) { setSidebarOpen(false); setRightPanelOpen(false); }
    return null;
  }, [ports, chatStorage.ready, activeWorkspaceTabId, activateWorkspaceTab, setDraft, isMobile, setRightPanelOpen, bots]);
  const source = sources[activeWorkspaceTabId === "pi" ? selectedSession?.id ?? "new:" + activeCwd : activeWorkspaceTabId];
  const [splitChats, setSplitChats] = useState<{ cwd: string | null; pair: ChatPair } | null>(null);
  const chats = workspaceTabs.filter(tab => tab.kind === "pi" ? showChat : tab.kind !== "terminal");
  const canSplit = !isMobile && chats.length > 1 && chats.some(tab => tab.id === activeWorkspaceTabId);
  const pair = canSplit && splitChats && splitChats.cwd === activeCwd && splitChats.pair.includes(activeWorkspaceTabId)
    && splitChats.pair.every(id => chats.some(tab => tab.id === id)) ? splitChats.pair : null;
  const splitKey = "pi-web:split-chats:" + activeCwd;
  useEffect(() => {
    if (!activeCwd || centerHydratedCwd !== activeCwd || isMobile) return;
    try {
      const saved = JSON.parse(workspaceStorage.getItem(splitKey) || "null");
      setSplitChats(Array.isArray(saved) && saved.length === 2 && saved[0] !== saved[1] &&
        saved.every(id => typeof id === "string") ? { cwd:activeCwd, pair:[saved[0],saved[1]] } : null);
    } catch { setSplitChats(null); }
  }, [activeCwd,centerHydratedCwd,isMobile,splitKey,workspaceStorage]);
  // A Bot on Claude or Codex has no use for an empty Pi tab.
  const shownWorkspaceTabs = botHere && botHere.agent.engine !== "pi" && !selectedSession && activeWorkspaceTabId !== "pi" ? workspaceTabs.filter((tab) => tab.kind !== "pi") : workspaceTabs;
  // Above Pi there is a bar of its own with the buttons of this one.
  const showWorkspaceTabBar = shownWorkspaceTabs.length > 1 || activeWorkspaceTabId !== "pi";
  const activityControl = <button type="button" aria-label="Workspace activity" title="Workspace activity" aria-haspopup="dialog" aria-expanded={activityCenterOpen} onClick={openActivityCenter} style={{ display: "flex", alignItems: "center", gap: 5, alignSelf: "stretch", flexShrink: 0, padding: "0 10px", border: 0, borderLeft: "1px solid var(--border)", background: activityCenterOpen ? "var(--bg-selected)" : "transparent", color: approvalCount > 0 ? getProductStatus("approval").color : activityCount > 0 ? "var(--accent)" : "var(--text-dim)", cursor: "pointer", font: "10.5px/1 inherit" }}>
    <Activity size={15} /><span>{activityCount}</span>{approvalCount > 0 && <ProductStatusDot status="approval" size={6} title={`${approvalCount} waiting for your input`} />}<UnreadNotificationBadge />
  </button>;
  // Scope the left drawer like the existing project-specific right panel.
  const layoutKey = activeProjectId && "pi-web:layout:left:" + activeProjectId;
  const [loadedLayout, setLoadedLayout] = useState<string | null>(null);
  useEffect(() => {
    if (!layoutKey || isMobile) { setLoadedLayout(null); return; }
    try { setSidebarOpen(workspaceStorage.getItem(layoutKey) !== "hidden"); } catch { /* private browsing */ }
    setLoadedLayout(layoutKey);
  }, [layoutKey, isMobile, workspaceStorage]);
  useEffect(() => {
    if (!layoutKey || loadedLayout !== layoutKey || isMobile) return;
    try { workspaceStorage.setItem(layoutKey, sidebarOpen ? "shown" : "hidden"); } catch { /* private browsing */ }
  }, [loadedLayout, layoutKey, isMobile, sidebarOpen, workspaceStorage]);
  const topRightControls = <div style={{ display: "flex", alignSelf: "stretch", flexShrink: 0, marginLeft: "auto", marginRight: isMobile || rightPanelOpen ? 0 : 36 }}>
    {!isMobile && <label style={{position:"relative",display:"grid",placeItems:"center",width:32,color:"var(--text-muted)"}} title="Workspace layout">
      <Columns2 size={15} />
      <select aria-label="Workspace layout" value="" style={{position:"absolute",inset:0,width:"100%",opacity:0,cursor:"pointer"}}
        onChange={e=>{
          const preset=e.currentTarget.value;
          setRightPanelFullscreen(false);
          if(preset==="review"){ void openGitReview("changes"); return; }
          setSidebarOpen(preset==="browse" || preset==="both");
          setRightPanelOpen(preset==="both");
        }}>
        <option value="" disabled>Workspace layout</option>
        <option value="focus">Focus chat</option>
        <option value="browse">Chat and sidebar</option>
        <option value="both">Show both panels</option>
        <option value="review">Review changes</option>
      </select>
    </label>}
    {activityControl}
  </div>;
  const activeCwdName = bots.find((bot) => bot.workspace === activeCwd)?.name ?? (activeCwd ? getFileName(activeCwd) || activeCwd : null);
  const unreadNotifications = useWorkspaceStatusSelector((snapshot) => snapshot.unreadNotifications);
  const documentTitle = windowTitle({ cwdName: activeCwdName, approvals: approvalCount, unread: unreadNotifications });

  useEffect(() => {
    if (workspaceMachine()) return;
    const syncWindowTitle = () => {
      if (document.title !== documentTitle) document.title = documentTitle;
    };

    syncWindowTitle();
    const observer = new MutationObserver(syncWindowTitle);
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [documentTitle, workspaceMachine]);

  const sidebarContent = (
    <>
      <SessionSidebar
        selectedSessionId={activeWorkspaceTabId === "pi" ? selectedSession?.id ?? null : null}
        onSelectSession={handleSelectSession}
        onNewSession={handleNewSession}
        hydratedCwd={centerHydratedCwd}
        initialSessionId={initialSessionId}
        skipInitialProjectSelection={!projectWorkspacesHydrated || projectSelectionDismissed || isOpeningForHub || initialNavigation.requestedCwd !== null || (!initialSessionId && activeProjectId !== null)}
        onInitialRestoreDone={handleInitialRestoreDone}
        onSessionsLoaded={handleSessionsLoaded}
        refreshKey={refreshKey}
        onSessionDeleted={handleSessionDeleted}
        selectedCwd={selectedSession?.cwd ?? newSessionCwd ?? null}
        onCwdChange={handleCwdChange}
        onExplorerPathRenamed={handleExplorerPathRenamed}
        onExplorerPathDeleted={handleExplorerPathDeleted}
        explorerRefreshKey={explorerRefreshKey}
        onExplorerRefresh={handleExplorerRefresh}
        onAtMention={handleAtMention}
        onAtMentions={handleAtMentions}
        gitReviewOpen={rightPanelOpen && activeFileTabId === GIT_REVIEW_TAB_ID}
        onNewAgent={setNewTerminalProvider}
        onAgentTerminalRemoved={handleAgentTerminalRemoved}
        onCodexSessionChanged={handleCodexSessionChanged}
        activeAgent={activeAgent}
        piRevealRequest={piRevealRequest}
        onPiRevealHandled={clearPiRevealRequest}
        agentRevealRequest={agentRevealRequest}
        onAgentRevealHandled={clearAgentRevealRequest}
        requestedModule={isMobile ? mobileSidebarModule : undefined}
        onMobileModule={isMobile ? setMobileSidebarModule : undefined}
        explorerRevealKey={isMobile ? mobileExplorerRevealKey : undefined}
        activeChatId={activeWorkspaceTabId === "pi" ? selectedSession?.id ?? null : activeCenterTab && "sourceSessionId" in activeCenterTab ? activeCenterTab.sourceSessionId ?? null : null}
        worktreeRequest={worktreeRequest}
        explorerRevealRequest={explorerRevealRequest}
        cwdResetKey={sidebarCwdResetKey}
        onOpenSettings={() => setSettingsOpen(true)}
      />
    </>
  );

  if (!chatStorage.ready) return <div role="status">Loading saved messages…</div>;

  return (
    <WorkspaceActionsProvider value={workspaceActions}><Transfer.Provider value={handoff}>
    <style>{`
      @keyframes session-info-pop {
        0% {
          opacity: 0;
          transform: translateY(-24px);
          filter: blur(6px);
          box-shadow: 0 2px 8px rgba(0,0,0,0);
        }
        55% {
          opacity: 1;
          transform: translateY(0);
          filter: blur(0);
          background: color-mix(in srgb, var(--accent) 8%, var(--bg-panel));
          box-shadow: 0 18px 44px rgba(37,99,235,0.16);
        }
        100% {
          opacity: 1;
          transform: translateY(0);
          filter: blur(0);
          background: var(--bg-panel);
          box-shadow: 0 10px 28px rgba(0,0,0,0.10);
        }
      }
      @keyframes session-info-light-wash {
        0% {
          opacity: 0;
          transform: translateX(-110%) skewX(-16deg);
        }
        24% {
          opacity: 0.42;
        }
        100% {
          opacity: 0;
          transform: translateX(115%) skewX(-16deg);
        }
      }
      .session-info-popover {
        position: relative;
        overflow: hidden;
        transform-origin: top right;
        animation: session-info-pop 360ms ease-out both;
        will-change: transform, opacity, filter, background, box-shadow;
      }
      .session-info-popover::after {
        content: "";
        position: absolute;
        top: 0;
        bottom: 0;
        left: 0;
        width: 44%;
        pointer-events: none;
        background: linear-gradient(90deg, transparent, color-mix(in srgb, var(--accent) 24%, transparent), transparent);
        animation: session-info-light-wash 620ms ease-out both;
      }
      @media (prefers-reduced-motion: reduce) {
        .session-info-popover,
        .session-info-popover::after {
          animation: none;
        }
        .session-info-popover::after {
          display: none;
        }
      }
      @media (max-width: 640px) {
        .sidebar-overlay-backdrop.sidebar-mobile-pending {
          opacity: 0 !important;
          pointer-events: none !important;
        }
        .sidebar-container.sidebar-mobile-pending.sidebar-open {
          transform: translateX(-100%);
          box-shadow: none;
        }
      }
    `}</style>
    <div style={{ height: inHub ? "100%" : "100dvh", display: "flex", flexDirection: "column", overflow: "hidden" }}>
    <ServerRestartNotice />
    <ServerMemoryNotice />
    <PendingRepliesNotice currentSessionId={viewedTab?.kind === "pi" ? viewedPiSessionId : null} workspaces={places} onOpen={handleOpenActivityItem} onViewAll={openActivityCenter} />
    {chatStorage.error && <div role="alert" style={{ flexShrink: 0, padding: "8px 16px", background: "var(--bg-panel)", color: "var(--text)" }}>{chatStorage.error}</div>}
    {projectSyncError && <div role="alert" style={{ flexShrink: 0, display: "flex", alignItems: "center", gap: 12, padding: "8px 16px", background: "var(--bg-panel)", color: "var(--text-muted)", fontSize: 12 }}><span style={{ flex: 1 }}>{projectSyncError}</span><button type="button" onClick={() => void refreshProjects()} style={{ flexShrink: 0, padding: "4px 8px", border: "1px solid var(--border)", borderRadius: 5, background: "transparent", color: "var(--text)", cursor: "pointer" }}>Retry project sync</button></div>}
    <div
      ref={layoutRootRef}
      className={`workspace-layout${isResizing ? " layout-resizing" : ""}${botPage ? " bot-page-open" : ""}`}
      style={{
        display: "flex",
        flex: 1,
        minHeight: 0,
        overflow: "hidden",
        background: "var(--bg)",
        ...layoutStyle,
      } as React.CSSProperties}
    >
      {/* Mobile overlay backdrop */}
      <div
        className={`sidebar-overlay-backdrop${mobileSidebarReady ? "" : " sidebar-mobile-pending"}`}
        onClick={() => setSidebarOpen(false)}
        style={{
          position: "fixed",
          inset: 0,
          zIndex: 199,
          background: "rgba(0,0,0,0.4)",
          opacity: sidebarOpen ? 1 : 0,
          pointerEvents: sidebarOpen ? "auto" : "none",
          transition: "opacity 0.25s ease",
        }}
      />

      <ProjectRail
        workspaces={projects}
        bots={bots}
        gitRefreshKey={explorerRefreshKey}
        statusById={projectGitStatus}
        bottomBarIds={bottomBarIds}
        bottomBarFull={inHub ? hubBarFull : bottomBarIds.size >= BOTTOM_BAR_MAX}
        onToggleBottomBar={handleToggleBottomBar}
        activeId={botPage ? bots.find((bot) => bot.id === botPage.id)?.workspace ?? null : activeProjectId}
        onSelect={openWorkspace}
        onAdd={handleAddProjectWorkspace}
        onClose={handleCloseProjectWorkspace}
        onArchive={handleArchiveProjectWorkspace}
        onRestore={(workspace) => void activateProjectWorkspace(workspace)}
        onReorder={handleReorderProjectWorkspaces}
        onRename={handleRenameProjectWorkspace}
        onTogglePinned={handleTogglePinnedProjectWorkspace}
        onOpenSettings={() => setSettingsOpen(true)}
        activityById={workspaceActivity.activityById}
        closedProjects={workspaceActivity.closedProjects}
        runningByCwd={workspaceActivity.runningByCwd}
        onActivityListOpen={refreshSessionLabels}
        onOpenActivityCenter={openActivityCenter}
        onOpenActivityItem={handleOpenActivityItem}
        onOpenTerminal={(workspace) => {
          void activateProjectWorkspace(workspace);
          setNewTerminalProvider("shell");
        }}
        hideMobileSwitcher={isMobile && sidebarOpen}
        mobileStartControl={<button type="button" className="project-mobile-control" aria-label={sidebarOpen ? "Hide sidebar" : "Show sidebar"} onClick={handleSidebarToggle}><PanelLeftOpen size={18} /></button>}
        mobileEndControls={<>{topRightControls}{!rightPanelOpen && <button type="button" className="project-mobile-control" aria-label="Show file panel" onClick={() => setRightPanelOpen(true)}><PanelRightOpen size={18} /></button>}</>}
      />
      {activityCenterOpen && <ActivityCenter
        workspaces={places}
        activeId={activeProjectId}
        activityById={workspaceActivity.activityById}
        closedProjects={workspaceActivity.closedProjects}
        onClose={closeActivityCenter}
        onSelectWorkspace={openWorkspace}
        onOpen={handleOpenActivityItem}
        onOpenGit={handleOpenProjectGit}
      />}
      <QuickSwitcher
        open={quickSwitcherOpen}
        onRunAction={(id) => {
          if (id.startsWith("settings:")) {
            setSettingsSection(id.slice("settings:".length) as SettingsSection);
            setSettingsOpen(true);
          } else if (id === "activity") openActivityCenter();
          else if (id === "toggle-theme") toggleTheme();
          else if (activeCwd) {
            if (id === "new-pi") handleNewSession("", activeCwd);
            else if (id === "new-codex") workspaceActions.newCodexChat(activeCwd);
            else if (id === "new-claude") workspaceActions.newClaudeChat(activeCwd);
            else if (id === "new-terminal") setNewTerminalProvider("shell");
            else if (id === "git-review") openGitReview();
          }
        }}
        onClose={() => setQuickSwitcherOpen(false)}
        projects={places}
        activeProjectId={activeProjectId}
        onSelectProject={openWorkspace}
        tabs={workspaceTabs.map((tab) => ({ id: tab.id, label: tab.label }))}
        onSelectTab={handleSelectWorkspaceTab}
        activeCwd={activeCwd}
        onSelectSession={handleSelectSession}
        onOpenConversation={handleOpenActivityItem}
        onOpenFile={handleOpenProjectFile}
      />

      {botPage && (botPage.id === "new"
        ? <NewBotPage onClose={() => setBotPage(null)} onDirtyChange={noteBotPageDirty} onCreated={(bot) => { botPageDirty.current = false; setBotPage(null); workspaceActions.newBotChat(bot); }} />
        : <BotPage key={botPage.id} botId={botPage.id} page={botPage.page} onPage={(page) => setBotPage({ id: botPage.id, page })} onClose={() => setBotPage(null)} onDirtyChange={noteBotPageDirty} onDeleted={() => { botPageDirty.current = false; setBotPage(null); }} />)}
      {/* Left sidebar */}
      <div
        className={`sidebar-container${sidebarOpen ? " sidebar-open" : " sidebar-closed"}${mobileSidebarReady ? "" : " sidebar-mobile-pending"}`}
        style={{
          background: "var(--bg-panel)",
          borderRight: "1px solid var(--border)",
          display: "flex",
          flexDirection: "column",
          flexShrink: 0,
          zIndex: 200,
        }}
      >
        {isMobile && sidebarOpen && machineName && <button type="button" className="sidebar-machine-name"
          aria-label="Switch project or machine" onClick={() => { setSidebarOpen(false); sendToHub({ type: "open-switcher" }); }}>
          <span>{machineName}</span><ChevronDown size={15} />
        </button>}
        {sidebarContent}
      </div>

      {/* Sidebar resize handle */}
      {!isMobile && sidebarOpen && (
        <div
          className="resize-handle resize-handle--panel"
          onMouseDown={beginSidebarResize}
          role="separator"
          aria-orientation="vertical"
          title="Drag to resize"
        />
      )}

      {/* Center workspace: Pi plus external-agent tabs. */}
      <div className="center-workspace" style={{ flex: chatHidden ? "0 0 0" : 1, display: chatHidden ? "none" : "flex", flexDirection: "column", overflow: "hidden", minWidth: 0 }}>
        <div style={{ position: "relative", display: showWorkspaceTabBar ? "flex" : "none", alignItems: "center", height: 36, flexShrink: 0, borderBottom: "1px solid var(--border)", background: "var(--bg-panel)" }}>
          {!isMobile && <button
            onClick={handleSidebarToggle}
            title={sidebarOpen ? "Hide sidebar" : "Show sidebar"}
            aria-label={sidebarOpen ? "Hide sidebar" : "Show sidebar"}
            style={{
              display: "flex", alignItems: "center", justifyContent: "center",
              width: 36, height: 36, padding: 0,
              background: "none", border: "none", borderRight: "1px solid var(--border)",
              color: "var(--text-muted)", cursor: "pointer", flexShrink: 0, transition: "color 0.12s",
            }}
            onMouseEnter={(e) => { e.currentTarget.style.color = "var(--text)"; }}
            onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-muted)"; }}
          >
            {sidebarOpen ? (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="3" width="18" height="18" rx="2" /><line x1="9" y1="3" x2="9" y2="21" />
              </svg>
            ) : (
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <line x1="3" y1="6" x2="21" y2="6" /><line x1="3" y1="12" x2="21" y2="12" /><line x1="3" y1="18" x2="21" y2="18" />
              </svg>
            )}
          </button>}
          <div style={{ flex: 1, minWidth: 0, overflow: "hidden" }}>
            <TabBar
              ariaLabel="Workspace tabs"
              tabs={shownWorkspaceTabs}
              activeTabId={activeWorkspaceTabId}
              onSelectTab={handleSelectWorkspaceTab}
              onCloseTab={handleCloseWorkspaceTab}
              onCloseTabs={closeWorkspaceTabsSequentially}
              onReorderTabs={(id, beforeId) => dispatchCenter({ type: "reorder", id, beforeId })}
              onToggleTabLocked={(id) => dispatchCenter({ type: "toggleLock", id })}
              onRevealAgent={handleRevealAgent}
            />
          </div>
          {canSplit && <label className="chat-split-picker" data-enabled={!!pair} title="Split chats">
            <Columns2 size={16} />
            <select aria-label="Split chats" value={pair?.find(id => id !== activeWorkspaceTabId) ?? ""}
              onChange={event => {
                const other = event.target.value;
                try {
                  if (other) workspaceStorage.setItem(splitKey, JSON.stringify([activeWorkspaceTabId, other]));
                  else workspaceStorage.removeItem(splitKey);
                } catch { /* Split remains usable in private mode. */ }
                if (!other) return setSplitChats(null);
                if (!center.mountedIds.includes(other)) {
                  activateWorkspaceTab(other);
                  activateWorkspaceTab(activeWorkspaceTabId);
                }
                setSplitChats({ cwd: activeCwd, pair: [activeWorkspaceTabId, other] });
              }}>
              <option value="">{pair ? "Close split" : "Split with…"}</option>
              {chats.filter(tab => tab.id !== activeWorkspaceTabId).map(tab => <option key={tab.id} value={tab.id}>{tab.label}</option>)}
            </select>
          </label>}
          {source && (source.from !== "pi" || source.draft === (selectedSession?.id ?? "new:" + activeCwd)) && workspaceTabs.some(tab => tab.id === source.from) && <button type="button" className="chat-source-link"
            title="Return to handoff source" aria-label="Return to handoff source" onClick={() => {
              const origin = ports.get(source.from);
              if (!origin || origin.draft !== source.draft) return;
              activateWorkspaceTab(source.from);
              if (source.entry) requestAnimationFrame(() => origin.locate(source.entry!));
            }}>↩ Source</button>}
          {showWorkspaceTabBar && !isMobile && topRightControls}
        </div>
        {/* Pi-specific controls are only relevant while the Pi workspace is active. */}
        <TopBar
          syncRef={setSyncHost}
          activeWorkspaceTabId={activeWorkspaceTabId}
          piInSplit={pair?.includes("pi")}
          showWorkspaceTabBar={showWorkspaceTabBar}
          handleSidebarToggle={handleSidebarToggle}
          sidebarOpen={sidebarOpen}
          showChat={showChat}
          onRevealSession={handleRevealPiSession}
          handleViewFullHistory={handleViewFullHistory}
          selectedSession={selectedSession}
          isMobile={isMobile}
          sessionStats={sessionStats}
          autoNameStatus={autoNameStatus}
          handleAutoName={handleAutoName}
          branchTree={branchTree}
          branchActiveLeafId={branchActiveLeafId}
          handleBranchLeafChange={handleBranchLeafChange}
          activeTopPanel={activeTopPanel}
          toggleTopPanel={toggleTopPanel}
          systemPrompt={systemPrompt}
          systemPromptLoading={systemPromptLoading}
          contextUsage={contextUsage}
          rightPanelOpen={rightPanelOpen}
          copiedSessionField={copiedSessionField}
          handleCopySessionField={handleCopySessionField}
          topRightControls={topRightControls}
        />

        {/* Chat content */}
        <div style={{ flex: 1, overflow: "hidden", position: "relative" }}>
          <div {...paneProps("pi", activeWorkspaceTabId, pair, handleSelectWorkspaceTab)}>
          {showChat ? (
            <ProjectChats
              syncHost={syncHost}
              revision={sessionKey}
              mobile={isMobile}
              workspaces={projectWorkspaces}
              active={activeWorkspaceTabId === "pi"}
              session={selectedSession}
              newSessionCwd={effectiveNewSessionCwd}
              onAgentEnd={handleAgentEnd}
              onSessionCreated={handleSessionCreated}
              onSessionForked={handleSessionForked}
              modelsRefreshKey={modelsRefreshKey}
              chatInputRef={chatInputRef}
              onBranchDataChange={handleBranchDataChange}
              onSystemPromptChange={handleSystemPromptChange}
              onSessionStatsChange={handleSessionStatsChange}
              onSessionStatsPanelOpen={openSessionStatsPanel}
              onContextUsageChange={handleContextUsageChange}
            />
          ) : initialCwdStatus === "validating" ? (
            <div
              role="status"
              style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 8, padding: 24, color: "var(--text-muted)", textAlign: "center" }}
            >
              <div style={{ fontSize: 14, color: "var(--text)" }}>Opening workspace...</div>
              <div style={{ maxWidth: "min(720px, 100%)", overflowWrap: "anywhere", fontFamily: "var(--font-mono)", fontSize: 12 }}>
                {initialNavigation.requestedCwd}
              </div>
            </div>
          ) : initialCwdStatus === "error" ? (
            <div
              role="alert"
              style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 8, padding: 24, color: "var(--text-muted)", textAlign: "center" }}
            >
              <div style={{ fontSize: 14, color: "#dc2626" }}>Unable to open workspace</div>
              <div style={{ maxWidth: "min(720px, 100%)", overflowWrap: "anywhere", fontFamily: "var(--font-mono)", fontSize: 12 }}>
                {initialNavigation.requestedCwd}
              </div>
              <div style={{ maxWidth: 720, fontSize: 12 }}>{initialCwdError}</div>
            </div>
          ) : showPlaceholder ? (
            activeCwd ? (
              <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-muted)", fontSize: 15 }}>
                Select a session from the sidebar
              </div>
            ) : (
              <div style={{ position: "absolute", top: 12, left: 12, display: "flex", alignItems: "flex-start", gap: 8, userSelect: "none", pointerEvents: "none" }}>
                <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.7, flexShrink: 0 }}>
                  <line x1="20" y1="12" x2="4" y2="12" /><polyline points="10 6 4 12 10 18" />
                </svg>
                <div>
                  <div style={{ fontSize: 18, fontWeight: 600, color: "var(--text)", marginBottom: 8 }}>Get Started</div>
                  <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.8 }}>
                    <span style={{ color: "var(--text-dim)", marginRight: 6 }}>1.</span>Select a project directory from the sidebar<br />
                    <span style={{ color: "var(--text-dim)", marginRight: 6 }}>2.</span>Add models via <strong style={{ color: "var(--text)" }}>Settings → Models</strong>
                  </div>
                </div>
              </div>
            )
          ) : null}
          </div>
          <CenterWorkspace pair={pair} activate={handleSelectWorkspaceTab} state={center} renderTab={(tab) => {
            if (tab.kind === "claude-chat") return <ClaudeChatTabView tab={tab} active={activeWorkspaceTabId === tab.id} activeCwd={activeCwd} onStatusChange={handleCodexTabStatus} onConfigurationChange={handleClaudeTabConfiguration} onCreated={handleClaudeChatCreated} />;
            const terminal = tab.terminalId ? terminals[tab.terminalId] ?? null : null;
            return tab.kind === "codex-chat" && (terminal || tab.sourceSessionId || tab.newChat)
              ? <CodexChatTabView tab={tab} active={activeWorkspaceTabId === tab.id} terminal={terminal} activeCwd={activeCwd} onStatusChange={handleCodexTabStatus} onConfigurationChange={handleCodexTabConfiguration} onCreated={handleCodexChatCreated} />
              : <TerminalTabView tab={tab} terminals={terminals} split={terminalSplit} workspaceTabs={workspaceTabs} isMobile={isMobile} activeTerminalPaneId={activeTerminalPaneId} onActivatePane={setActiveTerminalPaneId} terminalRestartingId={terminalRestartingId} terminalRestartError={terminalRestartError} terminalRestoreErrors={terminalRestoreErrors} isActive={activeWorkspaceTabId === tab.id} onConnectionChange={handleTerminalConnection} onSetSplit={setTerminalSplit} onActivateTab={activateWorkspaceTab} onRestart={(target) => void restartUnavailableTerminal(target)} onTerminalChange={handleTerminalChanged} onTerminalStarted={handleTerminalCreated} onOpenCodexChat={handleOpenCodexChat} onBeginSplitResize={beginTerminalSplitResize} />;
          }} />
        </div>
      </div>

      {/* Right panel resize handle */}
      {!isMobile && rightPanelOpen && !rightPanelFullscreen && !botPanelTab && (
        <div
          className="resize-handle resize-handle--panel"
          onMouseDown={chatHidden ? restoreChatFromResize : beginRightPanelResize}
          role="separator"
          aria-orientation="vertical"
          title={chatHidden ? "Drag to restore workspace and resize the right panel" : "Drag to resize the right panel"}
        />
      )}

      {/* Right panel: file viewer — always mounted, width animated via CSS */}
      <div
        className={`right-panel-container${rightPanelOpen ? " right-panel-open" : " right-panel-closed"}${chatHidden ? " right-panel-full" : ""}${rightPanelFullscreen ? " right-panel-fullscreen" : ""}${botPanelTab ? " is-bot" : ""}`}
        style={{
          display: "flex",
          flexDirection: "column",
          borderLeft: "1px solid var(--border)",
          background: "var(--bg)",
          // The chat's former flex slot becomes the right panel, including its
          // header, so there is no blank area between this panel and the fixed
          // right-edge toggle.
          ...(chatHidden ? { flex: "1 1 0%", width: "auto", minWidth: 0, alignSelf: "stretch", height: "100%" } : {}),
        }}
      >
        {botPanelTab && botHere && rightPanelOpen && <>
          <BotPanel workspace={botHere.workspace} tab={botPanelTab} onTab={setBotPanel} />
          <div className="bot-side-close">
            {fileTabs.length > 0 && <button type="button" className="bot-more" onClick={() => setBotPanel(null)}>{fileTabs.length} open file{fileTabs.length === 1 ? "" : "s"}</button>}
            <button type="button" className="bot-icon-button" aria-label="Hide Bot panel" title="Hide panel" onClick={closeBotPanel}><PanelRightClose size={15} /></button>
          </div>
        </>}
        {/* Right panel tab bar */}
        <div style={{ display: botPanelTab ? "none" : "flex", alignItems: "center", flexShrink: 0, background: "var(--bg-panel)", borderBottom: "1px solid var(--border)", height: 36, ...(chatHidden ? { width: "auto", minWidth: 0 } : {}) }}>
          {isMobile && (
            <button
              type="button"
              onClick={() => setRightPanelOpen(false)}
              title="Back to workspace"
              aria-label="Back to workspace"
              style={{ width: 40, height: 36, padding: 0, border: "none", borderRight: "1px solid var(--border)", background: "transparent", color: "var(--text-muted)", cursor: "pointer", display: "grid", placeItems: "center", flexShrink: 0 }}
            >
              <ArrowLeft size={17} />
            </button>
          )}
          {chatHidden && (
            <button
              type="button"
              onClick={handleSidebarToggle}
              title={sidebarOpen ? "Hide sidebar" : "Show sidebar"}
              aria-label={sidebarOpen ? "Hide sidebar" : "Show sidebar"}
              style={{ width: 36, height: 36, padding: 0, border: "none", borderRight: "1px solid var(--border)", background: "transparent", color: "var(--text-muted)", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="3" y="3" width="18" height="18" rx="2" /><line x1="9" y1="3" x2="9" y2="21" />
              </svg>
            </button>
          )}
          {botHere && <button type="button" className="bot-side-back" onClick={() => setBotPanel("tasks")}><ArrowLeft size={14} />{botHere.name}</button>}
          <div style={{ flex: 1, overflow: "hidden" }}>
            <TabBar
              ariaLabel="File and tool tabs"
              tabs={fileTabs}
              dirtyTabId={dirtyTabId}
              activeTabId={activeFileTabId ?? ""}
              onSelectTab={async (id) => {
                if (activeFileTabId && id !== activeFileTabId && dirtyFileTabsRef.current.has(activeFileTabId) && !await confirmDiscardFileTab(activeFileTabId)) return;
                dispatchSide({ type: "activate", id });
              }}
              onCloseTab={handleCloseFileTab}
              onCloseTabs={handleCloseFileTabs}
              onReorderTabs={(id, beforeId) => dispatchSide({ type: "reorder", id, beforeId })}
              onToggleTabLocked={handleToggleFileTabLocked}
              onRevealFile={handleRevealFileInExplorer}
            />
          </div>
          <div ref={rightPanelMenuRef} style={{ position: "relative", display: "flex", flexShrink: 0 }}>
            <button type="button" onClick={() => setRightPanelFullscreen((value) => !value)} title={rightPanelFullscreen ? "Exit fullscreen" : "Fullscreen"} aria-label={rightPanelFullscreen ? "Exit fullscreen" : "Fullscreen"} aria-pressed={rightPanelFullscreen} style={rightPanelHeaderButtonStyle}>{rightPanelFullscreen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}</button>
            <button type="button" onClick={() => setRightPanelMenuOpen((value) => !value)} title="Open workspace tool" aria-label="Open workspace tool" aria-expanded={rightPanelMenuOpen} style={rightPanelHeaderButtonStyle}><Plus size={17} /></button>
            {rightPanelMenuOpen && <div role="menu" aria-label="Workspace tools" style={rightPanelToolMenuStyle}>
              <button type="button" role="menuitem" disabled={!activeCwd} onClick={() => { setRightPanelMenuOpen(false); openGitReview(); }} style={rightPanelToolItemStyle}><GitBranch size={15} />Git Review</button>
              <button type="button" role="menuitem" disabled={!activeCwd} onClick={() => { setRightPanelMenuOpen(false); openDevTasks({}); }} style={rightPanelToolItemStyle}><CheckSquare size={15} />Tasks</button>
              <button type="button" role="menuitem" disabled={!activeCwd} onClick={() => { setRightPanelMenuOpen(false); setRightPanelOpen(false); setSidebarOpen(true); if (isMobile) setMobileSidebarModule("explorer"); }} style={rightPanelToolItemStyle}><Files size={15} />Workspace Files</button>
              {!chatToolsReady && <small role="status" style={{padding:"6px 10px",color:"var(--text-muted)"}}>Open a chat to use conversation tools</small>}
              {(["side", "files", "review"] as const).map(view => <button key={view} type="button" role="menuitem"
                disabled={!chatToolsReady} title={chatToolsReady ? undefined : "Open a conversation to use this tool"}
                onClick={() => {
                  setRightPanelMenuOpen(false);
                  ports.get(activeWorkspaceTabId)?.show(view);
                }} style={rightPanelToolItemStyle}>
                {view==="side"?<Bot size={15}/>:view==="files"?<Files size={15}/>:<CheckSquare size={15}/>}
                {view==="side"?"Side chat":view==="files"?"Conversation outputs":"Review comments"}
              </button>)}
              {(["shell", "codex", "claude"] as TerminalProvider[]).map((provider) => <button key={provider} type="button" role="menuitem" disabled={!activeCwd} onClick={() => { setRightPanelMenuOpen(false); setNewTerminalProvider(provider); }} style={rightPanelToolItemStyle}><TerminalSquare size={15} />{provider === "shell" ? "Terminal" : provider === "codex" ? "Codex" : "Claude"}</button>)}
            </div>}
          </div>
          {!isMobile && rightPanelOpen && (
            <button
              type="button"
              onClick={() => setChatCollapsed((v) => !v)}
              title={chatHidden ? "Show workspace" : "Hide workspace (expand panel)"}
              aria-label={chatHidden ? "Show workspace" : "Hide workspace"}
              aria-pressed={chatHidden}
              style={{ width: 36, height: 36, padding: 0, border: "none", borderLeft: "1px solid var(--border)", background: "transparent", color: "var(--text-muted)", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}
            >
              {chatHidden ? (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polyline points="13 17 18 12 13 7" /><polyline points="6 17 11 12 6 7" />
                </svg>
              ) : (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polyline points="11 17 6 12 11 7" /><polyline points="18 17 13 12 18 7" />
                </svg>
              )}
            </button>
          )}
          <button
            type="button"
            onClick={handleOpenGitReview}
            disabled={!activeCwd}
            title={!activeCwd ? "Select a workspace to review Git changes" : (rightPanelOpen && activeFileTabId === GIT_REVIEW_TAB_ID ? "Close Git Review" : "Open Git Review")}
            aria-label={rightPanelOpen && activeFileTabId === GIT_REVIEW_TAB_ID ? "Close Git Review" : "Open Git Review"}
            aria-pressed={rightPanelOpen && activeFileTabId === GIT_REVIEW_TAB_ID}
            style={{ width: 36, height: 36, padding: 0, border: "none", borderLeft: "1px solid var(--border)", background: "transparent", color: activeCwd ? "var(--text-muted)" : "var(--text-dim)", cursor: activeCwd ? "pointer" : "not-allowed", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="6" cy="6" r="2" /><circle cx="18" cy="6" r="2" /><circle cx="12" cy="18" r="2" />
              <path d="M8 6h8M6 8v4a6 6 0 0 0 6 6M18 8v4a6 6 0 0 1-6 6" />
            </svg>
          </button>
          {!isMobile && (
            <button
              type="button"
              onClick={() => setRightPanelOpen(false)}
              title="Hide file panel"
              aria-label="Hide file panel"
              style={rightPanelHeaderButtonStyle}
            >
              <PanelRightClose size={16} />
            </button>
          )}
        </div>

        {/* File content */}
        <div style={{ flex: 1, overflow: "hidden", ...(botPanelTab ? { display: "none" } : {}), ...(chatHidden ? { width: "auto", minWidth: 0 } : {}) }}>
          <SidePanel tab={activeFileTab} renderTab={(tab) => tab.kind === "file"
            ? <FileTabView tab={tab} activeCwd={activeCwd} gitRefreshKey={explorerRefreshKey} onMentionLines={rightPanelOpen ? handleFileLineMention : undefined} onDirtyChange={handleFileTabDirtyChange} />
            : tab.kind === "turn-changes" ? <TurnChangesTabView tab={tab} />
            : tab.kind === "dev-tasks" ? <DevTasksTabView tab={tab} cwd={activeCwd} visible={rightPanelOpen} onNavigate={navigateDevTasks} onInsertPiDraft={insertPiDraft} onDirtyChange={handleDevTasksDirtyChange} />
            : <GitTabView target={gitTarget} activeCwd={activeCwd} gitRefreshKey={explorerRefreshKey} onRepoChanged={handleExplorerRefresh} />
          } />
        </div>
      </div>
    </div>
    </div>
    {!isMobile && inHub && activeCwd && <WorkspaceGitStatus cwd={activeCwd} refresh={explorerRefreshKey} open={openGitReview} />}
    {!isMobile && !inHub && <ProjectBottomBar entries={bottomBar.entries} workspaces={projects} activeId={activeProjectId} statusById={projectGitStatus} activityById={workspaceActivity.activityById} onSelect={handleSelectBottomBar} onRemove={removeFromBottomBar} onMove={bottomBar.move} />}
    {isMobile && !rightPanelFullscreen && !botPage && !isBotWorkspace(activeCwd ?? "") && <nav className="mobile-main-nav" aria-label="Mobile navigation">
      <button type="button" aria-label="Workspace" title="Workspace" data-hint="Workspace · Return to the current chat" aria-pressed={!sidebarOpen && !rightPanelOpen} onClick={() => { setSidebarOpen(false); setRightPanelOpen(false); }}><PanelsTopLeft size={20} aria-hidden="true" /></button>
      <button type="button" aria-label="Agents" title="Agents" data-hint="Agents · Open the agent list" aria-pressed={sidebarOpen && mobileSidebarModule === "agents"} onClick={() => { prepareMobileOverlayHistory(); setMobileSidebarModule("agents"); setRightPanelOpen(false); setSidebarOpen(true); }}><Bot size={20} aria-hidden="true" /></button>
      <button type="button" aria-label="Files" title="Files" data-hint="Files · Browse project files" aria-pressed={sidebarOpen && mobileSidebarModule === "explorer"} onClick={() => { prepareMobileOverlayHistory(); setMobileSidebarModule("explorer"); setMobileExplorerRevealKey((key) => key + 1); setRightPanelOpen(false); setSidebarOpen(true); }}><Files size={20} aria-hidden="true" /></button>
      <button type="button" aria-label="Git" title="Git" data-hint="Git · Review project changes" disabled={!activeCwd} aria-pressed={rightPanelOpen && activeFileTabId === GIT_REVIEW_TAB_ID} onClick={() => { setSidebarOpen(false); if (!(rightPanelOpen && activeFileTabId === GIT_REVIEW_TAB_ID)) { prepareMobileOverlayHistory(); handleOpenGitReview(); } else setRightPanelOpen(false); }}><GitBranch size={20} aria-hidden="true" /></button>
    </nav>}
    {!isMobile && !rightPanelOpen && !botPage && <button
      onClick={() => setRightPanelOpen(true)}
      title="Show file panel"
      aria-label="Show file panel"
      style={{
        position: "fixed", top: 0, right: 0, zIndex: 300,
        display: "flex", alignItems: "center", justifyContent: "center",
        width: 36, height: 36, padding: 0,
        background: "var(--bg-panel)", border: "none", borderLeft: "1px solid var(--border)", borderBottom: "1px solid var(--border)",
        color: "var(--text-muted)",
        cursor: "pointer", transition: "color 0.12s",
      }}
      onMouseEnter={(e) => { e.currentTarget.style.color = "var(--text)"; }}
      onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-muted)"; }}
    >
      <PanelRightOpen size={16} />
    </button>}
    {newTerminalProvider && activeCwd && (
      <NewAgentDialog
        cwd={activeCwd}
        provider={newTerminalProvider}
        onClose={() => setNewTerminalProvider(null)}
        onCreated={handleTerminalCreated}
      />
    )}
    {/* Cancel on either dialog stops the bulk-close queue outright (per the
        brief: cancelling keeps the current tab open AND leaves any remaining
        queued busy tabs open too, with no further dialogs) rather than
        advancing to the next queued tab. */}
    {pendingTerminalClose && <RunningCloseDialog label="Close terminal" title={`Close ${pendingTerminalClose.terminal.provider} terminal?`} description={`The process is still running in ${pendingTerminalClose.terminal.cwd}. You can keep it running and reopen it from Agents, or stop it now.`} busy={terminalCloseBusy} error={terminalCloseError} onCancel={cancelPendingClose} onKeepRunning={() => void closeBusyTab("terminal", false)} onStop={() => void closeBusyTab("terminal", true)} />}
    {pendingChatClose && <RunningCloseDialog label="Close chat" {...chatCloseText(pendingChatClose.label, pendingChatClose.chat)} busy={terminalCloseBusy} error={terminalCloseError} onCancel={cancelPendingClose} onKeepRunning={() => void closeBusyTab("chat", false)} onStop={() => void closeBusyTab("chat", true)} />}
    {!settingsOpen && <NetworkNotice onOpen={() => { setSettingsSection("network"); setSettingsOpen(true); }} />}
    {settingsOpen && <SettingsPanel
      initialSection={settingsSection}
      isDark={isDark}
      cwd={activeCwd ?? selectedSession?.cwd ?? newSessionCwd}
      sessionId={selectedSession?.id ?? null}
      onClose={() => { setSettingsOpen(false); setSettingsSection("general"); setModelsRefreshKey((key) => key + 1); }}
      onToggleTheme={() => toggleTheme()}
      onModelsChanged={() => setModelsRefreshKey((key) => key + 1)}
      onPluginsReloaded={() => setSessionKey((key) => key + 1)}
    />}
    {discardedDraftNotice && <div role="status" aria-live="polite" data-testid="discarded-draft-notice" style={{ position: "fixed", right: 14, bottom: 14, zIndex: 1400, maxWidth: "min(420px,calc(100vw - 28px))", minHeight: 44, display: "flex", alignItems: "center", gap: 10, padding: "8px 9px 8px 13px", border: "1px solid var(--border)", borderRadius: 9, background: "var(--bg-panel)", color: "var(--text)", boxShadow: "0 16px 44px rgba(0,0,0,.36)", fontSize: 12 }}><span style={{ minWidth: 0, flex: 1, overflowWrap: "anywhere" }}>{discardedDraftNotice}</span><button type="button" aria-label="Dismiss notice" onClick={() => setDiscardedDraftNotice(null)} style={{ width: 28, height: 28, display: "grid", placeItems: "center", padding: 0, border: 0, borderRadius: 5, background: "transparent", color: "var(--text-dim)", cursor: "pointer" }}><X size={13} /></button></div>}
    </Transfer.Provider></WorkspaceActionsProvider>
  );
}

function RunningCloseDialog({ label, title, description, busy, error, onCancel, onKeepRunning, onStop }: { label: string; title: string; description: string; busy: boolean; error: string | null; onCancel: () => void; onKeepRunning: () => void; onStop: () => void }) {
  useDialogEscape(onCancel, busy);
  return <div role="dialog" aria-modal="true" aria-label={label} onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onCancel(); }} style={dialogOverlayStyle}><section style={{ width: "min(100%, 420px)", padding: 18, border: "1px solid var(--border)", borderRadius: 10, background: "var(--bg-panel)", color: "var(--text)", boxShadow: "0 20px 60px rgb(0 0 0 / 45%)" }}><strong>{title}</strong><p style={{ margin: "8px 0 0", color: "var(--text-muted)", fontSize: 12, lineHeight: 1.5 }}>{description}</p>{error && <p role="alert" style={{ color: "#f87171", fontSize: 12 }}>{error}</p>}<div style={{ display: "flex", justifyContent: "flex-end", flexWrap: "wrap", gap: 8, marginTop: 18 }}><button type="button" disabled={busy} onClick={onCancel} style={terminalCloseButtonStyle}>Cancel</button><button type="button" disabled={busy} onClick={onKeepRunning} style={terminalCloseButtonStyle}>Keep running</button><button type="button" disabled={busy} onClick={onStop} style={{ ...terminalCloseButtonStyle, color: "#ef4444", borderColor: "rgb(239 68 68 / 45%)", background: "rgb(239 68 68 / 10%)" }}>{busy ? "Stopping…" : "Stop and close"}</button></div></section></div>;
}

function chatCloseText(label: string, chat: BusyChat): { title: string; description: string } {
  const provider = chat.kind === "codex" ? "Codex" : "Claude";
  return chat.state === "approval"
    ? { title: `Close ${provider} chat?`, description: `“${label}” is waiting for your approval in ${chat.cwd}. If you keep it running, the request stays open until you answer it from the chat, which you can reopen from Workspace activity. Queued messages are kept but paused until then. Stop cancels the turn.` }
    : { title: `Close ${provider} chat?`, description: `“${label}” is still working in ${chat.cwd}. If you keep it running, the turn finishes in the background and you can reopen the chat from Workspace activity. Queued messages are kept but paused until then. Stop interrupts the turn now.` };
}

const terminalCloseButtonStyle: React.CSSProperties = { padding: "7px 10px", border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg-hover)", color: "var(--text)", cursor: "pointer", font: "12px/1.3 inherit" };

const appShellFor = workspaceService(scope => {
  const { readSessionListWithin } = sessionNetworkFor(scope);
  const { workspaceMachine } = scope;
  /** Current SessionInfo for a session (the list is cached server-side); `cached` on any failure. */
  async function fetchFreshSessionInfo(cached: SessionInfo): Promise<SessionInfo> {
    try {
      // Bounded: a slow cold scan must not leave the click doing nothing.
      const data = await readSessionListWithin(2_000);
      return data.sessions?.find((session) => session.id === cached.id) ?? cached;
    } catch {
      return cached;
    }
  }

  // Project selection only changes client state. Avoid a route fetch whose
  // response can otherwise replace the URL of a more recent selection.
  function replaceProjectUrl(session?: SessionInfo) {
    if (workspaceMachine()) return;
    const url = session ? `/?session=${encodeURIComponent(session.id)}` : "/";
    if (location.pathname + location.search + location.hash !== url) {
      window.history.replaceState(null, "", url);
    }
  }

  return { replaceProjectUrl, fetchFreshSessionInfo };
});
