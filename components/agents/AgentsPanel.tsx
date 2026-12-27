"use client";

import { taskTemplateRunFor } from "@/components/agents/task-template-run";
import { activityNotificationsFor } from "@/lib/activity-notifications";
import { forgetConversation } from "@/lib/forget-conversation";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ClaudePermissionMode, CodexPermissionMode, TerminalProvider, TerminalSession } from "@/lib/agents/terminal";
import { terminalIsBusy } from "@/lib/rail-activity";
import { useWorkspaceTerminals } from "@/hooks/useWorkspaceTerminals";
import { useWorkspaceStatus } from "@/hooks/useWorkspaceStatus";
import { useClaudeSessions, type ClaudeSession } from "@/hooks/useClaudeSessions";
import { ProductStatusDot } from "@/components/ProductStatus";
import { newNotifications } from "@/lib/activity-center";

import type { ActivityNotification } from "@/lib/workspace-status-store";
import type { ClaudeChatTarget, ClaudeForkTarget, CodexChatTarget } from "@/components/workspace/WorkspaceActions";
import { permissionLabel, permissionOptions, TASK_TEMPLATES_CHANGED_EVENT, TaskTemplateDialog, type TaskTemplate } from "./TaskTemplateDialog";
import { TaskTemplateBatchDialog } from "./TaskTemplateBatchDialog";
import { TaskSchedulesDialog } from "./TaskSchedulesDialog";

import { useDialogEscape } from "./use-dialog-escape";
import { ConfirmDialog, dialogButtonStyle, dialogOverlayStyle, dialogStyle } from "./ConfirmDialog";
import { dangerousPermissionWarning } from "@/lib/chat-permissions";

/** Structurally identical to `CodexChatTarget`; kept as a distinct export so AgentsPanel stays usable outside the workspace-actions context. */
export type CodexSessionTarget = CodexChatTarget;
/** The session or terminal behind the open workspace tab, marked in the lists. */
export type ActiveAgent = { sessionId: string | null; terminalId: string | null };
/** A request (from a tab's menu) to show a session or terminal in the lists; `key` changes per request. */
export type AgentRevealRequest = ActiveAgent & { provider: TerminalProvider; key: number };

interface CodexSession {
  id: string;
  name: string;
  cwd: string;
  updatedAt: string;
  model?: string;
  forkedFromId?: string | null;
  lastUserMessage?: string;
  archived?: boolean;
  runtime?: { state: "idle" | "running" | "approval" } | null;
}
interface CatalogModel { id: string; label: string; description: string; isDefault: boolean; defaultReasoningEffort: string; reasoningEfforts: { id: string; description: string }[]; defaultServiceTier: string; serviceTiers: { id: string; name: string; description: string }[] }
interface ProjectScript { name: string; command: string }
interface TaskNotice { terminal: TerminalSession; notificationId: string; title: string; summary: string }
type PendingAction =
  | { kind: "session"; action: "rename" | "archive" | "unarchive" | "delete"; session: CodexSession }
  | { kind: "claude-session"; action: "rename" | "archive" | "unarchive" | "delete"; session: ClaudeSession }
  | { kind: "terminal"; action: "stop" | "remove"; terminal: TerminalSession }
  | { kind: "clear"; provider?: TerminalProvider; count: number }
  | { kind: "template"; action: "run" | "delete"; template: TaskTemplate };

interface Props {
  cwd: string;
  refreshKey?: number;
  style?: CSSProperties;
  onExpandedChange?: (expanded: boolean) => void;
  onNewAgent?: (provider: TerminalProvider) => void;
  onOpenCodexSession?: (target: CodexSessionTarget) => void;
  /** Opens an empty Codex chat in the folder. */
  onNewCodexChat?: (cwd: string) => void;
  onOpenClaudeChat?: (target: ClaudeChatTarget) => void;
  /** Opens an empty Claude chat in the folder. */
  onNewClaudeChat?: (cwd: string) => void;
  /** Opens a new Claude chat whose first message forks the session. */
  onForkClaudeChat?: (target: ClaudeForkTarget) => void;
  onOpenTerminal?: (terminal: TerminalSession, label?: string) => void;
  onTerminalRemoved?: (terminalId: string) => void;
  onCodexSessionChanged?: (change: { id: string; action: "rename" | "archive" | "unarchive" | "delete"; name?: string }) => void;
  active?: ActiveAgent;
  reveal?: AgentRevealRequest | null;
  /** The panel took `reveal`; clear it so a remount does not repeat it. */
  onRevealHandled?: () => void;
}

export function AgentsPanel({ active, reveal, onRevealHandled, cwd, refreshKey, style, onExpandedChange, onNewAgent, onOpenCodexSession, onNewCodexChat, onOpenClaudeChat, onNewClaudeChat, onForkClaudeChat, onOpenTerminal, onTerminalRemoved, onCodexSessionChanged }: Props) {
  const scope = useWorkspaceScope();
  const { workspaceStorage, fetch } = scope;
  const { runTaskTemplate } = taskTemplateRunFor(scope);
  const { markNotificationsRead } = activityNotificationsFor(scope);

  const [open, setOpen] = useState(true);
  const [shellOpen, setShellOpen] = useState(false);
  const [codexOpen, setCodexOpen] = useState(false);
  const [claudeOpen, setClaudeOpen] = useState(false);
  const [treesHydratedCwd, setTreesHydratedCwd] = useState<string | null>(null);
  const [sessions, setSessions] = useState<CodexSession[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [sessionQuery, setSessionQuery] = useState("");
  const [debouncedSessionQuery, setDebouncedSessionQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [claudeShowArchived, setClaudeShowArchived] = useState(false);
  const [claudeQuery, setClaudeQuery] = useState("");
  const [debouncedClaudeQuery, setDebouncedClaudeQuery] = useState("");
  const [claudeLaunch, setClaudeLaunch] = useState<{ session: ClaudeSession; mode: "resume" | "fork"; permission: ClaudePermissionMode } | null>(null);
  const [claudeError, setClaudeError] = useState<string | null>(null);
  const { terminals, stats: terminalStats, update: setTerminals } = useWorkspaceTerminals(cwd, refreshKey);
  const status = useWorkspaceStatus();
  const [projectScripts, setProjectScripts] = useState<ProjectScript[]>([]);
  const [projectScriptQuery, setProjectScriptQuery] = useState("");
  const [showAllProjectScripts, setShowAllProjectScripts] = useState(false);
  const [projectScriptRunner, setProjectScriptRunner] = useState("npm");
  const [projectScriptBusy, setProjectScriptBusy] = useState<string | null>(null);
  const [projectScriptError, setProjectScriptError] = useState<string | null>(null);
  const [taskNotices, setTaskNotices] = useState<TaskNotice[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [launchTarget, setLaunchTarget] = useState<{ session: CodexSession; surface: "chat" | "terminal"; mode: "resume" | "fork" } | null>(null);
  const [launchModel, setLaunchModel] = useState("");
  const [launchPermission, setLaunchPermission] = useState<CodexPermissionMode>("confirm");
  const [launchReasoningEffort, setLaunchReasoningEffort] = useState("");
  const [launchServiceTier, setLaunchServiceTier] = useState("");
  const [launchWebSearch, setLaunchWebSearch] = useState(false);
  const [launchPrompt, setLaunchPrompt] = useState("");
  const [catalogModels, setCatalogModels] = useState<CatalogModel[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [templates, setTemplates] = useState<TaskTemplate[]>([]);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [templateError, setTemplateError] = useState<string | null>(null);
  const [templateBusyId, setTemplateBusyId] = useState<string | null>(null);
  const [templateEditor, setTemplateEditor] = useState<{ template?: TaskTemplate } | null>(null);
  const [templateBatch, setTemplateBatch] = useState<TaskTemplate | null>(null);
  const [scheduleDialog, setScheduleDialog] = useState<{ template?: TaskTemplate } | null>(null);
  const sessionRequestRef = useRef(0);
  const lastCatalogSignatureRef = useRef<{ terminals: string | null; codexRuntimes: string | null }>({ terminals: null, codexRuntimes: null });
  const seenNotificationsRef = useRef<Set<string> | null>(null);
  const terminalsRef = useRef(terminals);
  terminalsRef.current = terminals;
  const taskNoticeTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  useEffect(() => {
    try {
      const stored = JSON.parse(workspaceStorage.getItem(`pi-web:agent-trees:${encodeURIComponent(cwd)}`) || "null") as { shell?: unknown; codex?: unknown; claude?: unknown } | null;
      setShellOpen(stored?.shell === true);
      setCodexOpen(stored?.codex === true);
      setClaudeOpen(stored?.claude === true);
    } catch {
      setShellOpen(false);
      setCodexOpen(false);
      setClaudeOpen(false);
    }
    setTreesHydratedCwd(cwd);
  }, [cwd, workspaceStorage]);

  // Revealing opens the group (clearing its search and archive filter) and,
  // once the row renders, scrolls to it and focuses it.
  const [revealing, setRevealing] = useState<AgentRevealRequest | null>(null);
  useEffect(() => {
    if (!reveal) return;
    onRevealHandled?.();
    setOpen(true);
    if (reveal.provider === "codex") { setCodexOpen(true); if (!reveal.terminalId) { setShowArchived(false); setSessionQuery(""); } }
    else if (reveal.provider === "claude") { setClaudeOpen(true); if (!reveal.terminalId) { setClaudeShowArchived(false); setClaudeQuery(""); } }
    else setShellOpen(true);
    setRevealing(reveal);
  }, [onRevealHandled, reveal]);
  useEffect(() => {
    if (!revealing) return;
    const timer = window.setTimeout(() => setRevealing(null), 5_000);
    return () => window.clearTimeout(timer);
  }, [revealing]);

  useEffect(() => {
    if (treesHydratedCwd !== cwd) return;
    try { workspaceStorage.setItem(`pi-web:agent-trees:${encodeURIComponent(cwd)}`, JSON.stringify({ shell: shellOpen, codex: codexOpen, claude: claudeOpen })); } catch { /* storage may be disabled */ }
  }, [claudeOpen, codexOpen, cwd, shellOpen, treesHydratedCwd, workspaceStorage]);

  const showTaskCompletion = useCallback(async (terminal: TerminalSession, notification: ActivityNotification) => {
    const taskName = notification.title.slice("Task: ".length) || "Project task";
    let summary = notification.event === "completed" ? "Completed successfully" : notification.detail || "Task failed";
    try {
      const response = await fetch(`/api/terminals/${encodeURIComponent(terminal.id)}/buffer`, { cache: "no-store" });
      if (response.ok) {
        const escape = String.fromCharCode(27);
        const ansi = new RegExp(`${escape}\\[[0-?]*[ -/]*[@-~]`, "g");
        const lines = (await response.text()).replace(ansi, "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        if (lines.length > 0) summary = lines.slice(-2).join(" · ").slice(0, 240);
      }
    } catch { /* Exit status remains useful if retained output is unavailable. */ }
    const outcome = notification.event === "completed" ? "completed" : "failed";
    setTaskNotices((current) => [...current.filter((notice) => notice.terminal.id !== terminal.id), { terminal, notificationId: notification.id, title: `${taskName} ${outcome}`, summary }]);
    const existingTimer = taskNoticeTimersRef.current.get(terminal.id);
    if (existingTimer) clearTimeout(existingTimer);
    taskNoticeTimersRef.current.set(terminal.id, setTimeout(() => {
      setTaskNotices((current) => current.filter((notice) => notice.terminal.id !== terminal.id));
      taskNoticeTimersRef.current.delete(terminal.id);
    }, 8000));
  }, [fetch]);

  useEffect(() => () => { taskNoticeTimersRef.current.forEach((timer) => clearTimeout(timer)); taskNoticeTimersRef.current.clear(); }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSessionQuery(sessionQuery.trim()), 180);
    return () => window.clearTimeout(timer);
  }, [sessionQuery]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedClaudeQuery(claudeQuery.trim()), 180);
    return () => window.clearTimeout(timer);
  }, [claudeQuery]);

  useEffect(() => {
    if (!launchTarget) return;
    let cancelled = false;
    setModelsLoading(true);
    void fetch(`/api/codex/models?${new URLSearchParams({ cwd: launchTarget.session.cwd || cwd })}`, { cache: "no-store" })
      .then(async (response) => {
        const data = await response.json() as { result?: { data?: { id?: string; displayName?: string; description?: string; isDefault?: boolean; defaultReasoningEffort?: string; supportedReasoningEfforts?: { reasoningEffort?: string; description?: string }[]; defaultServiceTier?: string | null; serviceTiers?: { id?: string; name?: string; description?: string }[] }[]; models?: { id?: string; displayName?: string; description?: string; isDefault?: boolean; defaultReasoningEffort?: string; supportedReasoningEfforts?: { reasoningEffort?: string; description?: string }[]; defaultServiceTier?: string | null; serviceTiers?: { id?: string; name?: string; description?: string }[] }[] } };
        if (!response.ok || cancelled) return;
        const models = data.result?.data ?? data.result?.models ?? [];
        const parsed = models.flatMap((model): CatalogModel[] => typeof model.id === "string" && model.id ? [{ id: model.id, label: model.displayName || model.id, description: model.description || "", isDefault: model.isDefault === true, defaultReasoningEffort: model.defaultReasoningEffort || "", reasoningEfforts: (model.supportedReasoningEfforts || []).flatMap((item) => item.reasoningEffort ? [{ id: item.reasoningEffort, description: item.description || "" }] : []), defaultServiceTier: model.defaultServiceTier || "", serviceTiers: (model.serviceTiers || []).flatMap((item) => item.id ? [{ id: item.id, name: item.name || item.id, description: item.description || "" }] : []) }] : []);
        setCatalogModels(parsed);
        const selected = parsed.find((item) => item.id === (launchTarget.session.model || "")) || parsed.find((item) => item.isDefault);
        if (selected) { setLaunchReasoningEffort(selected.defaultReasoningEffort); setLaunchServiceTier(selected.defaultServiceTier); }
      })
      .catch(() => { /* Manual/current model selection remains available. */ })
      .finally(() => { if (!cancelled) setModelsLoading(false); });
    return () => { cancelled = true; };
  }, [cwd, fetch, launchTarget]);

  const fetchSessionPage = useCallback(async (cursor?: string) => {
    const params = new URLSearchParams({ cwd, archived: String(showArchived), limit: String(SESSION_PAGE_SIZE) });
    if (debouncedSessionQuery) params.set("q", debouncedSessionQuery);
    if (cursor) params.set("cursor", cursor);
    const response = await fetch(`/api/codex/sessions?${params}`, { cache: "no-store" });
    if (!response.ok) throw new Error("Unable to load sessions");
    const data = await response.json() as { sessions?: CodexSession[]; nextCursor?: string | null };
    return { page: data.sessions ?? [], cursor: data.nextCursor ?? null };
  }, [cwd, debouncedSessionQuery, fetch, showArchived]);

  // A refresh re-reads as many rows as are on screen, page by page, so rows
  // that moved between pages, were archived or were deleted stay correct.
  // Only a filter change (a non-quiet load) cancels "Load more"; a refresh
  // waits for it instead of racing it.
  const filterGenerationRef = useRef(0);
  const loadedCountRef = useRef(0);
  const loadingMoreRef = useRef(false);

  const loadSessions = useCallback(async (quiet = false) => {
    if (quiet && loadingMoreRef.current) return;
    const requestId = ++sessionRequestRef.current;
    if (!quiet) { filterGenerationRef.current += 1; setLoading(true); }
    try {
      // A new list is one page; a refresh covers the rows already shown.
      const target = quiet ? loadedCountRef.current : 0;
      let loaded: CodexSession[] = [];
      let cursor: string | null = null;
      do {
        const result = await fetchSessionPage(cursor ?? undefined);
        if (requestId !== sessionRequestRef.current) return;
        const ids = new Set(loaded.map((session) => session.id));
        loaded = [...loaded, ...result.page.filter((session) => !ids.has(session.id))];
        cursor = result.cursor;
      } while (cursor && loaded.length < target);
      loadedCountRef.current = loaded.length;
      setSessions(loaded);
      setNextCursor(cursor);
      setError(false);
    } catch {
      if (requestId !== sessionRequestRef.current) return;
      setError(true);
    } finally {
      if (!quiet && requestId === sessionRequestRef.current) setLoading(false);
    }
  }, [fetchSessionPage]);

  const loadMoreSessions = useCallback(async () => {
    if (!nextCursor || loadingMoreRef.current) return;
    const generation = filterGenerationRef.current;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setActionError(null);
    try {
      const { page, cursor } = await fetchSessionPage(nextCursor);
      if (generation !== filterGenerationRef.current) return;
      // Supersede a refresh that started before this page arrived.
      sessionRequestRef.current += 1;
      setSessions((current) => {
        const ids = new Set(current.map((session) => session.id));
        const next = [...current, ...page.filter((session) => !ids.has(session.id))];
        loadedCountRef.current = next.length;
        return next;
      });
      setNextCursor(cursor);
    } catch (cause) {
      if (generation === filterGenerationRef.current) setActionError(cause instanceof Error ? cause.message : "Unable to load more sessions");
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [fetchSessionPage, nextCursor]);

  useEffect(() => {
    void loadSessions();
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadSessions(true);
    }, 30000);
    return () => window.clearInterval(timer);
  }, [loadSessions, refreshKey]);

  // Terminal/Codex runtime pushes are a strong signal the session catalog
  // (Codex-owned disk state, not covered by the status stream) may also have
  // changed — e.g. a resumed session becomes a running terminal. Debounce so a
  // burst of pushes triggers one refresh. Compare lifecycle signatures, not
  // snapshots: output-driven terminal pushes (every 5 s while any terminal
  // prints) must not turn this back into a 5 s scan of Codex session files.
  // The first snapshot of each kind is not a change (the effect above already
  // loads on mount), and filter changes that recreate `loadSessions` are
  // reloaded by the effect above, so this reacts to the signatures only.
  const loadSessionsRef = useRef(loadSessions);
  useEffect(() => {
    loadSessionsRef.current = loadSessions;
  }, [loadSessions]);

  const terminalSignature = useMemo(() => status.terminals === null ? null
    : JSON.stringify(status.terminals.map((terminal) => [terminal.id, terminal.state, terminal.provider, terminal.sourceSessionId ?? null]).sort()), [status.terminals]);
  const runtimeSignature = useMemo(() => status.codexRuntimes === null ? null
    : JSON.stringify(status.codexRuntimes.map((runtime) => [runtime.threadId, runtime.state]).sort()), [status.codexRuntimes]);

  useEffect(() => {
    const last = lastCatalogSignatureRef.current;
    lastCatalogSignatureRef.current = { terminals: terminalSignature, codexRuntimes: runtimeSignature };
    const changed = (last.terminals !== null && last.terminals !== terminalSignature)
      || (last.codexRuntimes !== null && last.codexRuntimes !== runtimeSignature);
    if (!changed) return;
    const timer = window.setTimeout(() => {
      if (!document.hidden) void loadSessionsRef.current(true);
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [terminalSignature, runtimeSignature]);

  // A project task of this directory that just finished or failed (a new
  // server notification, see server/notifications.cjs) gets a toast. Entries
  // present when the panel mounted are old news.
  useEffect(() => {
    if (!status.notifications) return;
    const fresh = newNotifications(status.notifications, seenNotificationsRef.current);
    seenNotificationsRef.current = new Set(status.notifications.map((notification) => notification.id));
    for (const notification of fresh) {
      if (notification.kind !== "terminal" || notification.read || !notification.title.startsWith("Task: ")) continue;
      const terminal = terminalsRef.current.find((candidate) => candidate.id === notification.targetId);
      if (terminal) void showTaskCompletion(terminal, notification);
    }
  }, [showTaskCompletion, status.notifications]);

  useEffect(() => {
    let cancelled = false;
    setProjectScripts([]);
    setProjectScriptRunner("npm");
    setProjectScriptError(null);
    void fetch(`/api/project-scripts?${new URLSearchParams({ cwd })}`, { cache: "no-store" })
      .then(async (response) => {
        const data = await response.json() as { scripts?: ProjectScript[]; runner?: string; error?: string };
        if (!response.ok) throw new Error(data.error || "Unable to load project scripts");
        if (!cancelled) {
          setProjectScripts(data.scripts ?? []);
          setProjectScriptRunner(data.runner || "npm");
        }
      })
      .catch((cause) => { if (!cancelled) setProjectScriptError(cause instanceof Error ? cause.message : "Unable to load project scripts"); });
    return () => { cancelled = true; };
  }, [cwd, fetch, refreshKey]);

  const shellTerminals = terminals.filter((terminal) => terminal.provider === "shell");
  const knownTaskTitles = new Set(projectScripts.map((script) => `Task: ${script.name}`));
  const orphanedTaskTerminals = shellTerminals.filter((terminal) => terminal.title?.startsWith("Task: ") && !knownTaskTitles.has(terminal.title));
  const manualShellTerminals = shellTerminals.filter((terminal) => !terminal.title?.startsWith("Task: "));
  const codexTerminals = terminals.filter((terminal) => terminal.provider === "codex");
  const claudeTerminals = terminals.filter((terminal) => terminal.provider === "claude");
  const claudeChatRuntimes = useMemo(() => (status.claudeRuntimes ?? []).filter((runtime) => runtime.cwd === cwd), [cwd, status.claudeRuntimes]);
  const claudeCatalog = useClaudeSessions(cwd, {
    enabled: claudeOpen,
    query: debouncedClaudeQuery,
    refreshKey,
    archived: claudeShowArchived,
    // A Claude terminal or chat turn starting or ending creates or updates a session file.
    changeKey: [...claudeTerminals.map((terminal) => `${terminal.id}:${terminal.state}`), ...claudeChatRuntimes.map((runtime) => `${runtime.sessionId}:${runtime.state === "idle" ? "idle" : "busy"}`)].sort().join(","),
  });
  // A resumed session is shown as its terminal row, like Codex.
  const liveClaudeSessionIds = new Set(claudeTerminals.filter((terminal) => terminal.state === "running" && terminal.launchMode === "resume").map((terminal) => terminal.sourceSessionId).filter(Boolean));
  // Chat state comes from the status stream; the catalog is only re-read on changes.
  const claudeHistory = (claudeShowArchived ? claudeCatalog.sessions : claudeCatalog.sessions.filter((session) => !liveClaudeSessionIds.has(session.id))).map((session) => {
    const runtime = claudeChatRuntimes.find((item) => item.sessionId === session.id);
    return runtime ? { ...session, runtime: { owner: "chat" as const, state: runtime.state, connected: Boolean(runtime.connected) } } : status.claudeRuntimes && session.runtime?.owner === "chat" ? { ...session, runtime: null } : session;
  });
  // A fork terminal records its parent as the source but writes a new session,
  // so only resumed sessions are hidden behind their terminal row.
  const liveCodexSessionIds = new Set(codexTerminals.filter((terminal) => terminal.state === "running" && terminal.launchMode === "resume").map((terminal) => terminal.sourceSessionId).filter(Boolean));
  const sessionNames = new Map(sessions.map((session) => [session.id, session.name]));
  const codexHistory = showArchived ? sessions : sessions.filter((session) => !liveCodexSessionIds.has(session.id));
  useEffect(() => {
    if (!revealing) return;
    const selector = revealing.terminalId ? `[data-agent-terminal="${CSS.escape(revealing.terminalId)}"]` : `[data-agent-session="${CSS.escape(revealing.sessionId ?? "")}"]`;
    const row = document.querySelector<HTMLElement>(selector);
    if (!row) return;
    row.scrollIntoView({ block: "nearest" });
    row.focus({ preventScroll: true });
    setRevealing(null);
  }, [revealing, open, codexOpen, claudeOpen, shellOpen, codexHistory, claudeHistory, terminals]);
  const matchingProjectScripts = projectScripts.filter((script) => `${script.name} ${script.command}`.toLowerCase().includes(projectScriptQuery.trim().toLowerCase()));
  const visibleProjectScripts = showAllProjectScripts || projectScriptQuery ? matchingProjectScripts : matchingProjectScripts.slice(0, 8);

  const manageSession = useCallback(async (session: CodexSession, action: "rename" | "archive" | "unarchive" | "delete", requestedName?: string) => {
    let body: Record<string, string> = { cwd };
    let nextName: string | undefined;
    if (action === "rename") {
      const name = requestedName?.trim();
      if (!name || name === session.name) return;
      body = { ...body, name };
      nextName = name;
    }
    setBusyId(session.id);
    setActionError(null);
    try {
      const response = await fetch(`/api/codex/sessions/${encodeURIComponent(session.id)}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await response.json() as { error?: string };
      if (!response.ok) throw new Error(data.error || `Unable to ${action} session`);
      if(action==="delete"&&!await forgetConversation(scope,"codex",session.id,cwd))setActionError("Session deleted. Some browser copies could not be cleared.");
      onCodexSessionChanged?.({ id: session.id, action, name: nextName });
      await loadSessions(true);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : `Unable to ${action} session`);
    } finally {
      setBusyId(null);
    }
  }, [cwd, fetch, scope, loadSessions, onCodexSessionChanged]);

  const configureLaunch = useCallback((session: CodexSession, surface: "chat" | "terminal", mode: "resume" | "fork") => {
    setActionError(null);
    setLaunchTarget({ session, surface, mode });
    setLaunchModel(session.model || "");
    setLaunchPermission("confirm");
    setLaunchReasoningEffort("");
    setLaunchServiceTier("");
    setLaunchWebSearch(false);
    setLaunchPrompt("");
  }, []);

  const startSession = useCallback(async () => {
    if (!launchTarget) return;
    const { session, surface, mode } = launchTarget;
    setBusyId(session.id);
    setActionError(null);
    try {
      if (surface === "chat") {
        let sessionId = session.id;
        if (mode === "fork") {
          const response = await fetch(`/api/codex/chat/${encodeURIComponent(session.id)}/fork`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
          const data = await response.json() as { error?: string; result?: { thread?: { id?: string }; id?: string; threadId?: string } };
          sessionId = data.result?.thread?.id ?? data.result?.threadId ?? data.result?.id ?? "";
          if (!response.ok || !sessionId) throw new Error(data.error || "Codex did not return a forked session");
        }
        const approvalPolicy = launchPermission === "confirm" ? "untrusted" : launchPermission === "bypass" ? "never" : launchPermission;
        onOpenCodexSession?.({ sessionId, sessionName: mode === "fork" ? `${session.name} (fork)` : session.name, cwd: session.cwd || cwd, model: launchModel || undefined, reasoningEffort: launchReasoningEffort || undefined, serviceTier: launchServiceTier || undefined, approvalPolicy });
      } else {
        const response = await fetch("/api/terminals", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ provider: "codex", cwd: session.cwd || cwd, permissionMode: launchPermission, launchMode: mode, sourceSessionId: session.id, noAltScreen: true, model: launchModel || undefined, webSearch: launchWebSearch, initialPrompt: launchPrompt || undefined }),
        });
        const data = await response.json() as { terminal?: TerminalSession; error?: string };
        if (!response.ok || !data.terminal) throw new Error(data.error || "Unable to start Codex terminal");
        onOpenTerminal?.(data.terminal, session.name);
        setTerminals((current) => current.some((item) => item.id === data.terminal!.id) ? current : [...current, data.terminal!]);
      }
      setLaunchTarget(null);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "Unable to start session");
    } finally {
      setBusyId(null);
    }
  }, [cwd, fetch, launchModel, launchPermission, launchPrompt, launchReasoningEffort, launchServiceTier, launchTarget, launchWebSearch, onOpenCodexSession, onOpenTerminal, setTerminals]);

  const startClaudeSession = useCallback(async () => {
    if (!claudeLaunch) return;
    const { session, mode, permission } = claudeLaunch;
    setBusyId(session.id);
    setClaudeError(null);
    try {
      const response = await fetch("/api/terminals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "claude", cwd, permissionMode: permission, launchMode: mode, sourceSessionId: session.id }),
      });
      const data = await response.json() as { terminal?: TerminalSession; error?: string };
      if (!response.ok || !data.terminal) throw new Error(data.error || "Unable to start Claude terminal");
      onOpenTerminal?.(data.terminal, mode === "fork" ? `${session.title} (fork)` : session.title);
      setTerminals((current) => current.some((item) => item.id === data.terminal!.id) ? current : [...current, data.terminal!]);
      setClaudeLaunch(null);
    } catch (cause) {
      setClaudeError(cause instanceof Error ? cause.message : "Unable to start Claude terminal");
    } finally {
      setBusyId(null);
    }
  }, [claudeLaunch, cwd, fetch, onOpenTerminal, setTerminals]);

  // Rows open in Claude Chat when the workspace supports it, else in a terminal.
  const openClaudeSession = useCallback((session: ClaudeSession) => {
    setClaudeError(null);
    if (onOpenClaudeChat) onOpenClaudeChat({ sessionId: session.id, sessionName: session.title, cwd });
    else setClaudeLaunch({ session, mode: "resume", permission: "confirm" });
  }, [cwd, onOpenClaudeChat]);

  const { reload: reloadClaudeSessions } = claudeCatalog;
  const manageClaudeSession = useCallback(async (session: ClaudeSession, action: "rename" | "archive" | "unarchive" | "delete", requestedName?: string) => {
    let body: Record<string, string> = { cwd };
    if (action === "rename") {
      const name = requestedName?.trim();
      if (!name || name === session.title) return;
      body = { ...body, name };
    }
    setBusyId(session.id);
    setClaudeError(null);
    try {
      const response = await fetch(`/api/claude/sessions/${encodeURIComponent(session.id)}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await response.json() as { error?: string };
      if (!response.ok) throw new Error(data.error || `Unable to ${action} session`);
      if(action==="delete"&&!await forgetConversation(scope,"claude",session.id,cwd))setClaudeError("Session deleted. Some browser copies could not be cleared.");
      await reloadClaudeSessions(true);
      onCodexSessionChanged?.({ id: session.id, action, name: action === "rename" ? requestedName?.trim() : undefined });
    } catch (cause) {
      setClaudeError(cause instanceof Error ? cause.message : `Unable to ${action} session`);
    } finally {
      setBusyId(null);
    }
  }, [cwd, fetch, scope, reloadClaudeSessions, onCodexSessionChanged]);

  const requestClaudeSessionAction = useCallback((session: ClaudeSession, action: "rename" | "archive" | "unarchive" | "delete") => {
    setRenameValue(session.title);
    setPendingAction({ kind: "claude-session", action, session });
  }, []);

  const stopTerminal = useCallback(async (terminal: TerminalSession) => {
    setActionError(null);
    try {
      const response = await fetch(`/api/terminals/${encodeURIComponent(terminal.id)}/stop`, { method: "POST" });
      const data = await response.json() as { terminal?: TerminalSession; error?: string };
      if (!response.ok || !data.terminal) throw new Error(data.error || "Unable to stop terminal");
      setTerminals((current) => current.map((item) => item.id === terminal.id ? data.terminal! : item));
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "Unable to stop terminal");
    }
  }, [fetch, setTerminals]);

  const removeTerminalRecord = useCallback(async (terminal: TerminalSession) => {
    setActionError(null);
    try {
      const response = await fetch(`/api/terminals/${encodeURIComponent(terminal.id)}`, { method: "DELETE" });
      const data = await response.json() as { error?: string };
      if (!response.ok) throw new Error(data.error || "Unable to remove terminal record");
      setTerminals((current) => current.filter((item) => item.id !== terminal.id));
      onTerminalRemoved?.(terminal.id);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "Unable to remove terminal record");
    }
  }, [fetch, onTerminalRemoved, setTerminals]);

  const runProjectScript = useCallback(async (script: ProjectScript) => {
    const taskTitle = `Task: ${script.name}`;
    const existing = terminals.find((terminal) => terminal.provider === "shell" && terminal.title === taskTitle && terminal.state === "running");
    if (existing) {
      onOpenTerminal?.(existing, taskTitle);
      return;
    }
    setProjectScriptBusy(script.name);
    setProjectScriptError(null);
    try {
      const response = await fetch("/api/terminals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "shell", cwd }),
      });
      const data = await response.json() as { terminal?: TerminalSession; error?: string };
      if (!response.ok || !data.terminal) throw new Error(data.error || "Unable to start terminal");
      let terminal = data.terminal;
      const renameResponse = await fetch(`/api/terminals/${encodeURIComponent(terminal.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: taskTitle }),
      });
      if (renameResponse.ok) {
        const renamed = await renameResponse.json() as { terminal?: TerminalSession };
        if (renamed.terminal) terminal = renamed.terminal;
      } else {
        terminal = { ...terminal, title: taskTitle };
      }
      setTerminals((current) => current.some((item) => item.id === terminal.id) ? current : [...current, terminal]);
      onOpenTerminal?.(terminal, taskTitle);
      const inputResponse = await fetch(`/api/terminals/${encodeURIComponent(terminal.id)}/input`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ data: `${projectScriptRunner} run ${quoteShellArgument(script.name)}\r` }),
      });
      if (!inputResponse.ok) {
        const inputData = await inputResponse.json().catch(() => ({})) as { error?: string };
        throw new Error(inputData.error || "Terminal started, but the script could not be sent");
      }
    } catch (cause) {
      setProjectScriptError(cause instanceof Error ? cause.message : "Unable to run project script");
    } finally {
      setProjectScriptBusy(null);
    }
  }, [cwd, fetch, onOpenTerminal, projectScriptRunner, setTerminals, terminals]);

  const clearEndedTerminalRecords = useCallback(async (provider?: TerminalProvider) => {
    const ended = terminals.filter((terminal) => (!provider || terminal.provider === provider) && terminal.state !== "running");
    if (ended.length === 0) return;
    setActionError(null);
    try {
      const params = new URLSearchParams({ cwd });
      if (provider) params.set("provider", provider);
      const response = await fetch(`/api/terminals?${params}`, { method: "DELETE" });
      const data = await response.json() as { removedIds?: string[]; error?: string };
      if (!response.ok || !data.removedIds) throw new Error(data.error || "Unable to clear terminal records");
      const removed = new Set(data.removedIds);
      setTerminals((current) => current.filter((terminal) => !removed.has(terminal.id)));
      data.removedIds.forEach((id) => onTerminalRemoved?.(id));
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "Unable to clear terminal records");
    }
  }, [cwd, fetch, onTerminalRemoved, setTerminals, terminals]);

  useEffect(() => {
    // Only the newest request may update the list; a slower older one is ignored.
    let request = 0;
    const load = () => {
      const current = ++request;
      void fetch(`/api/task-templates?${new URLSearchParams({ cwd })}`, { cache: "no-store" })
        .then(async (response) => {
          const data = await response.json() as { templates?: TaskTemplate[]; error?: string };
          if (!response.ok || !data.templates) throw new Error(data.error || "Unable to load templates");
          if (current === request) { setTemplates(data.templates); setTemplateError(null); }
        })
        .catch((cause) => { if (current === request) setTemplateError(cause instanceof Error ? cause.message : "Unable to load templates"); });
    };
    setTemplates([]);
    setTemplateError(null);
    load();
    window.addEventListener(TASK_TEMPLATES_CHANGED_EVENT, load);
    return () => { request = -1; window.removeEventListener(TASK_TEMPLATES_CHANGED_EVENT, load); };
  }, [cwd, fetch]);

  const runTemplate = useCallback(async (template: TaskTemplate) => {
    setTemplateBusyId(template.id);
    setTemplateError(null);
    try {
      const [result] = await runTaskTemplate(template, [cwd]);
      if ("error" in result) throw new Error(result.error);
      setTerminals((current) => current.some((item) => item.id === result.terminal.id) ? current : [...current, result.terminal]);
      onOpenTerminal?.(result.terminal, result.title);
    } catch (cause) {
      setTemplateError(cause instanceof Error ? cause.message : "Unable to start template");
    } finally {
      setTemplateBusyId(null);
    }
  }, [cwd, onOpenTerminal, runTaskTemplate, setTerminals]);

  const deleteTemplate = useCallback(async (template: TaskTemplate) => {
    setTemplateError(null);
    try {
      const response = await fetch(`/api/task-templates/${encodeURIComponent(template.id)}`, { method: "DELETE" });
      if (!response.ok) throw new Error((await response.json().catch(() => ({})) as { error?: string }).error || "Unable to delete template");
      window.dispatchEvent(new Event(TASK_TEMPLATES_CHANGED_EVENT));
    } catch (cause) {
      setTemplateError(cause instanceof Error ? cause.message : "Unable to delete template");
    }
  }, [fetch]);

  const runningTerminalCount = terminals.filter((terminal) => terminal.state === "running").length;
  const endedTerminalCount = terminals.length - runningTerminalCount;
  const workspaceStats = terminalStats?.workspace ?? { running: runningTerminalCount, records: terminals.length, bufferBytes: terminals.reduce((total, terminal) => total + terminal.bufferBytes, 0) };
  const globalStats = terminalStats?.global ?? workspaceStats;
  const limits = terminalStats?.limits ?? { running: 20, records: 100 };

  const confirmPendingAction = useCallback(() => {
    const pending = pendingAction;
    if (!pending) return;
    if (pending.kind === "session" && pending.action === "rename" && (!renameValue.trim() || renameValue.trim() === pending.session.name)) return;
    if (pending.kind === "claude-session" && pending.action === "rename" && (!renameValue.trim() || renameValue.trim() === pending.session.title)) return;
    setPendingAction(null);
    if (pending.kind === "session") void manageSession(pending.session, pending.action, renameValue);
    else if (pending.kind === "claude-session") void manageClaudeSession(pending.session, pending.action, renameValue);
    else if (pending.kind === "terminal") void (pending.action === "stop" ? stopTerminal(pending.terminal) : removeTerminalRecord(pending.terminal));
    else if (pending.kind === "template") void (pending.action === "run" ? runTemplate(pending.template) : deleteTemplate(pending.template));
    else void clearEndedTerminalRecords(pending.provider);
  }, [clearEndedTerminalRecords, manageClaudeSession, deleteTemplate, manageSession, pendingAction, removeTerminalRecord, renameValue, runTemplate, stopTerminal]);

  const requestSessionAction = useCallback((session: CodexSession, action: "rename" | "archive" | "unarchive" | "delete") => {
    setRenameValue(session.name);
    setPendingAction({ kind: "session", action, session });
  }, []);

  return <><section style={{ borderTop: "1px solid var(--border)", display: "flex", flexDirection: "column", flex: "0 0 auto", minHeight: 0, overflow: "hidden", ...style }}>
    <button type="button" onClick={() => { const next = !open; setOpen(next); onExpandedChange?.(next); }} aria-expanded={open} style={headerStyle}>
      <Chevron open={open} />
      Agents
    </button>
    {open && <div style={agentsBodyStyle}>
      <div style={resourceSummaryStyle}>
        <span style={overviewStatusStyle}><ProductStatusDot status={workspaceStats.running > 0 ? "running" : "idle"} size={7} />{workspaceStats.running > 0 ? `${workspaceStats.running} running` : "Workspace idle"}</span>
        <span title={`Global: ${globalStats.running}/${limits.running} running · ${globalStats.records}/${limits.records} records · ${formatBytes(globalStats.bufferBytes)}`} style={overviewMetaStyle}>{globalStats.records} sessions · {formatBytes(globalStats.bufferBytes)}</span>
        {endedTerminalCount > 0 && <button type="button" onClick={() => setPendingAction({ kind: "clear", count: endedTerminalCount })} style={resourceClearStyle}>Clear {endedTerminalCount}</button>}
      </div>
      <div style={providerStyle}>
        <button type="button" onClick={() => setTemplatesOpen((value) => !value)} aria-expanded={templatesOpen} style={providerToggleStyle}>
          <Chevron open={templatesOpen} />
          <span style={{ display: "grid", width: 20, placeItems: "center", color: "var(--text-muted)", fontSize: 11, fontWeight: 700 }}>≡</span>
          <span style={{ flex: 1, color: "var(--text)", fontSize: 12 }}>Templates</span>
          {templateError && !templatesOpen && <span role="alert" title={templateError} style={{ color: "#f87171", fontSize: 12, fontWeight: 700 }}>!</span>}
          <span title={`${templates.length} templates`} style={providerCountStyle}>{templates.length}</span>
        </button>
        <button type="button" onClick={() => setTemplateEditor({})} title="New template" aria-label="New template" style={addStyle}>＋</button>
        <button type="button" onClick={() => setScheduleDialog({})} title="Scheduled tasks" aria-label="Scheduled tasks" style={addStyle}><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg></button>
      </div>
      {templatesOpen && <div style={sessionListStyle}>
        {templateError && <div role="alert" style={errorStyle}>{templateError}</div>}
        {templates.length === 0 ? <InlineMessage>No templates yet</InlineMessage> : templates.map((template) => <div key={template.id} style={sessionContainerStyle}>
          <button
            type="button"
            disabled={templateBusyId !== null}
            style={sessionMainStyle}
            title={[template.name, template.initialPrompt, template.cwd ? `Only in ${template.cwd}` : "All workspaces"].filter(Boolean).join("\n")}
            onClick={() => { if (template.permissionMode === "bypass") setPendingAction({ kind: "template", action: "run", template }); else void runTemplate(template); }}
          >
            <span style={{ display: "grid", width: 14, placeItems: "center", color: template.provider === "codex" ? "var(--accent)" : "#d97706", fontSize: 10, fontWeight: 700 }}>{template.provider === "codex" ? "C" : "A"}</span>
            <span style={{ minWidth: 0, flex: 1 }}>
              <span style={sessionNameStyle}>{template.name}</span>
              <span style={{ ...sessionMetaStyle, color: template.permissionMode === "bypass" ? "#f87171" : sessionMetaStyle.color }}>{[template.provider === "codex" ? "Codex" : "Claude", permissionLabel(template.provider, template.permissionMode), template.model, !template.cwd && "all workspaces"].filter(Boolean).join(" · ")}</span>
            </span>
            <span style={timeStyle}>{templateBusyId === template.id ? "starting" : "run"}</span>
          </button>
          <ActionMenu label={`Manage ${template.name}`}>
            {!template.cwd && <MenuButton onClick={() => setTemplateBatch(template)}>Run in projects…</MenuButton>}
            <MenuButton onClick={() => setScheduleDialog({ template })}>Schedule…</MenuButton>
            <MenuButton onClick={() => setTemplateEditor({ template })}>Edit…</MenuButton>
            <MenuButton danger onClick={() => setPendingAction({ kind: "template", action: "delete", template })}>Delete…</MenuButton>
          </ActionMenu>
        </div>)}
      </div>}
      <ProviderRow provider="shell" label="Terminal" badge=">_" badgeColor="#16a34a" open={shellOpen} count={shellTerminals.length} running={shellTerminals.filter((terminal) => terminal.state === "running").length} onToggle={() => setShellOpen((value) => !value)} onNewAgent={onNewAgent} />
      {shellOpen && <div style={sessionListStyle}>
        {projectScripts.length > 0 && <div style={projectScriptsStyle}>
          <div style={projectScriptsHeaderStyle}><span style={projectScriptsLabelStyle}>Project scripts</span><span>{projectScripts.length}</span></div>
          {projectScripts.length > 8 && <input value={projectScriptQuery} onChange={(event) => setProjectScriptQuery(event.target.value)} placeholder="Filter scripts" aria-label="Filter project scripts" style={projectScriptSearchStyle} />}
          <div style={projectScriptButtonsStyle}>{visibleProjectScripts.map((script) => {
            const matchingTasks = shellTerminals.filter((terminal) => terminal.title === `Task: ${script.name}`);
            const task = matchingTasks.find((terminal) => terminal.state === "running") ?? matchingTasks.at(-1);
            const running = task?.state === "running";
            return <div key={script.name} style={projectScriptRowStyle} title={script.command}>
              <button type="button" disabled={projectScriptBusy !== null} onClick={() => void runProjectScript(script)} style={projectScriptMainStyle}><StatusDot state={running ? "running" : "idle"} /><span style={{ minWidth: 0, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{script.name}</span><small style={{ color: "var(--text-dim)", flexShrink: 0 }}>{projectScriptBusy === script.name ? "starting" : running ? "running" : task?.exitCode === 0 ? "passed" : task ? `failed${task.exitCode === null ? "" : ` ${task.exitCode}`}` : "run"}</small></button>
              {running && <button type="button" aria-label={`Stop ${script.name}`} title="Stop task" onClick={() => void stopTerminal(task)} style={projectScriptStopStyle}>■</button>}
            </div>;
          })}</div>
          {!projectScriptQuery && matchingProjectScripts.length > 8 && <button type="button" onClick={() => setShowAllProjectScripts((value) => !value)} style={projectScriptMoreStyle}>{showAllProjectScripts ? "Show less" : `Show ${matchingProjectScripts.length - 8} more`}</button>}
          {projectScriptQuery && visibleProjectScripts.length === 0 && <InlineMessage>No matching scripts</InlineMessage>}
        </div>}
        {orphanedTaskTerminals.length > 0 && <div style={previousTasksStyle}>
          <span style={projectScriptsLabelStyle}>Previous tasks</span>
          {orphanedTaskTerminals.map((terminal) => <TerminalRow key={terminal.id} terminal={terminal} current={active?.terminalId === terminal.id} onOpen={onOpenTerminal} onStop={(item) => setPendingAction({ kind: "terminal", action: "stop", terminal: item })} onRemove={(item) => setPendingAction({ kind: "terminal", action: "remove", terminal: item })} />)}
        </div>}
        {projectScriptError && <div role="alert" style={errorStyle}>{projectScriptError}</div>}
        {manualShellTerminals.some((terminal) => terminal.state !== "running") && <button type="button" onClick={() => setPendingAction({ kind: "clear", provider: "shell", count: shellTerminals.filter((terminal) => terminal.state !== "running").length })} style={clearEndedStyle}>Clear ended terminals</button>}
        {manualShellTerminals.length === 0 && projectScripts.length === 0 ? <InlineMessage>No workspace terminals</InlineMessage> : manualShellTerminals.map((terminal) => <TerminalRow key={terminal.id} terminal={terminal} current={active?.terminalId === terminal.id} onOpen={onOpenTerminal} onStop={(item) => setPendingAction({ kind: "terminal", action: "stop", terminal: item })} onRemove={(item) => setPendingAction({ kind: "terminal", action: "remove", terminal: item })} />)}
      </div>}
      <ProviderRow provider="codex" label="Codex" badge="C" badgeColor="var(--accent)" open={codexOpen} count={codexTerminals.length + codexHistory.length} running={codexTerminals.filter(terminalIsBusy).length + sessions.filter((session) => session.runtime?.state === "running" || session.runtime?.state === "approval").length} onToggle={() => setCodexOpen((value) => !value)} onNewAgent={onNewAgent} onNewChat={onNewCodexChat ? () => onNewCodexChat(cwd) : undefined} />
      {codexOpen && <div style={sessionListStyle}>
        <div style={sessionToolsStyle}>
          <label style={searchStyle}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></svg>
            <input value={sessionQuery} onChange={(event) => setSessionQuery(event.target.value)} placeholder="Search sessions" aria-label="Search Codex sessions" style={searchInputStyle} />
            {sessionQuery && <button type="button" onClick={() => setSessionQuery("")} aria-label="Clear session search" title="Clear" style={searchClearStyle}>×</button>}
          </label>
          <div style={sessionFilterStyle}>
            <button type="button" onClick={() => setShowArchived(false)} aria-pressed={!showArchived} style={{ ...filterButtonStyle, ...(!showArchived ? filterButtonActiveStyle : {}) }}>Active</button>
            <button type="button" onClick={() => setShowArchived(true)} aria-pressed={showArchived} style={{ ...filterButtonStyle, ...(showArchived ? filterButtonActiveStyle : {}) }}>Archived</button>
          </div>
        </div>
        {actionError && <div role="alert" style={errorStyle}>{actionError}</div>}
        {!showArchived && codexTerminals.some((terminal) => terminal.state !== "running") && <button type="button" onClick={() => setPendingAction({ kind: "clear", provider: "codex", count: codexTerminals.filter((terminal) => terminal.state !== "running").length })} style={clearEndedStyle}>Clear ended terminals</button>}
        {!showArchived && codexTerminals.map((terminal) => <TerminalRow key={terminal.id} terminal={terminal} current={active?.terminalId === terminal.id} preferredLabel={sessions.find((session) => session.id === terminal.sourceSessionId)?.name} onOpen={onOpenTerminal} onStop={(item) => setPendingAction({ kind: "terminal", action: "stop", terminal: item })} onRemove={(item) => setPendingAction({ kind: "terminal", action: "remove", terminal: item })} />)}
        {loading ? <InlineMessage>Loading sessions…</InlineMessage>
          : error ? <button type="button" onClick={() => void loadSessions()} style={retryStyle}>Couldn&apos;t load sessions · Retry</button>
            : codexHistory.length === 0 && (showArchived || codexTerminals.length === 0) ? <InlineMessage>{sessionQuery ? "No matching sessions" : `No ${showArchived ? "archived" : "active"} Codex sessions`}</InlineMessage>
              : codexHistory.map((session) => <div key={session.id} style={active?.sessionId === session.id ? currentSessionContainerStyle : sessionContainerStyle}>
                <button
                  type="button"
                  data-agent-session={session.id}
                  aria-current={active?.sessionId === session.id || undefined}
                  disabled={busyId === session.id}
                  style={{ ...sessionMainStyle, cursor: showArchived ? "default" : "pointer" }}
                  title={[session.name, session.cwd, session.model && `Model: ${session.model}`, session.forkedFromId && `Forked from ${sessionNames.get(session.forkedFromId) || session.forkedFromId}`].filter(Boolean).join("\n")}
                  onClick={() => { if (!showArchived) configureLaunch(session, "chat", "resume"); }}
                >
                  <StatusDot state={session.runtime?.state} />
                  <span style={{ minWidth: 0, flex: 1 }}>
                    <span style={sessionNameStyle}>{session.name}</span>
                    <span style={sessionMetaStyle}>{session.lastUserMessage || "No prompt yet"}</span>
                    {(session.forkedFromId || session.model) && <span style={sessionMetaStyle}>{[session.forkedFromId && `Fork of ${sessionNames.get(session.forkedFromId) || session.forkedFromId.slice(0, 8)}`, session.model].filter(Boolean).join(" · ")}</span>}
                  </span>
                  <span style={timeStyle}>{busyId === session.id ? "…" : formatRelativeTime(session.updatedAt)}</span>
                </button>
                <ActionMenu label={`Manage ${session.name}`}>
                    {!showArchived && <><MenuButton onClick={() => configureLaunch(session, "chat", "resume")}>Open in Chat…</MenuButton>
                    <MenuButton onClick={() => configureLaunch(session, "terminal", "resume")}>Resume in Terminal…</MenuButton>
                    <MenuButton onClick={() => configureLaunch(session, "chat", "fork")}>Fork to Chat…</MenuButton>
                    <MenuButton onClick={() => configureLaunch(session, "terminal", "fork")}>Fork to Terminal…</MenuButton>
                    <span style={menuDividerStyle} /></>}
                    <MenuButton onClick={() => requestSessionAction(session, "rename")}>Rename</MenuButton>
                    {showArchived ? <MenuButton onClick={() => requestSessionAction(session, "unarchive")}>Restore</MenuButton> : <MenuButton onClick={() => requestSessionAction(session, "archive")}>Archive</MenuButton>}
                    <MenuButton danger onClick={() => requestSessionAction(session, "delete")}>Delete…</MenuButton>
                </ActionMenu>
              </div>)}
        {!loading && !error && nextCursor && <button type="button" disabled={loadingMore} onClick={() => void loadMoreSessions()} style={retryStyle}>{loadingMore ? "Loading…" : "Load more sessions"}</button>}
      </div>}
      <ProviderRow provider="claude" label="Claude" badge="A" badgeColor="#d97706" open={claudeOpen} count={claudeTerminals.length + claudeHistory.length} running={claudeTerminals.filter(terminalIsBusy).length + claudeHistory.filter((session) => session.runtime?.owner === "chat" && session.runtime.state !== "idle").length} onToggle={() => setClaudeOpen((value) => !value)} onNewAgent={onNewAgent} onNewChat={onNewClaudeChat ? () => onNewClaudeChat(cwd) : undefined} />
      {claudeOpen && <div style={sessionListStyle}>
        <div style={sessionToolsStyle}>
          <label style={searchStyle}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></svg>
            <input value={claudeQuery} onChange={(event) => setClaudeQuery(event.target.value)} placeholder="Search sessions" aria-label="Search Claude sessions" style={searchInputStyle} />
            {claudeQuery && <button type="button" onClick={() => setClaudeQuery("")} aria-label="Clear Claude session search" title="Clear" style={searchClearStyle}>×</button>}
          </label>
          <div style={sessionFilterStyle}>
            <button type="button" onClick={() => setClaudeShowArchived(false)} aria-pressed={!claudeShowArchived} style={{ ...filterButtonStyle, ...(!claudeShowArchived ? filterButtonActiveStyle : {}) }}>Active</button>
            <button type="button" onClick={() => setClaudeShowArchived(true)} aria-pressed={claudeShowArchived} style={{ ...filterButtonStyle, ...(claudeShowArchived ? filterButtonActiveStyle : {}) }}>Archived</button>
          </div>
        </div>
        {claudeError && !claudeLaunch && <div role="alert" style={errorStyle}>{claudeError}</div>}
        {!claudeShowArchived && claudeTerminals.some((terminal) => terminal.state !== "running") && <button type="button" onClick={() => setPendingAction({ kind: "clear", provider: "claude", count: claudeTerminals.filter((terminal) => terminal.state !== "running").length })} style={clearEndedStyle}>Clear ended terminals</button>}
        {!claudeShowArchived && claudeTerminals.map((terminal) => <TerminalRow key={terminal.id} terminal={terminal} current={active?.terminalId === terminal.id} preferredLabel={claudeCatalog.sessions.find((session) => session.id === terminal.sourceSessionId && terminal.launchMode === "resume")?.title} onOpen={onOpenTerminal} onStop={(item) => setPendingAction({ kind: "terminal", action: "stop", terminal: item })} onRemove={(item) => setPendingAction({ kind: "terminal", action: "remove", terminal: item })} />)}
        {claudeCatalog.loading && claudeCatalog.sessions.length === 0 ? <InlineMessage>Loading sessions…</InlineMessage>
          : claudeCatalog.error ? <button type="button" onClick={() => void claudeCatalog.reload()} style={retryStyle}>Couldn&apos;t load sessions · Retry</button>
            : claudeHistory.length === 0 && (claudeShowArchived || claudeTerminals.length === 0) ? <InlineMessage>{claudeQuery ? "No matching sessions" : `No ${claudeShowArchived ? "archived" : "active"} Claude sessions`}</InlineMessage>
              : claudeHistory.map((session) => <div key={session.id} style={active?.sessionId === session.id ? currentSessionContainerStyle : sessionContainerStyle}>
                <button
                  type="button"
                  data-agent-session={session.id}
                  aria-current={active?.sessionId === session.id || undefined}
                  disabled={busyId === session.id}
                  style={{ ...sessionMainStyle, cursor: claudeShowArchived ? "default" : "pointer" }}
                  title={[session.title, session.firstMessage !== session.title && session.firstMessage, session.gitBranch && `Branch: ${session.gitBranch}`, session.id].filter(Boolean).join("\n")}
                  onClick={() => { if (!claudeShowArchived) openClaudeSession(session); }}
                >
                  <StatusDot state={session.runtime?.owner === "chat" ? session.runtime.state : "idle"} />
                  <span style={{ minWidth: 0, flex: 1 }}>
                    <span style={sessionNameStyle}>{session.title}</span>
                    <span style={sessionMetaStyle}>{[session.firstMessage !== session.title && session.firstMessage, formatBytes(session.size)].filter(Boolean).join(" · ")}</span>
                  </span>
                  <span style={timeStyle}>{busyId === session.id ? "…" : formatRelativeTime(session.updatedAt)}</span>
                </button>
                <ActionMenu label={`Manage ${session.title}`}>
                  {!claudeShowArchived && <>
                    {onOpenClaudeChat && <MenuButton onClick={() => onOpenClaudeChat({ sessionId: session.id, sessionName: session.title, cwd })}>Open in Chat</MenuButton>}
                    {onForkClaudeChat && <MenuButton onClick={() => onForkClaudeChat({ sessionId: session.id, sessionName: session.title, cwd })}>Fork to Chat</MenuButton>}
                    <MenuButton onClick={() => { setClaudeError(null); setClaudeLaunch({ session, mode: "resume", permission: "confirm" }); }}>Resume in Terminal…</MenuButton>
                    <MenuButton onClick={() => { setClaudeError(null); setClaudeLaunch({ session, mode: "fork", permission: "confirm" }); }}>Fork to Terminal…</MenuButton>
                    <span style={menuDividerStyle} />
                  </>}
                  <MenuButton onClick={() => requestClaudeSessionAction(session, "rename")}>Rename</MenuButton>
                  {claudeShowArchived ? <MenuButton onClick={() => requestClaudeSessionAction(session, "unarchive")}>Restore</MenuButton> : <MenuButton onClick={() => requestClaudeSessionAction(session, "archive")}>Archive</MenuButton>}
                  <MenuButton danger onClick={() => requestClaudeSessionAction(session, "delete")}>Delete…</MenuButton>
                </ActionMenu>
              </div>)}
        {!claudeCatalog.loading && !claudeCatalog.error && claudeCatalog.nextCursor && <button type="button" disabled={claudeCatalog.loadingMore} onClick={() => void claudeCatalog.loadMore()} style={retryStyle}>{claudeCatalog.loadingMore ? "Loading…" : claudeCatalog.loadMoreError ? "Couldn't load more · Retry" : "Load more sessions"}</button>}
      </div>}
    </div>}
  </section>
    {launchTarget && <SessionLaunchDialog
      target={launchTarget}
      modelOptions={[...catalogModels, ...sessions.map((session) => session.model).filter((model): model is string => Boolean(model)).filter((id) => !catalogModels.some((model) => model.id === id)).map((id): CatalogModel => ({ id, label: id, description: "", isDefault: false, defaultReasoningEffort: "", reasoningEfforts: [], defaultServiceTier: "", serviceTiers: [] }))]}
      modelsLoading={modelsLoading}
      model={launchModel}
      reasoningEffort={launchReasoningEffort}
      serviceTier={launchServiceTier}
      permission={launchPermission}
      webSearch={launchWebSearch}
      prompt={launchPrompt}
      busy={busyId === launchTarget.session.id}
      error={actionError}
      onSurfaceChange={(surface) => { setLaunchTarget((current) => current ? { ...current, surface } : null); if (surface === "chat" && launchPermission === "bypass") setLaunchPermission("confirm"); }}
      onModeChange={(mode) => setLaunchTarget((current) => current ? { ...current, mode } : null)}
      onModelChange={(value) => { setLaunchModel(value); const selected = catalogModels.find((item) => item.id === value); if (selected) { setLaunchReasoningEffort(selected.defaultReasoningEffort); setLaunchServiceTier(selected.defaultServiceTier); } }}
      onReasoningEffortChange={setLaunchReasoningEffort}
      onServiceTierChange={setLaunchServiceTier}
      onPermissionChange={setLaunchPermission}
      onWebSearchChange={setLaunchWebSearch}
      onPromptChange={setLaunchPrompt}
      onCancel={() => { if (!busyId) setLaunchTarget(null); }}
      onStart={() => void startSession()}
    />}
    {claudeLaunch && <ClaudeLaunchDialog
      target={claudeLaunch}
      busy={busyId === claudeLaunch.session.id}
      error={claudeError}
      onChange={(change) => setClaudeLaunch((current) => current ? { ...current, ...change } : null)}
      onCancel={() => { if (!busyId) setClaudeLaunch(null); }}
      onStart={() => void startClaudeSession()}
    />}
    {templateEditor && <TaskTemplateDialog cwd={cwd} template={templateEditor.template} onClose={() => setTemplateEditor(null)} />}
    {scheduleDialog && <TaskSchedulesDialog key={cwd} cwd={cwd} templates={templates} initialTemplate={scheduleDialog.template} onClose={() => setScheduleDialog(null)} onOpenTerminal={onOpenTerminal} />}
    {templateBatch && <TaskTemplateBatchDialog cwd={cwd} template={templateBatch} onClose={() => setTemplateBatch(null)}
      onStarted={(terminal, title, folder) => {
        if (folder !== cwd) return;
        setTerminals((current) => current.some((item) => item.id === terminal.id) ? current : [...current, terminal]);
        onOpenTerminal?.(terminal, title);
      }} />}
    {pendingAction && <AgentActionDialog action={pendingAction} renameValue={renameValue} busy={Boolean(busyId)} onRenameChange={setRenameValue} onCancel={() => setPendingAction(null)} onConfirm={confirmPendingAction} />}
    {taskNotices.length > 0 && createPortal(<div aria-live="polite" style={taskNoticesStackStyle}>{taskNotices.map((notice) => <div key={notice.terminal.id} role="status" style={taskNoticeStyle}>
      <button type="button" onClick={() => { void markNotificationsRead({ ids: [notice.notificationId] }); onOpenTerminal?.(notice.terminal, notice.terminal.title); setTaskNotices((current) => current.filter((item) => item.terminal.id !== notice.terminal.id)); }} style={taskNoticeMainStyle}><strong>{notice.title}</strong><span>{notice.summary}</span></button>
      <button type="button" aria-label="Dismiss task notification" onClick={() => setTaskNotices((current) => current.filter((item) => item.terminal.id !== notice.terminal.id))} style={taskNoticeCloseStyle}>×</button>
    </div>)}</div>, document.body)}
  </>;
}

function AgentActionDialog({ action, renameValue, busy, onRenameChange, onCancel, onConfirm }: { action: PendingAction; renameValue: string; busy: boolean; onRenameChange: (value: string) => void; onCancel: () => void; onConfirm: () => void }) {
  const rename = (action.kind === "session" || action.kind === "claude-session") && action.action === "rename";
  const destructive = action.kind === "session" || action.kind === "claude-session" ? action.action === "delete" : true;
  const { title, description, confirmLabel } = actionDialogText(action);
  const currentName = action.kind === "session" ? action.session.name : action.kind === "claude-session" ? action.session.title : "";
  const confirmDisabled = busy || rename && (!renameValue.trim() || renameValue.trim() === currentName);
  return <ConfirmDialog title={title} description={description} confirmLabel={confirmLabel} destructive={destructive} busy={busy} confirmDisabled={confirmDisabled} onCancel={onCancel} onConfirm={onConfirm}>
    {rename && <input autoFocus value={renameValue} maxLength={120} onChange={(event) => onRenameChange(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !confirmDisabled) onConfirm(); }} style={{ ...inputStyle, marginTop: 14 }} />}
  </ConfirmDialog>;
}

function actionDialogText(action: PendingAction): { title: string; description: string; confirmLabel: string } {
  switch (action.kind) {
    case "session": {
      const name = action.session.name;
      if (action.action === "rename") return { title: "Rename Codex session", description: "Choose a concise name that identifies this session.", confirmLabel: "Rename" };
      if (action.action === "archive") return { title: "Archive Codex session", description: `“${name}” will move out of the active session list.`, confirmLabel: "Archive" };
      if (action.action === "unarchive") return { title: "Restore Codex session", description: `“${name}” will return to the active session list.`, confirmLabel: "Restore" };
      return { title: "Delete Codex session", description: `“${name}” will be permanently deleted. Saved chat copies in this browser will also be removed. This cannot be undone.`, confirmLabel: "Remove" };
    }
    case "claude-session": {
      const title = action.session.title;
      if (action.action === "rename") return { title: "Rename Claude session", description: "Choose a name that identifies this session.", confirmLabel: "Rename" };
      if (action.action === "archive") return { title: "Archive Claude session", description: `“${title}” will move out of the active session list.`, confirmLabel: "Archive" };
      if (action.action === "unarchive") return { title: "Restore Claude session", description: `“${title}” will return to the active session list.`, confirmLabel: "Restore" };
      return { title: "Delete Claude session", description: `“${title}” and its sub-agent transcripts will be permanently deleted. Saved chat copies in this browser will also be removed. This cannot be undone.`, confirmLabel: "Remove" };
    }
    case "terminal":
      return action.action === "stop"
        ? { title: `Stop ${action.terminal.provider} terminal`, description: "The running process will be interrupted. Its session history will remain available.", confirmLabel: "Stop terminal" }
        : { title: `Remove ${action.terminal.provider} terminal`, description: "This removes the ended terminal record from the workspace.", confirmLabel: "Remove" };
    case "template":
      return action.action === "run"
        ? { title: `Run “${action.template.name}” with dangerous bypass`, description: dangerousPermissionWarning(action.template.provider === "codex" ? "codex" : "claude", "terminal"), confirmLabel: "Run anyway" }
        : { title: "Delete template", description: `“${action.template.name}” will be deleted. Terminals it started keep running.`, confirmLabel: "Delete" };
    case "clear":
      return { title: `Clear ended ${action.provider ? `${action.provider} ` : ""}terminals`, description: `${action.count} ended terminal record${action.count === 1 ? "" : "s"} will be removed from this workspace.`, confirmLabel: "Remove" };
  }
}

function ClaudeLaunchDialog({ target, busy, error, onChange, onCancel, onStart }: {
  target: { session: ClaudeSession; mode: "resume" | "fork"; permission: ClaudePermissionMode };
  busy: boolean;
  error: string | null;
  onChange: (change: { mode?: "resume" | "fork"; permission?: ClaudePermissionMode }) => void;
  onCancel: () => void;
  onStart: () => void;
}) {
  useDialogEscape(onCancel, busy);
  return <div role="dialog" aria-modal="true" aria-label="Start Claude session" style={dialogOverlayStyle} onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
    <section style={dialogStyle}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}><strong style={{ flex: 1, fontSize: 14 }}>{target.session.title}</strong><button type="button" onClick={onCancel} disabled={busy} style={dialogButtonStyle}>Cancel</button></div>
      <div style={dialogGridStyle}>
        <label style={fieldStyle}>Action<select value={target.mode} disabled={busy} onChange={(event) => onChange({ mode: event.target.value as "resume" | "fork" })} style={inputStyle}><option value="resume">Resume session</option><option value="fork">Fork session</option></select></label>
        <label style={fieldStyle}>Permissions<select value={target.permission} disabled={busy} onChange={(event) => onChange({ permission: event.target.value as ClaudePermissionMode })} style={inputStyle}>{permissionOptions("claude").map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      </div>
      <small style={{ ...hintStyle, display: "block", marginTop: 10 }}>{target.mode === "fork" ? "Starts a new session with a copy of this history; the original is left unchanged." : "Continues this session in a Terminal. Only one Terminal can resume a session at a time."}</small>
      {target.permission !== "confirm" && <div style={target.permission === "bypass" ? dangerStyle : { ...hintStyle, marginTop: 6 }}>{permissionOptions("claude").find(([value]) => value === target.permission)?.[2]}</div>}
      {error && <div role="alert" style={errorStyle}>{error}</div>}
      <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 14 }}><button type="button" disabled={busy} onClick={onStart} style={{ ...dialogButtonStyle, background: "var(--accent)", borderColor: "var(--accent)", color: "white" }}>{busy ? "Starting…" : `${target.mode === "fork" ? "Fork" : "Resume"} in Terminal`}</button></div>
    </section>
  </div>;
}

function SessionLaunchDialog({ target, modelOptions, modelsLoading, model, reasoningEffort, serviceTier, permission, webSearch, prompt, busy, error, onSurfaceChange, onModeChange, onModelChange, onReasoningEffortChange, onServiceTierChange, onPermissionChange, onWebSearchChange, onPromptChange, onCancel, onStart }: {
  target: { session: CodexSession; surface: "chat" | "terminal"; mode: "resume" | "fork" };
  modelOptions: CatalogModel[];
  modelsLoading: boolean;
  model: string;
  reasoningEffort: string;
  serviceTier: string;
  permission: CodexPermissionMode;
  webSearch: boolean;
  prompt: string;
  busy: boolean;
  error: string | null;
  onSurfaceChange: (surface: "chat" | "terminal") => void;
  onModeChange: (mode: "resume" | "fork") => void;
  onModelChange: (model: string) => void;
  onReasoningEffortChange: (effort: string) => void;
  onServiceTierChange: (tier: string) => void;
  onPermissionChange: (permission: CodexPermissionMode) => void;
  onWebSearchChange: (enabled: boolean) => void;
  onPromptChange: (prompt: string) => void;
  onCancel: () => void;
  onStart: () => void;
}) {
  useDialogEscape(onCancel, busy);
  const selectedModel = modelOptions.find((option) => option.id === model) ?? modelOptions.find((option) => option.isDefault);
  return <div role="dialog" aria-modal="true" aria-label="Start Codex session" style={dialogOverlayStyle} onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
    <section style={dialogStyle}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}><strong style={{ flex: 1, fontSize: 14 }}>{target.session.name}</strong><button type="button" onClick={onCancel} disabled={busy} style={dialogButtonStyle}>Cancel</button></div>
      <div style={dialogGridStyle}>
        <label style={fieldStyle}>Open in<select value={target.surface} disabled={busy} onChange={(event) => onSurfaceChange(event.target.value as "chat" | "terminal")} style={inputStyle}><option value="chat">Web Chat</option><option value="terminal">Terminal</option></select></label>
        <label style={fieldStyle}>Action<select value={target.mode} disabled={busy} onChange={(event) => onModeChange(event.target.value as "resume" | "fork")} style={inputStyle}><option value="resume">Resume session</option><option value="fork">Fork session</option></select></label>
      </div>
      <label style={fieldStyle}>Model<input list="codex-session-models" value={model} disabled={busy} onChange={(event) => onModelChange(event.target.value)} placeholder={target.session.model ? `Current: ${target.session.model}` : "Use Codex default"} style={inputStyle} /><datalist id="codex-session-models">{modelOptions.map((option) => <option key={option.id} value={option.id}>{option.label}{option.isDefault ? " · Default" : ""}</option>)}</datalist><small style={hintStyle}>{modelsLoading ? "Loading available models…" : "Choose an available model, enter a model ID, or leave empty for the default."}</small></label>
      {selectedModel?.description && <div style={modelDescriptionStyle}>{selectedModel.description}</div>}
      {target.surface === "chat" && (selectedModel?.reasoningEfforts.length || selectedModel?.serviceTiers.length) ? <div style={dialogGridStyle}>
        {selectedModel.reasoningEfforts.length > 0 && <label style={fieldStyle}>Reasoning<select value={reasoningEffort} disabled={busy} onChange={(event) => onReasoningEffortChange(event.target.value)} style={inputStyle}>{selectedModel.reasoningEfforts.map((option) => <option key={option.id} value={option.id}>{option.id}{option.id === selectedModel.defaultReasoningEffort ? " · Default" : ""}</option>)}</select></label>}
        {selectedModel.serviceTiers.length > 0 && <label style={fieldStyle}>Service tier<select value={serviceTier} disabled={busy} onChange={(event) => onServiceTierChange(event.target.value)} style={inputStyle}><option value="">Standard</option>{selectedModel.serviceTiers.map((option) => <option key={option.id} value={option.id}>{option.name}{option.id === selectedModel.defaultServiceTier ? " · Default" : ""}</option>)}</select></label>}
      </div> : null}
      <label style={fieldStyle}>Permissions<select value={permission} disabled={busy} onChange={(event) => onPermissionChange(event.target.value as CodexPermissionMode)} style={inputStyle}>
        <option value="confirm">Restricted — confirm risky commands</option>
        <option value="on-request">Ask when needed</option>
        <option value="never">Never ask — workspace sandbox</option>
        {target.surface === "terminal" && <option value="bypass">Dangerous — bypass sandbox</option>}
      </select></label>
      {target.surface === "terminal" && <>
        <label style={checkStyle}><input type="checkbox" checked={webSearch} disabled={busy} onChange={(event) => onWebSearchChange(event.target.checked)} /> Enable live web search</label>
        <label style={fieldStyle}>Initial prompt (optional)<textarea value={prompt} data-unsaved={prompt !== "" || undefined} disabled={busy} onChange={(event) => onPromptChange(event.target.value)} maxLength={8000} rows={3} placeholder="Tell Codex what to do after restoring" style={{ ...inputStyle, resize: "vertical" }} /></label>
      </>}
      {permission === "bypass" && <div style={dangerStyle}>This disables command approval and sandbox protection for this Terminal.</div>}
      {error && <div role="alert" style={errorStyle}>{error}</div>}
      <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 14 }}><button type="button" disabled={busy} onClick={onStart} style={{ ...dialogButtonStyle, background: "var(--accent)", borderColor: "var(--accent)", color: "white" }}>{busy ? "Starting…" : `${target.mode === "fork" ? "Fork" : "Resume"} in ${target.surface === "chat" ? "Chat" : "Terminal"}`}</button></div>
    </section>
  </div>;
}

function ActionMenu({ label, children }: { label: string; children: ReactNode }) {
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<DOMRect | null>(null);
  const closeMenu = useCallback(() => {
    setPosition(null);
    triggerRef.current?.blur();
  }, []);

  useLayoutEffect(() => {
    if (!position || !menuRef.current || !anchorRef.current) return;
    const menuRect = menuRef.current.getBoundingClientRect();
    const anchor = anchorRef.current;
    const gutter = 8;
    const gap = 5;
    const left = Math.max(gutter, Math.min(window.innerWidth - menuRect.width - gutter, anchor.right - menuRect.width));
    const fitsBelow = anchor.bottom + gap + menuRect.height <= window.innerHeight - gutter;
    const top = fitsBelow
      ? anchor.bottom + gap
      : Math.max(gutter, anchor.top - menuRect.height - gap);
    if (Math.abs(position.top - top) > 0.5 || Math.abs(position.left - left) > 0.5) setPosition({ top, left });
  }, [position]);

  useEffect(() => {
    if (!position) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!triggerRef.current?.contains(target) && !menuRef.current?.contains(target)) closeMenu();
    };
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") closeMenu(); };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", closeMenu);
    window.addEventListener("scroll", closeMenu, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", closeMenu);
      window.removeEventListener("scroll", closeMenu, true);
    };
  }, [closeMenu, position]);

  const toggle = () => {
    if (position) { closeMenu(); return; }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    anchorRef.current = rect;
    const width = 172;
    setPosition({ top: rect.bottom + 5, left: Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width)) });
  };

  return <>
    <button ref={triggerRef} className="agent-action-trigger" type="button" aria-label={label} aria-haspopup="menu" aria-expanded={Boolean(position)} title="Session actions" onClick={toggle} style={{ ...menuTriggerStyle, ...(position ? menuTriggerOpenStyle : {}) }}>
      <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="3" cy="8" r="1.25" /><circle cx="8" cy="8" r="1.25" /><circle cx="13" cy="8" r="1.25" /></svg>
    </button>
    {position && createPortal(<div ref={menuRef} className="agent-action-menu" role="menu" aria-label={label} style={{ ...menuStyle, top: position.top, left: position.left }} onClick={closeMenu}>{children}</div>, document.body)}
  </>;
}

function MenuButton({ children, danger, onClick }: { children: ReactNode; danger?: boolean; onClick: () => void }) {
  return <button className="agent-action-menu-item" role="menuitem" type="button" onClick={onClick} style={{ ...menuButtonStyle, color: danger ? "#f87171" : "var(--text)" }}>{children}</button>;
}

function TerminalRow({ terminal, current, preferredLabel, onOpen, onStop, onRemove }: { terminal: TerminalSession; current?: boolean; preferredLabel?: string; onOpen?: (terminal: TerminalSession, label?: string) => void; onStop: (terminal: TerminalSession) => void; onRemove: (terminal: TerminalSession) => void }) {
  const state = terminal.state !== "running" || terminal.activity === "waiting" ? "idle" : terminal.activity === "approval" ? "approval" : "running";
  const status = terminal.state !== "running" ? terminal.state : terminal.activity === "approval" ? "needs approval" : terminal.activity === "waiting" ? "waiting for input" : terminal.activity === "working" ? "working" : "running";
  const label = preferredLabel || terminal.title || (terminal.sourceSessionId ? `${terminal.provider} · ${terminal.sourceSessionId.slice(0, 8)}` : `${terminal.provider} terminal`);
  return <div style={current ? currentSessionContainerStyle : sessionContainerStyle}>
    <button type="button" data-agent-terminal={terminal.id} aria-current={current || undefined} style={sessionMainStyle} title={`${label}\n${terminal.cwd}`} onClick={() => onOpen?.(terminal, label)}>
      <StatusDot state={state} />
      <span style={{ minWidth: 0, flex: 1 }}>
        <span style={sessionNameStyle}>{label}</span>
        <span style={sessionMetaStyle}>Terminal · {status}</span>
      </span>
      <span style={{ ...timeStyle, textTransform: "uppercase" }}>{terminal.state === "running" ? "live" : "ended"}</span>
    </button>
    <ActionMenu label={`Manage ${label}`}>
        <MenuButton onClick={() => onOpen?.(terminal, label)}>Open Terminal</MenuButton>
        {terminal.state === "running" && <MenuButton danger onClick={() => void onStop(terminal)}>Stop Terminal…</MenuButton>}
        {terminal.state !== "running" && <MenuButton danger onClick={() => void onRemove(terminal)}>Remove Record…</MenuButton>}
    </ActionMenu>
  </div>;
}

function ProviderRow({ provider, label, badge, badgeColor, open, count, running, onToggle, onNewAgent, onNewChat }: { provider: TerminalProvider; label: string; badge: string; badgeColor: string; open: boolean; count: number; running: number; onToggle: () => void; onNewAgent?: (provider: TerminalProvider) => void; onNewChat?: () => void }) {
  return <div style={providerStyle}>
    <button type="button" onClick={onToggle} aria-expanded={open} style={providerToggleStyle}>
      <Chevron open={open} />
      <span style={{ display: "grid", width: 20, placeItems: "center", color: badgeColor, fontSize: 11, fontWeight: 700 }}>{badge}</span>
      <span style={{ flex: 1, color: "var(--text)", fontSize: 12 }}>{label}</span>
      {running > 0 && <span title={`${running} running`} aria-label={`${running} running`} style={providerRunningStyle}><StatusDot state="running" />{running}</span>}
      <span title={`${count} ${label} items`} style={providerCountStyle}>{count}</span>
    </button>
    {onNewChat && <button type="button" onClick={onNewChat} title={`New ${label} chat`} aria-label={`New ${label} chat`} style={addStyle}><ChatIcon /></button>}
    {onNewAgent && <button type="button" onClick={() => onNewAgent(provider)} title={`New ${label} terminal`} aria-label={`New ${label} terminal`} style={addStyle}>＋</button>}
  </div>;
}

function ChatIcon() {
  return <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"><path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z" /></svg>;
}

function Chevron({ open }: { open: boolean }) {
  return <svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{ transform: open ? "rotate(90deg)" : "none", transition: "transform 0.15s", flexShrink: 0 }}><polyline points="3 2 7 5 3 8" /></svg>;
}

function StatusDot({ state }: { state?: "idle" | "running" | "approval" }) {
  return <ProductStatusDot status={state ?? "idle"} size={6} halo={state === "running"} />;
}

function InlineMessage({ children }: { children: React.ReactNode }) {
  return <div style={{ padding: "7px 8px 8px 31px", color: "var(--text-dim)", fontSize: 11 }}>{children}</div>;
}

function formatRelativeTime(value: string): string {
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return "";
  const minutes = Math.max(0, Math.floor((Date.now() - time) / 60000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return days < 30 ? `${days}d` : new Date(value).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function quoteShellArgument(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

const headerStyle: CSSProperties = { display: "flex", alignItems: "center", gap: 7, width: "100%", minHeight: 36, padding: "8px 12px", border: 0, background: "none", color: "var(--text-muted)", cursor: "pointer", fontSize: 11, fontWeight: 650, letterSpacing: "0.045em", textTransform: "uppercase", textAlign: "left" };
const agentsBodyStyle: CSSProperties = { display: "flex", flexDirection: "column", gap: 5, flex: 1, minHeight: 0, overflowY: "auto", padding: "0 8px 10px" };
const resourceSummaryStyle: CSSProperties = { display: "flex", alignItems: "center", gap: 8, minHeight: 32, margin: "0 1px 3px", padding: "0 9px", border: "1px solid var(--border)", borderRadius: 8, background: "color-mix(in srgb, var(--bg) 76%, transparent)", color: "var(--text-dim)", fontSize: 10, lineHeight: 1.3 };
const overviewStatusStyle: CSSProperties = { display: "flex", alignItems: "center", gap: 6, color: "var(--text-muted)", whiteSpace: "nowrap" };
const overviewMetaStyle: CSSProperties = { minWidth: 0, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", textAlign: "right" };
const resourceClearStyle: CSSProperties = { flexShrink: 0, padding: "3px 6px", border: 0, borderRadius: 4, background: "var(--bg-hover)", color: "var(--text-muted)", cursor: "pointer", font: "9.5px/1.2 inherit" };
const providerStyle: CSSProperties = { display: "flex", alignItems: "center", minHeight: 36, marginTop: 1, border: "1px solid transparent", borderRadius: 8, background: "transparent" };
const providerToggleStyle: CSSProperties = { display: "flex", alignItems: "center", gap: 4, alignSelf: "stretch", minWidth: 0, flex: 1, padding: "0 4px 0 7px", border: 0, background: "transparent", color: "var(--text-muted)", cursor: "pointer", textAlign: "left", font: "inherit" };
const providerRunningStyle: CSSProperties = { display: "flex", alignItems: "center", gap: 4, padding: "2px 5px", borderRadius: 999, background: "color-mix(in srgb, var(--status-running) 10%, transparent)", color: "var(--status-running)", fontSize: 10, fontVariantNumeric: "tabular-nums" };
const providerCountStyle: CSSProperties = { minWidth: 18, color: "var(--text-dim)", fontSize: 10, textAlign: "right", fontVariantNumeric: "tabular-nums" };
const sessionListStyle: CSSProperties = { display: "flex", flexDirection: "column", gap: 2, margin: "0 0 5px", padding: "1px 3px 4px 17px", borderLeft: "1px solid color-mix(in srgb, var(--border) 72%, transparent)" };
const projectScriptsStyle: CSSProperties = { display: "grid", gap: 6, margin: "3px 0 5px", padding: "8px", border: "1px solid var(--border)", borderRadius: 8, background: "color-mix(in srgb, var(--bg) 76%, transparent)" };
const projectScriptsHeaderStyle: CSSProperties = { display: "flex", justifyContent: "space-between", color: "var(--text-dim)", fontSize: 9.5 };
const projectScriptsLabelStyle: CSSProperties = { color: "var(--text-dim)", fontSize: 9.5, fontWeight: 600, letterSpacing: ".04em", textTransform: "uppercase" };
const projectScriptSearchStyle: CSSProperties = { width: "100%", boxSizing: "border-box", minHeight: 30, padding: "5px 8px", border: "1px solid var(--border)", borderRadius: 6, outline: 0, background: "var(--bg-panel)", color: "var(--text)", font: "11px/1.3 inherit" };
const projectScriptButtonsStyle: CSSProperties = { display: "grid", gap: 3 };
const projectScriptRowStyle: CSSProperties = { display: "flex", minWidth: 0, minHeight: 32, border: "1px solid transparent", borderRadius: 6, overflow: "hidden", background: "var(--bg-panel)" };
const projectScriptMainStyle: CSSProperties = { display: "flex", alignItems: "center", gap: 7, minWidth: 0, flex: 1, padding: "6px 8px", border: 0, background: "transparent", color: "var(--text-muted)", cursor: "pointer", font: "10.5px/1.25 var(--font-mono)", textAlign: "left" };
const projectScriptStopStyle: CSSProperties = { width: 30, padding: 0, border: 0, borderLeft: "1px solid var(--border)", background: "transparent", color: "#f87171", cursor: "pointer", fontSize: 9 };
const projectScriptMoreStyle: CSSProperties = { justifySelf: "start", padding: "2px 0", border: 0, background: "transparent", color: "var(--text-dim)", cursor: "pointer", font: "10px/1.2 inherit" };
const previousTasksStyle: CSSProperties = { display: "grid", gap: 2, margin: "2px 0 5px", padding: "7px 8px", border: "1px dashed var(--border)", borderRadius: 8 };
const taskNoticesStackStyle: CSSProperties = { position: "fixed", right: 14, bottom: "max(14px, calc(var(--safe-area-bottom) + 60px))", zIndex: 1300, display: "grid", gap: 8, width: "min(360px, calc(100vw - 28px))" };
const taskNoticeStyle: CSSProperties = { display: "flex", overflow: "hidden", border: "1px solid var(--border)", borderRadius: 9, background: "var(--bg-panel)", boxShadow: "0 14px 40px rgb(0 0 0 / 35%)", color: "var(--text)" };
const taskNoticeMainStyle: CSSProperties = { display: "grid", gap: 3, minWidth: 0, flex: 1, padding: "10px 12px", border: 0, background: "transparent", color: "inherit", cursor: "pointer", textAlign: "left", font: "11px/1.35 inherit" };
const taskNoticeCloseStyle: CSSProperties = { width: 34, padding: 0, border: 0, borderLeft: "1px solid var(--border)", background: "transparent", color: "var(--text-dim)", cursor: "pointer", fontSize: 16 };
const sessionToolsStyle: CSSProperties = { display: "grid", gap: 6, margin: "3px 0 6px", padding: "8px", border: "1px solid var(--border)", borderRadius: 8, background: "color-mix(in srgb, var(--bg) 76%, transparent)" };
const sessionFilterStyle: CSSProperties = { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 2, padding: 2, borderRadius: 6, background: "var(--bg-panel)" };
const filterButtonStyle: CSSProperties = { minHeight: 27, padding: "4px 7px", border: 0, borderRadius: 5, background: "transparent", color: "var(--text-dim)", cursor: "pointer", font: "10.5px/1.2 inherit" };
const filterButtonActiveStyle: CSSProperties = { background: "var(--bg-selected)", color: "var(--text)" };
const searchStyle: CSSProperties = { display: "flex", alignItems: "center", gap: 7, minHeight: 32, padding: "0 9px", border: "1px solid var(--border)", borderRadius: 7, background: "var(--bg-panel)", color: "var(--text-dim)" };
const searchInputStyle: CSSProperties = { minWidth: 0, flex: 1, padding: 0, border: 0, outline: 0, background: "transparent", color: "var(--text)", font: "11.5px/1.3 inherit" };
const searchClearStyle: CSSProperties = { width: 18, height: 18, padding: 0, border: 0, borderRadius: 4, background: "transparent", color: "var(--text-dim)", cursor: "pointer", font: "15px/1 inherit" };
const sessionRowStyle: CSSProperties = { display: "flex", alignItems: "center", gap: 8, width: "100%", minHeight: 44, padding: "6px 7px 6px 9px", border: 0, borderRadius: 7, background: "transparent", color: "var(--text)", cursor: "pointer", textAlign: "left", font: "inherit" };
const sessionContainerStyle: CSSProperties = { position: "relative", display: "flex", alignItems: "stretch", minWidth: 0, borderRadius: 6 };
const currentSessionContainerStyle: CSSProperties = { ...sessionContainerStyle, background: "var(--bg-selected)", boxShadow: "inset 2px 0 0 var(--accent)" };
const sessionMainStyle: CSSProperties = { ...sessionRowStyle, minWidth: 0, paddingRight: 2, flex: 1 };
const SESSION_PAGE_SIZE = 50;
const sessionNameStyle: CSSProperties = { display: "block", overflow: "hidden", color: "var(--text)", fontSize: 11.5, lineHeight: "16px", textOverflow: "ellipsis", whiteSpace: "nowrap" };
const sessionMetaStyle: CSSProperties = { display: "block", overflow: "hidden", color: "var(--text-dim)", fontSize: 10.5, lineHeight: "15px", textOverflow: "ellipsis", whiteSpace: "nowrap" };
const timeStyle: CSSProperties = { alignSelf: "flex-start", paddingTop: 2, color: "var(--text-dim)", fontSize: 9.5, flexShrink: 0 };
const retryStyle: CSSProperties = { margin: "3px 4px 5px 23px", padding: "5px 8px", border: 0, background: "transparent", color: "var(--text-muted)", cursor: "pointer", font: "11px/1.3 inherit", textAlign: "left" };
const clearEndedStyle: CSSProperties = { alignSelf: "flex-end", margin: "2px 5px 3px", padding: "3px 6px", border: 0, borderRadius: 4, background: "transparent", color: "var(--text-dim)", cursor: "pointer", font: "10px/1.2 inherit" };
const addStyle: CSSProperties = { display: "grid", width: 28, height: 28, marginRight: 3, padding: 0, placeItems: "center", border: 0, borderRadius: 6, background: "transparent", color: "var(--text-muted)", cursor: "pointer", font: "16px/1 inherit" };
const errorStyle: CSSProperties = { margin: "3px 5px", padding: "6px 8px", borderRadius: 5, background: "rgb(239 68 68 / 10%)", color: "#f87171", fontSize: 10.5, lineHeight: 1.35 };
const menuTriggerStyle: CSSProperties = { display: "grid", width: 28, height: 30, marginRight: 1, padding: 0, placeItems: "center", alignSelf: "center", flex: "0 0 auto", border: "1px solid transparent", borderRadius: 6, background: "transparent", color: "var(--text-dim)", cursor: "pointer" };
const menuTriggerOpenStyle: CSSProperties = { color: "var(--text)" };
const menuStyle: CSSProperties = { position: "fixed", zIndex: 1100, width: 184, maxHeight: "calc(100vh - 16px)", overflowY: "auto", boxSizing: "border-box", padding: 6, border: "1px solid var(--border)", borderRadius: 9, background: "var(--bg-panel)", boxShadow: "0 16px 42px rgb(0 0 0 / 38%), 0 2px 8px rgb(0 0 0 / 18%)" };
const menuButtonStyle: CSSProperties = { display: "flex", alignItems: "center", width: "100%", minHeight: 31, padding: "7px 10px", border: 0, borderRadius: 6, background: "transparent", cursor: "pointer", textAlign: "left", font: "12px/1.35 inherit", whiteSpace: "nowrap" };
const menuDividerStyle: CSSProperties = { display: "block", height: 1, margin: "4px 5px", background: "var(--border)" };
const dialogGridStyle: CSSProperties = { display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 9, marginTop: 14 };
const fieldStyle: CSSProperties = { display: "flex", flexDirection: "column", gap: 5, marginTop: 11, color: "var(--text-muted)", fontSize: 11.5 };
const inputStyle: CSSProperties = { width: "100%", boxSizing: "border-box", padding: "7px 8px", border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg)", color: "var(--text)", font: "12px/1.35 inherit" };
const hintStyle: CSSProperties = { color: "var(--text-dim)", fontSize: 10.5, lineHeight: 1.35 };
const modelDescriptionStyle: CSSProperties = { marginTop: 6, padding: "6px 8px", borderRadius: 6, background: "var(--bg)", color: "var(--text-dim)", fontSize: 10.5, lineHeight: 1.4 };
const checkStyle: CSSProperties = { display: "flex", alignItems: "center", gap: 7, marginTop: 12, color: "var(--text-muted)", fontSize: 11.5 };
const dangerStyle: CSSProperties = { marginTop: 11, padding: "7px 8px", borderRadius: 6, background: "rgb(239 68 68 / 10%)", color: "#f87171", fontSize: 11, lineHeight: 1.4 };
