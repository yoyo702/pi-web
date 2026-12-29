"use client";

import { readingAnchor, useReadingPosition } from "@/hooks/useReadingPosition";
import { sessionSnapshotCacheFor } from "@/lib/session-snapshot-cache";
import { sessionReadFor } from "@/lib/session-read";
import { agentClientFor } from "@/lib/agent-client";
import { streamHealthFor } from "@/lib/stream-health";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { workspaceService } from "@/lib/workspace-scope";
import { draftStoreFor } from "@/lib/draft-store";
import { useState, useCallback, useRef, useEffect, useMemo, useReducer } from "react";
import { noticeReducer, type NoticeItem, type NoticeType } from "@/lib/chat-notices";
export type { NoticeItem, NoticeType } from "@/lib/chat-notices";
import type {
  AgentMessage,
  ExtensionStatusItem,
  ExtensionUiRequest,
  ExtensionWidgetItem,
  SessionContext,
  SessionInfo,
  SessionTreeNode,
} from "@/lib/types";
import { normalizeToolCalls } from "@/lib/normalize";

import { reportMemoryRefusal } from "@/lib/server-memory";
import { getToolNamesForPreset, type ToolEntry } from "@/lib/tool-presets";
import type { SessionStatsInfo } from "@/lib/pi-types";
import { type SessionSnapshot
} from "@/lib/session-snapshot-cache";
import { readActiveToolCommand, readActiveToolOutput } from "@/lib/tool-progress";
import { piSubAgentModels, piSubAgentModelUpdate, type SubAgentModelRow } from "@/lib/sub-agent-model";
import type { ContextUsage } from "@/lib/context-usage";
import type { ModelListEntry } from "@/lib/model-display";
import type { ContextRecoveryStatus } from "@/lib/context-recovery-status";
import { useDelivery } from "@/components/ChatSync";
import { sameRevision } from "@/lib/node-capabilities";

import { subscribePageResume } from "@/lib/page-resume";
import { mergePiSubagents, type PiSubagent } from "@/lib/pi-subagent-types";
import { recordRender } from "@/lib/network-metrics";
import { historyPageSize } from "@/lib/session-network";
import { sessionAdvancing } from "@/lib/session-advancing";

import { useWorkspaceStatusMessages } from "./useWorkspaceStatus";

export interface SessionData {
  sessionId: string;
  filePath: string;
  tree: SessionTreeNode[];
  leafId: string | null;
  modified?: string;
  size?: number;
  latestLeafId?: string | null;
  messagesToTip?: number;
  context: SessionContext;
}

interface StreamingState {
  isStreaming: boolean;
  streamingMessage: Partial<AgentMessage> | null;
}

type StreamAction =
  | { type: "start" }
  | { type: "update"; message: Partial<AgentMessage> }
  | { type: "end" }
  | { type: "reset" };

function streamReducer(state: StreamingState, action: StreamAction): StreamingState {
  switch (action.type) {
    case "start":
      return { isStreaming: true, streamingMessage: null };
    case "update":
      return { isStreaming: true, streamingMessage: action.message };
    case "end":
    case "reset":
      return { isStreaming: false, streamingMessage: null };
    default:
      return state;
  }
}

interface AgentEvent {
  type: string;
  [key: string]: unknown;
}

interface CompactCommandResult {
  tokensBefore?: number;
  estimatedTokensAfter?: number;
}

interface LastAssistantTextResponse {
  text?: string;
}

export type ActiveToolProgress = {
  subAgents?: SubAgentModelRow[];
  id: string;
  name: string;
  startedAt?: number;
  timeoutSeconds?: number;
  command?: string;
  output?: string;
  updatedAt?: number;
};

type AgentStateResponse = {
  contextUsage?: ContextUsage | null;
  systemPrompt?: string;
  thinkingLevel?: string;
  isStreaming?: boolean;
  isPromptRunning?: boolean;
  isBashRunning?: boolean;
  activeTools?: ActiveToolProgress[];
  subAgents?: PiSubagent[];
  isCompacting?: boolean;
  contextRecovery?: ContextRecoveryStatus | null;
  extensionStatuses?: ExtensionStatusItem[];
  extensionWidgets?: ExtensionWidgetItem[];
  pendingExtensionUiRequests?: ExtensionUiRequest[];
  queuedMessages?: { steering?: string[]; followUp?: string[] } | null;
};

export interface QueuedMessages {
  steering: string[];
  followUp: string[];
}

function normalizeQueuedMessages(q?: { steering?: string[]; followUp?: string[] } | null): QueuedMessages {
  return { steering: q?.steering ?? [], followUp: q?.followUp ?? [] };
}
const ACTIVE_LEAF_STORAGE_PREFIX = "pi-web:active-leaf:";

type ExtensionUiDialogRequest = Extract<ExtensionUiRequest, { method: "select" | "confirm" | "input" | "editor" }>;
type ExtensionUiCustomRequest = Extract<ExtensionUiRequest, { method: "custom" }>;
export type AgentPhase =
  | { kind: "waiting_model" }
  | { kind: "running_command" }
  | { kind: "running_tools"; tools: ActiveToolProgress[] }
  | null;

function phaseFromAgentState(state: AgentStateResponse): AgentPhase {
  if (state.activeTools?.length) {
    return {
      kind: "running_tools",
      tools: state.activeTools.map((tool) => ({ ...tool })),
    };
  }
  if (state.isStreaming) return { kind: "waiting_model" };
  if (state.isPromptRunning) return { kind: "running_command" };
  return null;
}

export interface CompactResultInfo {
  reason: "manual" | "threshold" | "overflow" | "auto" | string;
  tokensBefore: number;
  estimatedTokensAfter: number;
}

export interface SlashCommandInfo {
  name: string;
  description?: string;
  source: "extension" | "prompt" | "skill";
  sourceInfo?: {
    path: string;
    source: string;
    scope: "user" | "project" | "temporary";
    origin: "package" | "top-level";
    baseDir?: string;
  };
}

export type BuiltinSlashCommandResult =
  | { handled: false }
  | { handled: true; message?: string; error?: string; action?: "openSessionStats" };

export interface UseAgentSessionOptions {
  session: SessionInfo | null;
  newSessionCwd: string | null;
  onAgentEnd?: () => void;
  onSessionCreated?: (session: SessionInfo) => void;
  onSessionForked?: (newSessionId: string) => void;
  modelsRefreshKey?: number;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  onBranchDataChange?: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  onSessionStatsPanelOpen?: () => void;
  setToolPreset?: (preset: "none" | "default" | "full") => void;
}

export type ThinkingLevelOption = "auto" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

const PROGRAMMATIC_SCROLL_IGNORE_MS = 700;
const USER_SCROLL_INTENT_MS = 1200;
const PROMPT_SETTLE_INITIAL_DELAY_MS = 800;
const PROMPT_SETTLE_POLL_MS = 600;
const PROMPT_SETTLE_MAX_MS = 20_000;
const AGENT_STATE_RECONCILE_MS = 15_000;
// Low-frequency poll to catch external (terminal `pi`) edits while a session
// sits idle and visible. Backed by the cheap /meta stat probe, so it only
// triggers a full reload when the file actually changed.
const IDLE_SESSION_POLL_MS = 15_000;
const BASH_STATE_RECONCILE_MS = 1_000;
// History can be hundreds of KB over a remote connection. Keep the shorter
// default timeout for small state and freshness probes.
const SESSION_HISTORY_TIMEOUT_MS = 30_000;

const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " ", "Space", "Spacebar"]);

function createNoticeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractMessageText(message: Partial<AgentMessage>): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      block && typeof block === "object"
        && (block as { type?: string }).type === "text"
        && typeof (block as { text?: unknown }).text === "string"
        ? (block as { text: string }).text
        : "")
    .filter(Boolean)
    .join("\n");
}

function imageSignature(block: unknown): string {
  if (!block || typeof block !== "object" || (block as { type?: unknown }).type !== "image") return "";
  const source = (block as { source?: unknown }).source;
  if (source && typeof source === "object") {
    const src = source as { type?: unknown; media_type?: unknown; data?: unknown; url?: unknown };
    return [
      src.type === "url" ? "url" : "base64",
      typeof src.media_type === "string" ? src.media_type : "",
      typeof src.data === "string" ? src.data : "",
      typeof src.url === "string" ? src.url : "",
    ].join(":");
  }
  const flat = block as { data?: unknown; mimeType?: unknown };
  return [
    "base64",
    typeof flat.mimeType === "string" ? flat.mimeType : "",
    typeof flat.data === "string" ? flat.data : "",
    "",
  ].join(":");
}

function userMessageKey(message: Partial<AgentMessage>): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return JSON.stringify({ text: content, images: [] });
  if (!Array.isArray(content)) return JSON.stringify({ text: "", images: [] });
  return JSON.stringify({
    text: extractMessageText(message),
    images: content.map(imageSignature).filter(Boolean),
  });
}

function readCompactResult(result: unknown, reason: string): CompactResultInfo | null {
  if (!result || typeof result !== "object") return null;
  const r = result as CompactCommandResult;
  if (typeof r.tokensBefore !== "number" || typeof r.estimatedTokensAfter !== "number") return null;
  return { reason, tokensBefore: r.tokensBefore, estimatedTokensAfter: r.estimatedTokensAfter };
}

export interface ChatInputHandle {
  insertText: (text: string) => void;
  insertIfEmpty: (content: string) => void;
  prependText: (text: string) => void;
  addImages: (files: File[]) => void;
}

export interface AttachedImage {
  data: string;
  mimeType: string;
  previewUrl: string;
}

type SelectedModel = { provider: string; modelId: string };
type ModelEntry = ModelListEntry;
type ModelsResponse = {
  models: Record<string, string>;
  modelList?: ModelEntry[];
  defaultModel?: SelectedModel | null;
  thinkingLevels?: Record<string, string[]>;
  thinkingLevelMaps?: Record<string, Record<string, string | null>>;
  modelError?: string;
};

type SlashCommandsResponse = {
  commands?: SlashCommandInfo[];
};

export function useAgentSession(opts: UseAgentSessionOptions) {
  const scope = useWorkspaceScope();
  const { getMemorySessionSnapshot, saveSessionSnapshot, getPersistedSessionSnapshot } = sessionSnapshotCacheFor(scope);
  const { getStoredActiveLeafId, isStoredLeafPinned, rememberActiveLeafId } = agentSessionFor(scope);
  const { readSessionJson } = sessionReadFor(scope);
  const { moveDraft } = draftStoreFor(scope);
  const { fetch, workspaceApi } = scope;
  const { sendAgentCommand } = agentClientFor(scope);
  const { watchStream } = streamHealthFor(scope);

  const {
    session, newSessionCwd, onAgentEnd, onSessionCreated, onSessionForked,
    modelsRefreshKey, onBranchDataChange, onSystemPromptChange, onSessionStatsPanelOpen,
  } = opts;

  const isNew = session === null && newSessionCwd !== null;
  const [initialSnapshot] = useState(() => session?.id ? getMemorySessionSnapshot(session.id) : null);

  const [data, setData] = useState<SessionData | null>((initialSnapshot?.data as SessionData | undefined) ?? null);
  const [loading, setLoading] = useState(!isNew && !initialSnapshot);
  const [error, setError] = useState<string | null>(null);
  const [activeLeafId, setActiveLeafId] = useState<string | null>(initialSnapshot?.activeLeafId ?? null);
  const [messages, setMessages] = useState<AgentMessage[]>(initialSnapshot?.messages ?? []);
  const [entryIds, setEntryIds] = useState<string[]>(initialSnapshot?.entryIds ?? []);
  const [streamState, dispatch] = useReducer(streamReducer, initialSnapshot?.streamState ?? { isStreaming: false, streamingMessage: null });
  const [agentRunning, setAgentRunning] = useState(initialSnapshot?.agentRunning ?? false);
  const [bashRunning, setBashRunning] = useState(false);
  const [pendingBash, setPendingBash] = useState<{ command: string; excludeFromContext: boolean } | null>(null);
  const [modelNames, setModelNames] = useState<Record<string, string>>({});
  const [modelList, setModelList] = useState<ModelEntry[]>([]);
  const lastModelsLoadedAtRef = useRef(0);
  const [modelError, setModelError] = useState<string | null>(null);
  const [modelThinkingLevels, setModelThinkingLevels] = useState<Record<string, string[]>>({});
  const [modelThinkingLevelMaps, setModelThinkingLevelMaps] = useState<Record<string, Record<string, string | null>>>({});
  const [newSessionModel, setNewSessionModel] = useState<SelectedModel | null>(null);
  const [newSessionDefaultModel, setNewSessionDefaultModel] = useState<SelectedModel | null>(null);
  const [toolPreset, setToolPreset] = useState<"none" | "default" | "full">("default");
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevelOption>("auto");
  const [retryInfo, setRetryInfo] = useState<{ attempt: number; maxAttempts: number; errorMessage?: string } | null>(null);
  const contextReadVersionRef = useRef(0);
  const [contextUsage, setContextUsage] = useState<ContextUsage | null>(null);
  const [systemPrompt, setSystemPrompt] = useState<string | null>(null);
  const [forkingEntryId, setForkingEntryId] = useState<string | null>(null);
  const [currentModelOverride, setCurrentModelOverride] = useState<{ provider: string; modelId: string } | null>(null);
  const [pendingModel, setPendingModel] = useState<{ provider: string; modelId: string } | null>(null);
  const [isCompacting, setIsCompacting] = useState(false);
  const [recoveryProgress, setRecoveryProgress] = useState<ContextRecoveryStatus | null>(null);
  const isCompactingRef = useRef(false);
  useEffect(() => { isCompactingRef.current = isCompacting; }, [isCompacting]);
  const [compactError, setCompactError] = useState<string | null>(null);
  const [compactResult, setCompactResult] = useState<CompactResultInfo | null>(null);
  const [agentPhase, setAgentPhase] = useState<AgentPhase>(initialSnapshot?.agentPhase ?? null);
  const [slashCommands, setSlashCommands] = useState<SlashCommandInfo[]>([]);
  const [slashCommandsLoading, setSlashCommandsLoading] = useState(false);
  const [notices, dispatchNotice] = useReducer(noticeReducer, [] as NoticeItem[]);
  const dismissNotice = useCallback((id: string) => dispatchNotice({ type: "remove", id }), []);
  const clearNotices = useCallback(() => dispatchNotice({ type: "clear" }), []);
  const [sessionStatsOverride, setSessionStatsOverride] = useState<SessionStatsInfo | null>(null);
  const [extensionDialog, setExtensionDialog] = useState<ExtensionUiDialogRequest | null>(null);
  const uiEventVersionRef = useRef(0);
  const [extensionCustomUi, setExtensionCustomUi] = useState<ExtensionUiCustomRequest | null>(null);
  const [extensionStatuses, setExtensionStatuses] = useState<ExtensionStatusItem[]>([]);
  const [extensionWidgets, setExtensionWidgets] = useState<ExtensionWidgetItem[]>([]);
  const [subAgents, setSubAgentState] = useState<PiSubagent[]>([]);
  const setSubAgents = useCallback((incoming: unknown) => setSubAgentState((current) => mergePiSubagents(current, incoming)), []);
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessages>({ steering: [], followUp: [] });
  const [hasOlderMessages, setHasOlderMessages] = useState(Boolean(initialSnapshot?.data.context.page?.hasMore));
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false);
  // Set when the most recent "load older messages" attempt failed, so the
  // sentinel's IntersectionObserver stops auto-retrying a request that keeps
  // failing. Cleared on success, or when the sentinel leaves and re-enters
  // view (the user scrolling away and back is treated as a fresh attempt).
  const [loadOlderFailed, setLoadOlderFailed] = useState(false);

  const eventSourceRef = useRef<EventSource | null>(null);
  const eventSourceSessionIdRef = useRef<string | null>(null);
  const eventReconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopWatchRef = useRef<(() => void) | null>(null);
  const hasConnectedRef = useRef(false);
  const lastGlobalRunRef = useRef<{ id: string; running: boolean } | null>(null);
  const sessionIdRef = useRef<string | null>(session?.id ?? null);
  const agentRunningRef = useRef(initialSnapshot?.agentRunning ?? false);
  const bashRunningRef = useRef(false);
  // Never treat a restored browser snapshot as a successful server check.
  const verifiedRevision = useRef<{ modified?: string; size?: number } | null>(null);
  const [delivery, setDelivery] = useDelivery();
  const [syncCheck, setSyncCheck] = useState<{ status: "checking" | "verified" | "failed"; at?: number; ms?: number; reload?: boolean }>({ status: "checking" });
  const renderStart = useRef<{ data: SessionData; at: number } | null>(null);
  useEffect(() => {
    const pending = renderStart.current;
    if (!pending) return;
    renderStart.current = null;
    if (pending.data !== data || document.hidden) return;
    const frame = requestAnimationFrame(() => {
      if (!document.hidden) recordRender(performance.now() - pending.at);
    });
    return () => cancelAnimationFrame(frame);
  }, [data]);
  const sessionLoadRef = useRef<AbortController | null>(null);
  const sessionEventVersionRef = useRef(0);
  const bashRecoveryIdRef = useRef(0);
  const handleAgentEventRef = useRef<((event: AgentEvent) => void) | null>(null);
  const initialScrollDoneRef = useRef(false);
  const lastUserMsgRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollToUserRef = useRef(false);
  const completionScrollAllowedRef = useRef(true);
  const [readingHistory, setReadingHistory] = useState(false);
  const executeBashRef = useRef<(command: string, excludeFromContext: boolean) => Promise<void> | undefined>(undefined);
  const userScrollIntentUntilRef = useRef(0);
  const ignoreProgrammaticScrollUntilRef = useRef(0);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const ensuringNewSessionRef = useRef<Promise<string | null> | null>(null);
  const newSessionPromotedRef = useRef(false);
  const promptRunIdRef = useRef(0);
  const optimisticUserMessageKeyRef = useRef<string | null>(null);
  const contextPageSizeRef = useRef(historyPageSize());
  const activeLeafIdRef = useRef<string | null>(null);
  const thinkingLevelRef = useRef<ThinkingLevelOption>("auto");
  // Bumped on every handleLeafChange/handleThinkingLevelChange call so a
  // failure handler can tell whether it's still the latest in-flight call
  // before rolling back (a stale, slower failure must not undo a newer
  // change that already applied or succeeded).
  const leafChangeSeqRef = useRef(0);
  const thinkingLevelChangeSeqRef = useRef(0);
  const entryIdsRef = useRef<string[]>([]);
  const snapshotRef = useRef<SessionSnapshot | null>(initialSnapshot);

  activeLeafIdRef.current = activeLeafId;
  thinkingLevelRef.current = thinkingLevel;
  entryIdsRef.current = entryIds;
  snapshotRef.current = session?.id && data ? {
    sessionId: session.id,
    updatedAt: Date.now(),
    data,
    messages,
    entryIds,
    activeLeafId,
    streamState,
    agentRunning,
    agentPhase,
  } : null;

  const applySessionSnapshot = useCallback((snapshot: SessionSnapshot) => {
    setData(snapshot.data as SessionData);
    setMessages(snapshot.messages);
    setEntryIds(snapshot.entryIds);
    setActiveLeafId(snapshot.activeLeafId);
    setHasOlderMessages(Boolean(snapshot.data.context.page?.hasMore));
    agentRunningRef.current = snapshot.agentRunning;
    setAgentRunning(snapshot.agentRunning);
    setAgentPhase(snapshot.agentPhase);
    if (snapshot.streamState.streamingMessage) {
      dispatch({ type: "update", message: snapshot.streamState.streamingMessage });
    } else if (snapshot.streamState.isStreaming) {
      dispatch({ type: "start" });
    } else {
      dispatch({ type: "end" });
    }
    verifiedRevision.current = null;
    setSyncCheck({ status: "checking" });
    setLoading(false);
  }, []);

  // Activity reconnects effects when a project becomes visible. Read any
  // background updates before the retained view writes its old state back.
  const suspendedAt = useRef<number | null>(null);
  useEffect(() => {
    if (session?.id && suspendedAt.current !== null) {
      const cached = getMemorySessionSnapshot(session.id);
      if (cached && cached.updatedAt > suspendedAt.current) {
        snapshotRef.current = cached;
        applySessionSnapshot(cached);
      }
    }
    return () => {
      suspendedAt.current = Date.now();
      const snapshot = snapshotRef.current;
      if (snapshot) saveSessionSnapshot(snapshot);
    };
  }, [session?.id, applySessionSnapshot, getMemorySessionSnapshot, saveSessionSnapshot]);

  // Keep a small LRU snapshot hot in memory for instant conversation switches.
  // IndexedDB writes are debounced so streaming tokens do not cause write churn.
  useEffect(() => {
    const snapshot = snapshotRef.current;
    if (snapshot) saveSessionSnapshot(snapshot, { persist: false });
  }, [activeLeafId, agentPhase, agentRunning, data, entryIds, messages, saveSessionSnapshot, streamState]);

  useEffect(() => {
    const snapshot = snapshotRef.current;
    if (!snapshot) return;
    const timer = setTimeout(() => {
      const latest = snapshotRef.current;
      if (latest) saveSessionSnapshot(latest);
    }, agentRunning ? 1200 : 400);
    return () => clearTimeout(timer);
  }, [agentRunning, data, messages, saveSessionSnapshot, streamState]);

  const setToolPresetState = opts.setToolPreset ?? setToolPreset;

  const currentModel = currentModelOverride ?? data?.context.model ?? pendingModel ?? null;
  const displayModel = isNew ? (newSessionModel ?? newSessionDefaultModel) : currentModel;

  const sessionStats = useMemo(() => {
    if (sessionStatsOverride) return sessionStatsOverride;
    const persistedStats = data?.context.stats;
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    let cost = 0;
    let userMessages = 0;
    let assistantMessages = 0;
    let toolResults = 0;
    let toolCalls = 0;
    for (const msg of messages) {
      if (msg.role === "user") userMessages += 1;
      if (msg.role === "toolResult") toolResults += 1;
      if (msg.role !== "assistant") continue;
      assistantMessages += 1;
      const u = (msg as import("@/lib/types").AssistantMessage).usage;
      toolCalls += (msg as import("@/lib/types").AssistantMessage).content.filter((c) => c.type === "toolCall").length;
      if (!u) continue;
      tokens.input += u.input ?? 0;
      tokens.output += u.output ?? 0;
      tokens.cacheRead += u.cacheRead ?? 0;
      tokens.cacheWrite += u.cacheWrite ?? 0;
      cost += u.cost?.total ?? 0;
    }
    tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
    if (tokens.total === 0 && messages.length === 0) return null;
    return {
      sessionFile: data?.filePath || undefined,
      sessionId: sessionIdRef.current ?? session?.id ?? "",
      sessionName: session?.name,
      userMessages: persistedStats?.userMessages ?? userMessages,
      assistantMessages: persistedStats?.assistantMessages ?? assistantMessages,
      toolCalls: persistedStats?.toolCalls ?? toolCalls,
      toolResults: persistedStats?.toolResults ?? toolResults,
      totalMessages: persistedStats?.totalMessages ?? messages.length,
      tokens: persistedStats?.tokens ?? tokens,
      cost: persistedStats?.cost ?? cost,
      ...(contextUsage ? { contextUsage } : {}),
    } satisfies SessionStatsInfo;
  }, [messages, sessionStatsOverride, contextUsage, data?.context.stats, data?.filePath, session?.id, session?.name]);

  const loadSession = useCallback(async (sid: string, showLoading = false, includeState = false, options?: { preferStoredLeaf?: boolean; quiet?: boolean; keepLoaded?: boolean }) => {
    const loadStart = performance.now();
    const contextVersion = contextReadVersionRef.current;
    sessionLoadRef.current?.abort();
    const controller = new AbortController();
    sessionLoadRef.current = controller;
    verifiedRevision.current = null;
    setSyncCheck({ status: "checking" });
    const runId = promptRunIdRef.current;
    const leafVersion = leafChangeSeqRef.current;
    const isCurrent = () => sessionLoadRef.current === controller && !controller.signal.aborted
      && sessionIdRef.current === sid && promptRunIdRef.current === runId && leafChangeSeqRef.current === leafVersion;
    let messagesLoaded = false;
    const uiVersionAtStart = uiEventVersionRef.current;
    const stateVersion = sessionEventVersionRef.current;
    try {
      if (showLoading) setLoading(true);
      type Live = { running: boolean; state?: AgentStateResponse };
      const url = `/api/sessions/${encodeURIComponent(sid)}`;
      const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1" });
      params.set("limit", String(contextPageSizeRef.current));
      // Returning to a retained chat must not drop the older pages it already shows.
      const firstLoadedId = options?.keepLoaded && entryIdsRef.current.length > contextPageSizeRef.current ? entryIdsRef.current[0] : null;
      const anchor = firstLoadedId ?? (!entryIdsRef.current.length ? readingAnchor(scope.workspaceTabStorage, sid) : null);
      if (anchor) params.set("fromEntryId", anchor);
      if (includeState) params.set("includeState", "1");
      if (options?.preferStoredLeaf !== false) {
        const storedLeafId = getStoredActiveLeafId(sid);
        if (storedLeafId) {
          params.set("leafId", storedLeafId);
          if (!isStoredLeafPinned(sid)) params.set("followLeaf", "1");
        }
      }
      const readHistory = () => readSessionJson<SessionData & { agentState?: Live | null }>(
        `${url}?${params}`, controller.signal, SESSION_HISTORY_TIMEOUT_MS,
      );
      const response = await readHistory();
      if (!isCurrent()) return null;
      // Never persist transient UI requests or queued prompts in IndexedDB.
      const { agentState: embedded, ...history } = response;
      let d: SessionData = history;
      let agentState = embedded ?? null;
      // Older servers ignore includeState. Only they need the second request.
      if (includeState && embedded === undefined) {
        agentState = await readSessionJson<Live>(url + "/state", controller.signal).catch((error) => {
          if (!controller.signal.aborted) console.error("Failed to read live session state:", error);
          return null;
        });
        if (!isCurrent()) return null;
        if (sessionAdvancing(agentState) && params.has("leafId")) {
          params.delete("leafId");
          params.delete("followLeaf");
          params.delete("includeState");
          d = await readHistory();
          if (!isCurrent()) return null;
        }
      }
      sessionSnapshotCacheFor(scope).verifiedSession(sid);
      const liveState = agentState?.state;
      const isActivelyAdvancing = sessionAdvancing(agentState);
      // Remember the on-disk signature we just loaded so the focus probe can
      // skip redundant full reloads when nothing changed.
      verifiedRevision.current = { modified: d.modified, size: d.size };
      setSyncCheck({ status: "verified", at: Date.now(), ms: Math.round(performance.now() - loadStart), reload: true });
      if (!document.hidden) renderStart.current = { data: d, at: performance.now() };
      setData(d);
      setActiveLeafId(d.leafId);
      rememberActiveLeafId(sid, d.leafId, isActivelyAdvancing || options?.preferStoredLeaf === false ? "follow" : undefined);
      setMessages(d.context.messages);
      setEntryIds(d.context.entryIds ?? []);
      setHasOlderMessages(Boolean(d.context.page?.hasMore));
      if (contextVersion === contextReadVersionRef.current) setCurrentModelOverride(null);
      setError(null);
      if (d.context.thinkingLevel && d.context.thinkingLevel !== "off") {
        setThinkingLevel(d.context.thinkingLevel as ThinkingLevelOption);
      }

      messagesLoaded = true;
      setLoading(false);
      if (!includeState) return null;
      // A lifecycle event can overtake the state read while history is loading.
      // It owns the newer run flags; do not restore an earlier idle snapshot.
      if (stateVersion !== sessionEventVersionRef.current) return null;

      if (agentState) {
        const running = Boolean(agentState.running && (liveState?.isStreaming || liveState?.isPromptRunning));
        const wasRunning = agentRunningRef.current;
        agentRunningRef.current = running;
        setAgentRunning(running);
        setAgentPhase(running && liveState ? phaseFromAgentState(liveState) : null);
        if (!running) dispatch({ type: "end" });
        else if (!wasRunning) dispatch({ type: "start" });
        bashRunningRef.current = Boolean(liveState?.isBashRunning);
        setBashRunning(bashRunningRef.current);
        if (!bashRunningRef.current) setPendingBash(null);
        isCompactingRef.current = Boolean(liveState?.isCompacting);
        setIsCompacting(isCompactingRef.current);
        setRecoveryProgress(liveState?.contextRecovery ?? null);
        if (liveState?.contextRecovery && liveState.contextRecovery.status !== "failed") setCompactError(null);
      }
      if (liveState) {
        if (liveState.contextRecovery !== undefined) setRecoveryProgress(liveState.contextRecovery);
        if (contextVersion === contextReadVersionRef.current && liveState.contextUsage !== undefined) setContextUsage(liveState.contextUsage ?? null);
        if (liveState.systemPrompt !== undefined) setSystemPrompt(liveState.systemPrompt ?? null);
        if (liveState.thinkingLevel !== undefined) setThinkingLevel((liveState.thinkingLevel as ThinkingLevelOption) ?? "auto");
        if (liveState.extensionStatuses !== undefined) setExtensionStatuses(liveState.extensionStatuses ?? []);
        if (liveState.extensionWidgets !== undefined) setExtensionWidgets(liveState.extensionWidgets ?? []);
        setSubAgents(liveState.subAgents);
        if (liveState.pendingExtensionUiRequests !== undefined && uiEventVersionRef.current === uiVersionAtStart) {
          const dialogs = liveState.pendingExtensionUiRequests.filter((request): request is ExtensionUiDialogRequest =>
            request.method === "select" || request.method === "confirm" || request.method === "input" || request.method === "editor");
          setExtensionDialog(dialogs.pop() ?? null);
          setExtensionCustomUi(liveState.pendingExtensionUiRequests.filter((request): request is ExtensionUiCustomRequest => request.method === "custom" && !request.closed).pop() ?? null);
        }
        if (liveState.queuedMessages !== undefined) setQueuedMessages(normalizeQueuedMessages(liveState.queuedMessages));
      } else if (agentState && !agentState.running) {
        setQueuedMessages({ steering: [], followUp: [] });
      }
      return agentState;
    } catch (e) {
      if (!isCurrent()) return null;
      if (e instanceof Error && e.message === "HTTP 404") {
        snapshotRef.current = null;
        void sessionSnapshotCacheFor(scope).forgetSessionSnapshot(sid, true).catch(() => {});
        setData(null);
        setActiveLeafId(null);
        setMessages([]);
        setSubAgents([]);
        setError(null);
      } else if (!options?.quiet) setError(String(e));
      return null;
    } finally {
      if (sessionLoadRef.current === controller) {
        sessionLoadRef.current = null;
        if (!messagesLoaded) {
          setLoading(false);
          if (!controller.signal.aborted) setSyncCheck({ status: "failed" });
        }
      }
    }
  }, [getStoredActiveLeafId, isStoredLeafPinned, readSessionJson, rememberActiveLeafId, scope, setSubAgents]);

  const addNotice = useCallback((notice: { id?: string; message: string; type?: NoticeType }) => {
    const message = notice.message;
    if (!message.trim()) return;
    dispatchNotice({
      type: "add",
      notice: {
        id: notice.id ?? createNoticeId(),
        message,
        type: notice.type ?? "info",
      },
    });
  }, []);

  const loadContext = useCallback(async (sid: string, leafId: string | null): Promise<boolean> => {
    try {
      const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1" });
      params.set("limit", String(contextPageSizeRef.current));
      if (leafId) params.set("leafId", leafId);
      const url = `/api/sessions/${encodeURIComponent(sid)}/context?${params}`;
      const res = await fetch(url);
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      const d = await res.json() as { context: SessionData["context"] };
      setMessages(d.context.messages);
      setEntryIds(d.context.entryIds ?? []);
      setHasOlderMessages(Boolean(d.context.page?.hasMore));
      setData((current) => current ? { ...current, context: d.context } : current);
      setLoadOlderFailed(false);
      return true;
    } catch (e) {
      console.error("Failed to load context:", e);
      addNotice({ type: "error", message: e instanceof Error ? `Could not load messages: ${e.message}` : "Could not load messages" });
      return false;
    }
  }, [addNotice, fetch]);

  const loadOlderMessages = useCallback(async () => {
    const sid = sessionIdRef.current;
    const beforeEntryId = data?.context.page?.beforeEntryId;
    if (!sid || !beforeEntryId || loadingOlderMessages) return;
    setLoadingOlderMessages(true);
    try {
      const params = new URLSearchParams({
        deferThinking: "1",
        deferMedia: "1",
        limit: String(contextPageSizeRef.current),
        beforeEntryId,
      });
      if (activeLeafIdRef.current) params.set("leafId", activeLeafIdRef.current);
      const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}/context?${params}`);
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      const d = await res.json() as { context: SessionData["context"] };
      if (sessionIdRef.current !== sid) return;

      const existingIds = new Set(entryIdsRef.current);
      const olderMessages: AgentMessage[] = [];
      const olderEntryIds: string[] = [];
      for (let index = 0; index < d.context.entryIds.length; index += 1) {
        const entryId = d.context.entryIds[index];
        if (!entryId || existingIds.has(entryId)) continue;
        olderEntryIds.push(entryId);
        olderMessages.push(d.context.messages[index]);
      }
      if (olderEntryIds.length > 0) {
        setMessages((current) => [...olderMessages, ...current]);
        setEntryIds((current) => [...olderEntryIds, ...current]);
      }
      setHasOlderMessages(Boolean(d.context.page?.hasMore));
      setData((current) => current ? {
        ...current,
        context: {
          ...current.context,
          page: d.context.page,
        },
      } : current);
      setLoadOlderFailed(false);
    } catch (e) {
      console.error("Failed to load older session messages:", e);
      addNotice({ type: "error", message: e instanceof Error ? `Could not load earlier messages: ${e.message}` : "Could not load earlier messages" });
      setLoadOlderFailed(true);
    } finally {
      setLoadingOlderMessages(false);
    }
  }, [data?.context.page?.beforeEntryId, loadingOlderMessages, fetch, addNotice]);

  const loadTools = useCallback(async (sid: string) => {
    try {
      const tools = await sendAgentCommand<ToolEntry[]>(sid, { type: "get_tools" });
      if (tools) {
        const { getPresetFromTools } = await import("@/lib/tool-presets");
        setToolPresetState(getPresetFromTools(tools));
      }
    } catch (e) {
      console.error("Failed to load tools:", e);
    }
  }, [sendAgentCommand, setToolPresetState]);

  const promoteNewSession = useCallback((messageCount = 0, firstMessage = "(no messages)") => {
    const sid = sessionIdRef.current;
    if (!isNew || !newSessionCwd || !sid || newSessionPromotedRef.current) return;
    newSessionPromotedRef.current = true;
    moveDraft(`new:${newSessionCwd}`, sid);
    onSessionCreated?.({
      id: sid,
      path: "",
      cwd: newSessionCwd,
      name: undefined,
      created: new Date().toISOString(),
      modified: new Date().toISOString(),
      messageCount,
      firstMessage,
    });
  }, [isNew, moveDraft, newSessionCwd, onSessionCreated]);

  const ensureNewSession = useCallback(async () => {
    if (sessionIdRef.current) return sessionIdRef.current;
    if (!isNew || !newSessionCwd) return sessionIdRef.current;
    if (ensuringNewSessionRef.current) return ensuringNewSessionRef.current;

    const promise = (async () => {
      const selectedModel = newSessionModel ?? newSessionDefaultModel;
      if (selectedModel) setPendingModel(selectedModel);
      const toolNames = getToolNamesForPreset(toolPreset);
      const res = await fetch("/api/agent/new", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cwd: newSessionCwd,
          type: "ensure_session",
          toolNames,
          ...(selectedModel ? { provider: selectedModel.provider, modelId: selectedModel.modelId } : {}),
          ...(thinkingLevel !== "auto" ? { thinkingLevel } : {}),
        }),
      });
      if (!res.ok) {
        const failure = await res.json().catch(() => ({}));
        reportMemoryRefusal(failure);
        throw new Error(failure.error || `HTTP ${res.status}`);
      }
      const result = await res.json() as { sessionId: string };
      const realId = result.sessionId;
      sessionIdRef.current = realId;
      return realId;
    })();

    ensuringNewSessionRef.current = promise;
    try {
      return await promise;
    } finally {
      ensuringNewSessionRef.current = null;
    }
  }, [isNew, newSessionCwd, newSessionModel, newSessionDefaultModel, toolPreset, fetch, thinkingLevel]);

  const loadSlashCommands = useCallback(async () => {
    const sid = sessionIdRef.current ?? await ensureNewSession();
    if (!sid) {
      setSlashCommands([]);
      return [] as SlashCommandInfo[];
    }
    setSlashCommandsLoading(true);
    try {
      const data = await sendAgentCommand<SlashCommandsResponse>(sid, { type: "get_commands" });
      const commands = data?.commands ?? [];
      setSlashCommands(commands);
      return commands;
    } catch (e) {
      console.error("Failed to load slash commands:", e);
      setSlashCommands([]);
      return [] as SlashCommandInfo[];
    } finally {
      setSlashCommandsLoading(false);
    }
  }, [ensureNewSession, sendAgentCommand]);

  const connectEvents = useCallback((sid: string, force = false) => {
    if (eventReconnectTimerRef.current) {
      clearTimeout(eventReconnectTimerRef.current);
      eventReconnectTimerRef.current = null;
    }
    if (!force && eventSourceRef.current && eventSourceSessionIdRef.current === sid
      && eventSourceRef.current.readyState !== EventSource.CLOSED) return;
    stopWatchRef.current?.();
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
    const es = new EventSource(workspaceApi(`/api/agent/${encodeURIComponent(sid)}/events`));
    eventSourceRef.current = es;
    eventSourceSessionIdRef.current = sid;

    stopWatchRef.current = watchStream(es, () => {
      if (eventSourceRef.current !== es || sessionIdRef.current !== sid) return;
      setSyncCheck({ status: "failed" });
      connectEvents(sid, true);
    });
    es.onmessage = (e) => {
      if (eventSourceRef.current !== es) return;
      try {
        const event = JSON.parse(e.data) as AgentEvent;
        if (event.type === "connected") {
          // This SSE has no event replay. Reconnecting only restores future
          // deltas; read history to fill messages missed during disconnection.
          if (hasConnectedRef.current && !sessionLoadRef.current) {
            void loadSession(sid, false, true, { quiet: true, keepLoaded: true });
          }
          hasConnectedRef.current = true;
          return;
        }
        if (event.type === "session_closed") {
          // The server released this idle session. Close instead of letting
          // EventSource auto-reconnect (which would restart it immediately).
          stopWatchRef.current?.();
          es.close();
          uiEventVersionRef.current += 1;
          setExtensionDialog(null);
          setExtensionCustomUi(null);
          if (eventSourceRef.current === es) {
            eventSourceRef.current = null;
            eventSourceSessionIdRef.current = null;
          }
          handleAgentEventRef.current?.(event);
          return;
        }
        handleAgentEventRef.current?.(event);
      } catch {
        // ignore
      }
    };
    es.onerror = () => {
      if (eventSourceRef.current !== es) return;
      if (es.readyState === EventSource.CLOSED) {
        stopWatchRef.current?.();
        // A failed stream must not delay or cancel a prompt already accepted
        // by the server. Reconcile from disk while retrying the stream.
        if (eventSourceRef.current === es && agentRunningRef.current) {
          eventSourceRef.current = null;
          eventSourceSessionIdRef.current = null;
          eventReconnectTimerRef.current = setTimeout(() => {
            eventReconnectTimerRef.current = null;
            if (sessionIdRef.current === sid && agentRunningRef.current) connectEvents(sid);
          }, 1000);
        }
      }
      // Recoverable errors (CONNECTING) use EventSource's own retry.
    };
  }, [loadSession, watchStream, workspaceApi]);

  const ensureEventsConnected = useCallback((sid: string) => {
    connectEvents(sid);
  }, [connectEvents]);

  useWorkspaceStatusMessages((message) => {
    const sid = sessionIdRef.current;
    if (!sid || message.type !== "running" || !Array.isArray(message.runningSessionIds)) return;
    const running = message.runningSessionIds.includes(sid);
    const previous = lastGlobalRunRef.current;
    lastGlobalRunRef.current = { id: sid, running };
    if (!previous || previous.id !== sid || previous.running === running
      || sessionLoadRef.current || optimisticUserMessageKeyRef.current) return;
    if (running === (agentRunningRef.current || bashRunningRef.current || isCompactingRef.current)) return;
    // An idle reader may have missed agent_start (or its idle runtime was
    // released). Global run transitions are hints to repair the selected view.
    if (running) connectEvents(sid, true);
    void loadSession(sid, false, true, { quiet: true, keepLoaded: true });
  });

  const respondToExtensionUi = useCallback(async (
    request: ExtensionUiDialogRequest,
    response: { value: string } | { confirmed: boolean } | { cancelled: true },
  ) => {
    const sid = sessionIdRef.current;
    const uiVersion = ++uiEventVersionRef.current;
    setExtensionDialog((current) => current?.id === request.id ? null : current);
    if (!sid) return "No active session";
    try {
      await sendAgentCommand(sid, {
        type: "extension_ui_response",
        id: request.id,
        ...response,
      });
      return null;
    } catch (e) {
      console.error("Failed to send extension UI response:", e);
      if (sessionIdRef.current === sid && uiEventVersionRef.current === uiVersion) setExtensionDialog(request);
      addNotice({ type: "error", message: e instanceof Error ? `Could not answer: ${e.message}` : "Could not answer the question" });
      return e instanceof Error ? e.message : "Could not answer the question";
    }
  }, [addNotice, sendAgentCommand]);

  const sendExtensionCustomInput = useCallback(async (request: ExtensionUiCustomRequest, data: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, {
        type: "extension_ui_input",
        id: request.id,
        data,
      });
    } catch (e) {
      console.error("Failed to send extension custom UI input:", e);
    }
  }, [sendAgentCommand]);

  const handleExtensionUiRequest = useCallback((request: ExtensionUiRequest) => {
    switch (request.method) {
      case "select":
      case "confirm":
      case "input":
      case "editor":
        setExtensionDialog(request);
        break;
      case "notify": {
        addNotice({
          id: request.id,
          message: request.message,
          type: request.notifyType ?? "info",
        });
        break;
      }
      case "setStatus":
        setExtensionStatuses((prev) => {
          const rest = prev.filter((item) => item.key !== request.statusKey);
          return request.statusText ? [...rest, { key: request.statusKey, text: request.statusText }] : rest;
        });
        break;
      case "setWidget":
        setExtensionWidgets((prev) => {
          const rest = prev.filter((item) => item.key !== request.widgetKey);
          return request.widgetLines
            ? [...rest, {
                key: request.widgetKey,
                lines: request.widgetLines,
                placement: request.widgetPlacement ?? "aboveEditor",
              }]
            : rest;
        });
        break;
      case "setTitle":
        if (request.title) document.title = request.title;
        break;
      case "set_editor_text":
        opts.chatInputRef?.current?.insertText(request.text);
        break;
      case "custom":
        setExtensionCustomUi((current) => {
          if (request.closed) return current?.id === request.id ? null : current;
          return request;
        });
        break;
    }
  }, [addNotice, opts.chatInputRef]);

  const finishPromptWithoutStream = useCallback(async (sid: string | null = sessionIdRef.current, runId?: number) => {
    // Bail out before loadSession too: a stale finish for a previous run
    // must not overwrite the messages of the run currently streaming.
    if (runId !== undefined && promptRunIdRef.current !== runId) return;
    try {
      if (sid) await loadSession(sid, false, false, { preferStoredLeaf: false });
    } finally {
      if (runId !== undefined && promptRunIdRef.current !== runId) return;
      optimisticUserMessageKeyRef.current = null;
      if (!agentRunningRef.current) return;
      agentRunningRef.current = false;
      setAgentRunning(false);
      setAgentPhase(null);
      setRetryInfo(null);
      dispatch({ type: "end" });
      onAgentEnd?.();
    }
  }, [loadSession, onAgentEnd]);

  const waitForPromptSettlement = useCallback(async (sid: string, runId?: number) => {
    await delay(PROMPT_SETTLE_INITIAL_DELAY_MS);
    const startedAt = Date.now();

    while (agentRunningRef.current && Date.now() - startedAt < PROMPT_SETTLE_MAX_MS) {
      if (runId !== undefined && promptRunIdRef.current !== runId) return;
      try {
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
        if (res.ok) {
          const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
          const state = data.state;
          if (!data.running || !state || (!state.isStreaming && !state.isPromptRunning && !state.isCompacting)) {
            await finishPromptWithoutStream(sid, runId);
            return;
          }
        }
      } catch {
        // SSE remains the primary completion path.
      }
      await delay(PROMPT_SETTLE_POLL_MS);
    }
  }, [fetch, finishPromptWithoutStream]);

  const waitForBashSettlement = useCallback(async (sid: string) => {
    const recoveryId = bashRecoveryIdRef.current + 1;
    bashRecoveryIdRef.current = recoveryId;

    while (
      bashRunningRef.current
      && bashRecoveryIdRef.current === recoveryId
      && sessionIdRef.current === sid
    ) {
      await delay(BASH_STATE_RECONCILE_MS);
      try {
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
        if (!res.ok) continue;
        const data = await res.json() as { state?: AgentStateResponse };
        if (data.state?.isBashRunning) continue;

        await loadSession(sid);
        if (bashRecoveryIdRef.current !== recoveryId || sessionIdRef.current !== sid) return;
        bashRunningRef.current = false;
        setBashRunning(false);
        setPendingBash(null);
        return;
      } catch {
        // Keep polling while the page is mounted; network recovery is transparent.
      }
    }
  }, [fetch, loadSession]);

  // Reconcile client streaming state with the server. When SSE events are
  // missed (network drop, mobile tab backgrounded, half-open connection),
  // agent_end never arrives and the UI stays in streaming state forever.
  // If the server reports idle while we still think it's running, finish
  // through the same path as prompt_done.
  const reconcileAgentState = useCallback(async (sid: string) => {
    if (!agentRunningRef.current && !isCompactingRef.current) return;
    const runId = promptRunIdRef.current;
    const contextVersion = contextReadVersionRef.current;
    try {
      const data = await readSessionJson<{ running?: boolean; state?: AgentStateResponse }>(`/api/agent/${encodeURIComponent(sid)}`);
      // A slow response can straddle a run boundary (previous run finished
      // and the user already started the next one while this request was in
      // flight) — everything in it is stale, drop it.
      if (sessionIdRef.current !== sid || promptRunIdRef.current !== runId) return;
      const state = data.state;
      // Mirror compaction state unconditionally: a missed compaction_end
      // would otherwise leave the "Stop compaction" UI stuck. No state
      // (wrapper destroyed) means nothing is compacting.
      setIsCompacting(state?.isCompacting ?? false);
      isCompactingRef.current = state?.isCompacting ?? false;
      setRecoveryProgress(state?.contextRecovery ?? null);
      if (state?.contextRecovery && state.contextRecovery.status !== "failed") setCompactError(null);
      setQueuedMessages(normalizeQueuedMessages(state?.queuedMessages));
      if (state) setAgentPhase(phaseFromAgentState(state));
      if (state?.subAgents !== undefined) setSubAgents(state.subAgents);
      const busy = data.running && state
        && (state.isStreaming || state.isPromptRunning || state.isCompacting);
      if (busy || !agentRunningRef.current) return;
      if (state) {
        if (contextVersion === contextReadVersionRef.current && state.contextUsage !== undefined) setContextUsage(state.contextUsage ?? null);
        if (state.systemPrompt !== undefined) setSystemPrompt(state.systemPrompt ?? null);
        if (state.extensionStatuses !== undefined) setExtensionStatuses(state.extensionStatuses ?? []);
        if (state.extensionWidgets !== undefined) setExtensionWidgets(state.extensionWidgets ?? []);
      }
      await finishPromptWithoutStream(sid, runId);
    } catch {
      // Network still down — the next poll / visibility / online tick retries.
    }
  }, [finishPromptWithoutStream, readSessionJson, setSubAgents]);

  // Recovery net for missed SSE events: while the agent is running, verify
  // against the server periodically and whenever the tab returns to the
  // foreground or the network comes back.
  useEffect(() => {
    if (!agentRunning && !isCompacting) return;
    const reconcile = () => {
      // Read the ref on every tick: for brand-new sessions the id is
      // assigned only after ensure_session returns.
      const sid = sessionIdRef.current;
      if (sid) {
        if (!eventSourceRef.current || eventSourceRef.current.readyState === EventSource.CLOSED) connectEvents(sid);
        void reconcileAgentState(sid);
      }
    };
    const interval = setInterval(reconcile, AGENT_STATE_RECONCILE_MS);
    return () => {
      clearInterval(interval);
    };
  }, [agentRunning, isCompacting, connectEvents, reconcileAgentState]);

  // The same session can be edited from the terminal `pi` while it sits idle in
  // the browser. There is no cross-process live channel, so when the tab
  // regains focus we reload the session from disk (its current tip) to pick up
  // any entries appended externally. Guarded to idle only: never clobber an
  // active run's optimistic/streaming state. Skipped while a run is active
  // because the reconcile loop above already keeps that case fresh.
  useEffect(() => {
    if (agentRunning) return;
    let cancelled = false;
    let inFlight = false;
    const refreshFromDisk = async () => {
      if (inFlight || sessionLoadRef.current || agentRunningRef.current || bashRunningRef.current) return;
      const sid = sessionIdRef.current;
      if (!sid) return;
      inFlight = true;
      const revision = verifiedRevision.current;
      try {
        // Cheap freshness probe first: a single stat(), no parse. Only pay for
        // a full context reload (+ full message re-render) when the file
        // actually changed on disk since we last loaded it.
        const probeStart = performance.now();
        const meta = await readSessionJson<{ modified?: string; size?: number }>(`/api/sessions/${encodeURIComponent(sid)}/meta`);
        if (sessionIdRef.current !== sid) return;
        if (agentRunningRef.current || bashRunningRef.current) return;
        if (cancelled || sessionLoadRef.current || revision !== verifiedRevision.current) return;
        if (sameRevision(meta, revision)) {
          setSyncCheck({ status: "verified", at: Date.now(), ms: Math.round(performance.now() - probeStart) });
          return;
        }
        await loadSession(sid, false, true, { quiet: true, keepLoaded: true });
      } catch {
        if (!cancelled && !sessionLoadRef.current && revision === verifiedRevision.current) setSyncCheck({ status: "failed" });
      } finally {
        inFlight = false;
      }
    };
    // Low-frequency safety net: even without a focus change, poll the cheap
    // meta probe while the tab is visible so an idle session still catches up
    // to external edits. The probe only triggers a full reload when the file
    // actually changed, so this stays cheap.
    const poll = () => {
      if (document.visibilityState === "visible") void refreshFromDisk();
    };
    const interval = setInterval(poll, IDLE_SESSION_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [agentRunning, loadSession, readSessionJson]);

  // Resume is independent of our cached running flag: another device may
  // have started or finished this session while this browser was suspended.
  useEffect(() => subscribePageResume(() => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    if (eventSourceRef.current) connectEvents(sid, true);
    const wasBashRunning = bashRunningRef.current;
    void loadSession(sid, false, true, { quiet: true, keepLoaded: true }).then((state) => {
      if (sessionIdRef.current !== sid || !state) return;
      if (state.running) connectEvents(sid);
      if (!wasBashRunning && state.state?.isBashRunning) void waitForBashSettlement(sid);
    });
  }), [connectEvents, loadSession, waitForBashSettlement]);

  useEffect(() => {
    agentRunningRef.current = agentRunning;
  }, [agentRunning]);

  const handleAgentEvent = useCallback((event: AgentEvent) => {
    if (["agent_start", "agent_end", "session_closed", "subagents_changed", "compaction_start", "compaction_end", "auto_compaction_start", "auto_compaction_end"].includes(event.type)) {
      sessionEventVersionRef.current += 1;
    }
    switch (event.type) {
      case "subagents_changed":
        setSubAgents(event.agents);
        break;
      case "session_closed":
        // Destruction is authoritative even if the final run event was lost.
        // Clear locally before reloading history: a slow/failed read must not
        // leave Thinking visible or reconnect and revive the released session.
        agentRunningRef.current = false;
        bashRunningRef.current = false;
        bashRecoveryIdRef.current += 1;
        setAgentRunning(false);
        setBashRunning(false);
        setPendingBash(null);
        setIsCompacting(false);
        isCompactingRef.current = false;
        setRecoveryProgress(null);
        setAgentPhase(null);
        setRetryInfo(null);
        setQueuedMessages({ steering: [], followUp: [] });
        dispatch({ type: "end" });
        // This idle wrapper was already in sync. Re-parsing history on every
        // open device would immediately rebuild the cache we just released.
        if (sessionIdRef.current && event.reason !== "memory_pressure") {
          // Quiet: this refresh is background housekeeping, so a failed read keeps the visible chat instead of replacing it with an error.
          void loadSession(sessionIdRef.current, false, false, { preferStoredLeaf: false, quiet: true });
        }
        break;
      case "agent_start":
        agentRunningRef.current = true;
        setAgentRunning(true);
        setAgentPhase({ kind: "waiting_model" });
        dispatch({ type: "start" });
        break;
      case "agent_end":
        // A late agent_end can arrive over SSE after reconcileAgentState
        // already finished this run — don't re-trigger completion.
        if (!agentRunningRef.current) break;
        agentRunningRef.current = false;
        setAgentRunning(false);
        setAgentPhase(null);
        setRetryInfo(null);
        dispatch({ type: "end" });
        if (sessionIdRef.current) {
          loadSession(sessionIdRef.current, false, false, { preferStoredLeaf: false });
          const contextVersion = contextReadVersionRef.current;
          fetch(`/api/agent/${encodeURIComponent(sessionIdRef.current)}`)
            .then((r) => r.json())
            .then((d: { state?: AgentStateResponse }) => {
              if (contextVersion === contextReadVersionRef.current && d.state?.contextUsage !== undefined) setContextUsage(d.state.contextUsage ?? null);
              if (d.state?.systemPrompt !== undefined) setSystemPrompt(d.state.systemPrompt ?? null);
              if (d.state?.extensionStatuses !== undefined) setExtensionStatuses(d.state.extensionStatuses ?? []);
              if (d.state?.extensionWidgets !== undefined) setExtensionWidgets(d.state.extensionWidgets ?? []);
              // Aborted turns can leave messages queued in pi (delivered with the
              // next turn); dead wrapper (no state) means the queue is gone.
              setQueuedMessages(normalizeQueuedMessages(d.state?.queuedMessages));
            })
            .catch(() => {});
        }
        onAgentEnd?.();
        break;
      case "prompt_done":
        if (!agentRunningRef.current) break;
        void finishPromptWithoutStream(sessionIdRef.current);
        break;
      case "session_refresh":
        // Oversized SSE payloads are deliberately replaced with a hint.
        // The file/state routes restore messages and pending questions.
        if (sessionIdRef.current) void loadSession(sessionIdRef.current, false, true, { preferStoredLeaf: false });
        break;
      case "prompt_error":
        addNotice({ type: "error", message: (event.errorMessage as string | undefined) ?? "Command failed" });
        break;
      case "extension_error":
        addNotice({
          type: "error",
          message: (event.error as string | undefined) ?? "Extension command failed",
        });
        break;
      case "message_start":
      case "message_update": {
        // Ignore streaming events arriving after this run already finished
        // (e.g. SSE data buffered while the tab was frozen, flushed after
        // reconcile) — they would resurrect a ghost streaming bubble.
        if (!agentRunningRef.current || isCompactingRef.current) break;
        const msg = event.message as Partial<AgentMessage> | undefined;
        if (msg?.role === "user") {
          break;
        }
        if (msg) {
          dispatch({ type: "update", message: normalizeToolCalls(msg as AgentMessage) });
        }
        setAgentPhase(null);
        break;
      }
      case "message_end": {
        // Same late-event guard: after reconcile finished this run,
        // loadSession already loaded this message from the session file —
        // appending it again would duplicate it.
        if (!agentRunningRef.current) break;
        const completed = event.message as AgentMessage | undefined;
        if (completed && completed.role === "user") {
          // Delivered steering/follow-up messages surface here as user
          // messages. The run's initial prompt also emits one, but handleSend
          // already appended it optimistically. Consume only the still-adjacent
          // optimistic bubble; later same-text queue deliveries must render.
          const delivered = normalizeToolCalls(completed);
          const deliveredKey = userMessageKey(delivered);
          const optimisticKey = optimisticUserMessageKeyRef.current;
          optimisticUserMessageKeyRef.current = null;
          setMessages((prev) => {
            const last = prev[prev.length - 1];
            if (optimisticKey && last?.role === "user" && userMessageKey(last) === optimisticKey) {
              return optimisticKey === deliveredKey
                ? prev
                : [...prev.slice(0, -1), delivered];
            }
            return [...prev, delivered];
          });
        } else if (completed) {
          setMessages((prev) => [...prev, normalizeToolCalls(completed)]);
        }
        dispatch({ type: "reset" });
        setAgentPhase({ kind: "waiting_model" });
        if (sessionLoadRef.current && sessionIdRef.current) {
          // A completed live message overtook an HTTP history response.
          // Supersede that read so it cannot erase the message just appended.
          void loadSession(sessionIdRef.current, false, true, { quiet: true });
        }
        break;
      }
      case "tool_execution_start": {
        const id = event.toolCallId as string;
        const name = event.toolName as string;
        const args = event.args;
        const command = readActiveToolCommand(name, args);
        const subAgents = piSubAgentModels(name, args);
        const timeout = args && typeof args === "object"
          ? (args as { timeout?: unknown }).timeout
          : undefined;
        setAgentPhase((prev) => {
          const tools = prev?.kind === "running_tools" ? [...prev.tools] : [];
          if (!tools.some((t) => t.id === id)) {
            tools.push({
              id,
              name,
              startedAt: Date.now(),
              ...(typeof timeout === "number" ? { timeoutSeconds: timeout } : {}),
              ...(command ? { command } : {}),
              ...(subAgents.length ? { subAgents } : {}),
            });
          }
          return { kind: "running_tools", tools };
        });
        break;
      }
      case "tool_execution_update": {
        const id = event.toolCallId as string;
        const output = readActiveToolOutput(event.partialResult);
        setAgentPhase((prev) => {
          if (prev?.kind !== "running_tools") return prev;
          let changed = false;
          const tools = prev.tools.map((tool) => {
              if (tool.id !== id) return tool;
              const subAgents = piSubAgentModelUpdate(tool.name, event.partialResult);
              if (output === undefined && !subAgents) return tool;
              changed = true;
              return { ...tool, ...(output !== undefined ? { output } : {}), ...(subAgents ? { subAgents } : {}), updatedAt: Date.now() };
            });
          return changed ? { kind: "running_tools", tools } : prev;
        });
        break;
      }
      case "tool_execution_end": {
        const id = event.toolCallId as string;
        setAgentPhase((prev) => {
          if (prev?.kind !== "running_tools") return prev;
          const tools = prev.tools.filter((t) => t.id !== id);
          if (tools.length === 0) return { kind: "waiting_model" };
          return { kind: "running_tools", tools };
        });
        break;
      }
      case "queue_update":
        setQueuedMessages({
          steering: [...((event.steering as string[] | undefined) ?? [])],
          followUp: [...((event.followUp as string[] | undefined) ?? [])],
        });
        break;
      case "auto_retry_start":
        setRetryInfo({ attempt: event.attempt as number, maxAttempts: event.maxAttempts as number, errorMessage: event.errorMessage as string | undefined });
        break;
      case "auto_retry_end":
        setRetryInfo(null);
        break;
      case "auto_compaction_start":
      case "compaction_start":
        isCompactingRef.current = true;
        setIsCompacting(true);
        setRecoveryProgress(null);
        dispatch({ type: "end" });
        setCompactError(null);
        setCompactResult(null);
        break;
      case "auto_compaction_end":
      case "compaction_end":
        isCompactingRef.current = false;
        setIsCompacting(false);
        if (event.errorMessage) {
          setCompactError(event.errorMessage as string);
          setCompactResult(null);
        } else if (!event.aborted) {
          setCompactResult(readCompactResult(event.result, (event.reason as string | undefined) ?? "auto"));
          if (sessionIdRef.current) loadSession(sessionIdRef.current);
        }
        break;
      case "context_recovery": {
        const progress = event.progress as ContextRecoveryStatus;
        if (!progress || typeof progress.status !== "string") break;
        const compacting = typeof event.isCompacting === "boolean" ? event.isCompacting : progress.status === "running";
        isCompactingRef.current = compacting;
        setIsCompacting(compacting);
        setRecoveryProgress(progress);
        if (progress.status === "failed") setCompactError(progress.error ?? "Context compaction failed; no error detail was reported");
        else setCompactError(null);
        break;
      }
      case "extension_ui_request":
        uiEventVersionRef.current += 1;
        handleExtensionUiRequest(event as ExtensionUiRequest);
        break;
      case "extension_ui_closed":
        uiEventVersionRef.current += 1;
        setExtensionDialog((current) => current?.id === event.id ? null : current);
        break;
      case "extension_ui_state": {
        uiEventVersionRef.current += 1;
        const requests = Array.isArray(event.requests) ? event.requests as ExtensionUiRequest[] : [];
        const dialogs = requests.filter((request): request is ExtensionUiDialogRequest =>
          request.method === "select" || request.method === "confirm" || request.method === "input" || request.method === "editor");
        setExtensionDialog(dialogs.pop() ?? null);
        setExtensionCustomUi(requests.filter((request): request is ExtensionUiCustomRequest => request.method === "custom" && !request.closed).pop() ?? null);
        break;
      }
    }
  }, [addNotice, fetch, finishPromptWithoutStream, handleExtensionUiRequest, loadSession, onAgentEnd, setSubAgents]);
  handleAgentEventRef.current = handleAgentEvent;

  const handleSend = useCallback(async (message: string, images?: AttachedImage[], resumeToken?: string) => {
    const trimmedMessage = message.trim();
    if (!trimmedMessage && !images?.length) return;
    if (agentRunningRef.current || bashRunningRef.current) return;
    const isSlashCommandPrompt = !images?.length && trimmedMessage.startsWith("/");

    const isBashCommand = !images?.length && trimmedMessage.startsWith("!");
    if (isBashCommand) {
      const isExcluded = trimmedMessage.startsWith("!!");
      const bashCmd = (isExcluded ? trimmedMessage.slice(2) : trimmedMessage.slice(1)).trim();
      if (!bashCmd) return;
      await executeBashRef.current?.(bashCmd, isExcluded);
      return;
    }

    setDelivery("Sending…");
    const promptRunId = promptRunIdRef.current + 1;

    const imageBlocks = images?.map((img) => ({ type: "image" as const, source: { type: "base64" as const, media_type: img.mimeType, data: img.data } }));
    const userMsg: AgentMessage = {
      role: "user",
      content: imageBlocks?.length
        ? [...(message.trim() ? [{ type: "text" as const, text: message }] : []), ...imageBlocks]
        : message,
      timestamp: Date.now(),
    };
    setMessages((prev) => [...prev, userMsg]);
    optimisticUserMessageKeyRef.current = userMessageKey(userMsg);
    promptRunIdRef.current = promptRunId;
    agentRunningRef.current = true;
    setAgentRunning(true);
    setAgentPhase(isSlashCommandPrompt ? { kind: "running_command" } : { kind: "waiting_model" });
    dispatch({ type: "start" });
    pendingScrollToUserRef.current = true;
    completionScrollAllowedRef.current = true;
    setReadingHistory(false);

    const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));

    try {
      let sentSessionId: string | null = null;
      let streamWasUnavailable = false;
      if (isNew && newSessionCwd) {
        const selectedModel = newSessionModel;
        const existingSid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
        const sid = existingSid ?? await ensureNewSession();

        if (sid) {
          sentSessionId = sid;
          if (selectedModel) {
            setPendingModel(selectedModel);
            if (existingSid) {
              await sendAgentCommand(sid, { type: "set_model", provider: selectedModel.provider, modelId: selectedModel.modelId });
            }
          }
          ensureEventsConnected(sid);
          streamWasUnavailable = eventSourceRef.current?.readyState !== EventSource.OPEN;
          await sendAgentCommand(sid, {
            type: "prompt",
            message,
            ...(piImages?.length ? { images: piImages } : {}),
          });
          // The remembered leaf describes the branch before this prompt. The
          // active run now advances beyond it, so future remounts must restore
          // the session's current tip instead of that stale anchor.
          rememberActiveLeafId(sid, null);
          promoteNewSession(1, message);
        }
      } else if (session) {
        sentSessionId = session.id;
        ensureEventsConnected(session.id);
        streamWasUnavailable = eventSourceRef.current?.readyState !== EventSource.OPEN;
        await sendAgentCommand(session.id, {
          type: "prompt", resumeToken,
          message,
          ...(piImages?.length ? { images: piImages } : {}),
        });
        rememberActiveLeafId(session.id, null);
      }
      if (!sentSessionId) throw new Error("No active session");
      if (promptRunIdRef.current === promptRunId) setDelivery("Accepted");
      if ((isSlashCommandPrompt || streamWasUnavailable) && sentSessionId) {
        void waitForPromptSettlement(sentSessionId, promptRunId);
      }
    } catch (e) {
      console.error("Failed to send message:", e);
      const optimisticKey = optimisticUserMessageKeyRef.current;
      if (optimisticKey) {
        setMessages((prev) => {
          const last = prev[prev.length - 1];
          return last?.role === "user" && userMessageKey(last) === optimisticKey
            ? prev.slice(0, -1)
            : prev;
        });
      }
      addNotice({ type: "error", message: e instanceof Error ? e.message : "Could not send message" });
      setDelivery(e instanceof TypeError || e instanceof SyntaxError ? "Unconfirmed" : "Not sent");
      optimisticUserMessageKeyRef.current = null;
      agentRunningRef.current = false;
      setAgentRunning(false);
      setAgentPhase(null);
      dispatch({ type: "end" });
      return false;
    }
    return true;
  }, [setDelivery, isNew, newSessionCwd, session, newSessionModel, ensureNewSession, ensureEventsConnected, sendAgentCommand, rememberActiveLeafId, promoteNewSession, waitForPromptSettlement, addNotice]);

  const executeBash = useCallback(async (command: string, excludeFromContext: boolean) => {
    if (agentRunningRef.current || bashRunningRef.current) return;
    const inputText = `${excludeFromContext ? "!!" : "!"}${command}`;
    bashRunningRef.current = true;
    setPendingBash({ command, excludeFromContext });
    setBashRunning(true);
    try {
      const sid = sessionIdRef.current ?? session?.id ?? await ensureNewSession();
      if (!sid) throw new Error("Unable to create a session for the shell command");
      await sendAgentCommand(sid, {
        type: "bash",
        command,
        excludeFromContext,
      });
      await loadSession(sid);
      promoteNewSession(1, inputText);
    } catch (e) {
      console.error("Failed to execute shell command:", e);
      addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      opts.chatInputRef?.current?.insertIfEmpty(inputText);
    } finally {
      bashRunningRef.current = false;
      setPendingBash(null);
      setBashRunning(false);
    }
  }, [addNotice, ensureNewSession, loadSession, opts.chatInputRef, promoteNewSession, sendAgentCommand, session?.id]);
  executeBashRef.current = executeBash;

  const handleAbort = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    if (bashRunningRef.current) {
      try {
        await sendAgentCommand(sid, { type: "abort_bash" });
      } catch (e) {
        console.error("Failed to abort bash:", e);
        addNotice({ type: "error", message: e instanceof Error ? `Could not stop the shell command: ${e.message}` : "Could not stop the shell command" });
      }
      return;
    }
    try {
      await sendAgentCommand(sid, { type: "abort" });
    } catch (e) {
      console.error("Failed to abort:", e);
      addNotice({ type: "error", message: e instanceof Error ? `Could not stop the agent: ${e.message}` : "Could not stop the agent" });
    }
  }, [addNotice, sendAgentCommand]);

  const forkInFlightRef = useRef(false);
  const handleFork = useCallback(async (entryId: string, fromCurrent = false) => {
    if (bashRunningRef.current) return;
    const sid = sessionIdRef.current;
    if (!sid || forkInFlightRef.current) return;
    forkInFlightRef.current = true;
    setForkingEntryId(entryId);
    try {
      const result = await sendAgentCommand<{ cancelled?: boolean; newSessionId?: string }>(sid, {
        type: fromCurrent ? "fork_current" : "fork",
        ...(!fromCurrent ? { entryId } : { leafId: activeLeafIdRef.current }),
      });
      const { cancelled, newSessionId } = result ?? {};
      if (!cancelled && newSessionId) {
        onSessionForked?.(newSessionId);
      }
    } catch (e) {
      console.error("Fork failed:", e);
      addNotice({ type: "error", message: e instanceof Error ? `Could not create a new session: ${e.message}` : "Could not create a new session" });
    } finally {
      forkInFlightRef.current = false;
      setForkingEntryId(null);
    }
  }, [sendAgentCommand, onSessionForked, addNotice]);

  const handleForkCurrent = useCallback(() => handleFork("current", true), [handleFork]);

  // Returns whether the branch switch actually took effect, so callers that
  // chain further actions onto it (e.g. Regenerate's resend) can bail out
  // instead of silently acting on the old branch. Existing callers (Edit from
  // here) are free to ignore the result — they still fire this without
  // awaiting it, so their own behavior is unchanged.
  const handleNavigate = useCallback(async (entryId: string): Promise<boolean> => {
    if (bashRunningRef.current) return false;
    const sid = sessionIdRef.current;
    if (!sid) return false;
    try {
      await sendAgentCommand(sid, { type: "navigate_tree", targetId: entryId });
    } catch (e) {
      console.error("Failed to switch branch:", e);
      addNotice({ type: "error", message: e instanceof Error ? `Could not switch branch: ${e.message}` : "Could not switch branch" });
      return false;
    }
    leafChangeSeqRef.current += 1;
    setActiveLeafId(entryId);
    rememberActiveLeafId(sid, entryId, "pinned");
    return await loadContext(sid, entryId);
  }, [rememberActiveLeafId, loadContext, sendAgentCommand, addNotice]);

  const handleLeafChange = useCallback(async (leafId: string | null) => {
    if (bashRunningRef.current) return;
    // Only the most recently started call is allowed to roll back on failure;
    // otherwise a slow, stale failure could clobber a newer branch switch that
    // already succeeded.
    const seq = ++leafChangeSeqRef.current;
    const previousLeafId = activeLeafIdRef.current;
    setActiveLeafId(leafId);
    const sid = sessionIdRef.current;
    if (!sid) return;
    const previousLeafMode = isStoredLeafPinned(sid) ? "pinned" : "follow";
    rememberActiveLeafId(sid, leafId, "pinned");
    const loaded = await loadContext(sid, leafId);
    if (!loaded) {
      if (leafChangeSeqRef.current !== seq) return;
      setActiveLeafId(previousLeafId);
      rememberActiveLeafId(sid, previousLeafId, previousLeafMode);
      await loadContext(sid, previousLeafId);
      return;
    }
    if (leafId) {
      try {
        await sendAgentCommand(sid, { type: "navigate_tree", targetId: leafId });
      } catch (e) {
        console.error("Failed to switch branch:", e);
        addNotice({ type: "error", message: e instanceof Error ? `Could not switch branch: ${e.message}` : "Could not switch branch" });
        if (leafChangeSeqRef.current !== seq) return;
        setActiveLeafId(previousLeafId);
        rememberActiveLeafId(sid, previousLeafId, previousLeafMode);
        await loadContext(sid, previousLeafId);
      }
    }
  }, [isStoredLeafPinned, rememberActiveLeafId, loadContext, sendAgentCommand, addNotice]);

  const modelChangeSeqRef = useRef(0);
  const handleModelChange = useCallback(async (provider: string, modelId: string) => {
    const sequence = ++modelChangeSeqRef.current;
    const modelLabel = `${provider}/${modelId}`;
    if (isNew) {
      setNewSessionModel({ provider, modelId });
      setPendingModel({ provider, modelId });
    }
    const sid = sessionIdRef.current ?? (isNew ? await ensuringNewSessionRef.current : null);
    if (!sid) return;
    const current = () => sessionIdRef.current === sid && modelChangeSeqRef.current === sequence;
    try {
      const result = await sendAgentCommand<{ contextUsage?: ContextUsage | null }>(sid, { type: "set_model", provider, modelId });
      if (!current()) return;
      contextReadVersionRef.current += 1;
      setCurrentModelOverride({ provider, modelId });
      // Never keep the previous model's measurement under the new model name.
      const usage = result?.contextUsage;
      setContextUsage(usage?.model?.provider === provider && usage.model.modelId === modelId ? usage : null);
      if (usage === undefined) {
        // Compatibility with a server updated while a browser was open.
        void readSessionJson<{ state?: AgentStateResponse }>(`/api/sessions/${encodeURIComponent(sid)}/state`).then((body) => {
          const refreshed = body.state?.contextUsage;
          if (current() && refreshed?.model?.provider === provider && refreshed.model.modelId === modelId) setContextUsage(refreshed);
        }).catch(() => { /* The model switch succeeded; a meter read may retry later. */ });
      }
    } catch (e) {
      if (!current()) return;
      if (isNew) setPendingModel(null);
      const detail = e instanceof Error ? e.message : String(e);
      console.error("Failed to set model:", e);
      addNotice({ type: "error", message: `Could not switch to ${modelLabel}: ${detail}` });
    }
  }, [addNotice, isNew, readSessionJson, sendAgentCommand]);

  const handleCompact = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid || isCompacting) return;
    setIsCompacting(true);
    setRecoveryProgress(null);
    setCompactError(null);
    setCompactResult(null);
    try {
      const result = await sendAgentCommand<CompactCommandResult>(sid, { type: "compact" });
      setCompactResult(readCompactResult(result, "manual"));
      await loadSession(sid, true);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      setCompactError(error === "Context recovery cancelled; original history was preserved" ? null : error);
      setCompactResult(null);
    } finally {
      setIsCompacting(false);
    }
  }, [isCompacting, loadSession, sendAgentCommand]);

  const loadModels = useCallback(async (signal?: AbortSignal) => {
    const modelCwd = newSessionCwd ?? session?.cwd ?? "";
    const modelsUrl = modelCwd ? `/api/models?cwd=${encodeURIComponent(modelCwd)}` : "/api/models";
    const res = await fetch(modelsUrl, signal ? { signal } : undefined);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = await res.json() as ModelsResponse;
    lastModelsLoadedAtRef.current = Date.now();
    setModelNames(d.models);
    setModelError(d.modelError ?? null);
    setModelThinkingLevels(d.thinkingLevels ?? {});
    setModelThinkingLevelMaps(d.thinkingLevelMaps ?? {});
    const nextModelList = d.modelList ?? [];
    setModelList(nextModelList);
    if (isNew) {
      const match = d.defaultModel
        ? nextModelList.find((m) => m.id === d.defaultModel?.modelId && m.provider === d.defaultModel?.provider)
        : undefined;
      const displayModel = match ?? nextModelList[0];
      setNewSessionDefaultModel(displayModel ? { provider: displayModel.provider, modelId: displayModel.id } : null);
    }
  }, [fetch, isNew, newSessionCwd, session?.cwd]);

  const handleBuiltinSlashCommand = useCallback(async (text: string): Promise<BuiltinSlashCommandResult> => {
    if (!text.startsWith("/")) return { handled: false };
    const match = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
    if (!match) return { handled: false };

    const [, commandName, rawArgs = ""] = match;
    const args = rawArgs.trim();
    const sid = sessionIdRef.current ?? await ensureNewSession();
    const complete = (result: BuiltinSlashCommandResult): BuiltinSlashCommandResult => {
      if (!result.handled) return result;
      if (result.error) {
        addNotice({ type: "error", message: result.error });
      } else if (result.action !== "openSessionStats") {
        addNotice({ type: "success", message: result.message ?? "Command completed" });
      }
      return result;
    };

    try {
      switch (commandName) {
        case "compact": {
          if (!sid || isCompacting) return complete({ handled: true, error: "No active session to compact" });
          setIsCompacting(true);
          setCompactError(null);
          setCompactResult(null);
          const result = await sendAgentCommand<CompactCommandResult>(sid, {
            type: "compact",
            ...(args ? { customInstructions: args } : {}),
          });
          setCompactResult(readCompactResult(result, "manual"));
          if (await loadSession(sid, true)) promoteNewSession();
          return complete({ handled: true, message: "Compacted context" });
        }

        case "reload": {
          if (!sid) return complete({ handled: true, error: "No active session to reload" });
          await sendAgentCommand(sid, { type: "reload" });
          await Promise.all([
            loadSession(sid, false, true),
            loadTools(sid),
            loadSlashCommands(),
            loadModels(),
          ]);
          return complete({ handled: true, message: "Reloaded session resources" });
        }

        case "name": {
          if (!sid) return complete({ handled: true, error: "No active session to name" });
          if (!args) return complete({ handled: true, error: "Usage: /name <name>" });
          await sendAgentCommand(sid, { type: "set_session_name", name: args });
          if (await loadSession(sid)) promoteNewSession();
          return complete({ handled: true, message: `Session renamed to ${args}` });
        }

        case "session": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          const stats = await sendAgentCommand<SessionStatsInfo>(sid, { type: "get_session_stats" });
          if (stats) {
            setSessionStatsOverride(stats);
          }
          onSessionStatsPanelOpen?.();
          return complete({ handled: true, action: "openSessionStats" });
        }

        case "copy": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          const data = await sendAgentCommand<LastAssistantTextResponse>(sid, { type: "get_last_assistant_text" });
          const textToCopy = data?.text ?? "";
          if (!textToCopy) return complete({ handled: true, error: "No assistant message to copy" });
          await navigator.clipboard.writeText(textToCopy);
          return complete({ handled: true, message: "Copied last assistant message" });
        }

        default:
          return { handled: false };
      }
    } catch (e) {
      return complete({ handled: true, error: e instanceof Error ? e.message : String(e) });
    } finally {
      if (commandName === "compact") setIsCompacting(false);
    }
  }, [ensureNewSession, addNotice, isCompacting, sendAgentCommand, loadSession, promoteNewSession, loadTools, loadSlashCommands, loadModels, onSessionStatsPanelOpen]);

  // Queued (undelivered) messages live in the queue panel only; the chat gets
  // the real user message when pi delivers it (user message_end event). An
  // optimistic chat bubble here would duplicate the queue panel and turn into
  // a ghost message if the queue is recalled.
  const handleSteer = useCallback(async (message: string, images?: AttachedImage[]): Promise<string | null> => {
    const sid = sessionIdRef.current;
    if (!sid) return "No active session";
    const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
    try {
      await sendAgentCommand(sid, {
        type: "steer",
        message,
        ...(piImages?.length ? { images: piImages } : {}),
      });
      return null;
    } catch (e) {
      console.error("Failed to steer:", e);
      return e instanceof Error ? e.message : String(e);
    }
  }, [sendAgentCommand]);

  const handlePromptWithStreamingBehavior = useCallback(async (
    message: string,
    behavior: "steer" | "followUp",
    images?: AttachedImage[],
  ): Promise<string | null> => {
    const sid = sessionIdRef.current;
    if (!sid) return "No active session";
    const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
    try {
      await sendAgentCommand(sid, {
        type: "prompt",
        message,
        streamingBehavior: behavior,
        ...(piImages?.length ? { images: piImages } : {}),
      });
      return null;
    } catch (e) {
      console.error("Failed to queue prompt:", e);
      return e instanceof Error ? e.message : String(e);
    }
  }, [sendAgentCommand]);

  const handleFollowUp = useCallback(async (message: string, images?: AttachedImage[]): Promise<string | null> => {
    const sid = sessionIdRef.current;
    if (!sid) return "No active session";
    const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
    try {
      await sendAgentCommand(sid, {
        type: "follow_up",
        message,
        ...(piImages?.length ? { images: piImages } : {}),
      });
      return null;
    } catch (e) {
      console.error("Failed to follow up:", e);
      return e instanceof Error ? e.message : String(e);
    }
  }, [sendAgentCommand]);

  const handleAbortCompaction = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "abort_compaction" });
    } catch (e) {
      console.error("Failed to abort compaction:", e);
    }
  }, [sendAgentCommand]);

  const handleRecallQueue = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      const result = await sendAgentCommand<{ steering?: string[]; followUp?: string[] }>(sid, { type: "clear_queue" });
      // clearQueue also emits an empty queue_update, but that only reaches us
      // while SSE is connected — clear locally so idle recalls update the UI.
      setQueuedMessages({ steering: [], followUp: [] });
      const texts = [...(result?.steering ?? []), ...(result?.followUp ?? [])];
      if (texts.length > 0) {
        opts.chatInputRef?.current?.prependText(texts.join("\n\n"));
      }
    } catch (e) {
      console.error("Failed to recall queued messages:", e);
      addNotice({ type: "error", message: "Failed to recall queued messages" });
    }
  }, [sendAgentCommand, opts.chatInputRef, addNotice]);

  const handleThinkingLevelChange = useCallback(async (level: ThinkingLevelOption) => {
    // Only the most recently started call is allowed to roll back on failure;
    // otherwise a slow, stale failure could clobber a newer level change that
    // already succeeded.
    const seq = ++thinkingLevelChangeSeqRef.current;
    const previousLevel = thinkingLevelRef.current;
    setThinkingLevel(level);
    if (level === "auto") return; // "auto" leaves pi's current setting untouched
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "set_thinking_level", level });
      if (thinkingLevelChangeSeqRef.current === seq && sessionIdRef.current === sid && agentRunningRef.current) {
        addNotice({ type: "info", message: `Reasoning level set to ${level}. It applies to the next model request; the current request continues with its existing setting.` });
      }
    } catch (e) {
      console.error("Failed to set thinking level:", e);
      addNotice({ type: "error", message: e instanceof Error ? `Could not change the reasoning level: ${e.message}` : "Could not change the reasoning level" });
      if (thinkingLevelChangeSeqRef.current !== seq) return;
      setThinkingLevel(previousLevel);
    }
  }, [addNotice, sendAgentCommand]);

  const handleToolPresetChange = useCallback(async (preset: "none" | "default" | "full") => {
    const toolNames = getToolNamesForPreset(preset);
    setToolPresetState(preset);
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "set_tools", toolNames });
    } catch (e) {
      console.error("Failed to set tools:", e);
    }
  }, [sendAgentCommand, setToolPresetState]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    ignoreProgrammaticScrollUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_IGNORE_MS;
    completionScrollAllowedRef.current = true;
    setReadingHistory(false);
    messagesEndRef.current?.scrollIntoView({ behavior });
  }, []);

  const showLatestMessages = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    // A suspended phone can retain an apparently open but silent SSE socket.
    if (eventSourceRef.current) connectEvents(sid, true);
    const state = await loadSession(sid, false, true, { preferStoredLeaf: false, keepLoaded: true });
    if (sessionIdRef.current !== sid || !verifiedRevision.current) return;
    if (state?.running || eventSourceRef.current?.readyState === EventSource.CLOSED) connectEvents(sid);
    requestAnimationFrame(() => scrollToBottom("instant"));
  }, [connectEvents, loadSession, scrollToBottom]);

  const scrollUserMsgToTop = useCallback(() => {
    const container = scrollContainerRef.current;
    const el = lastUserMsgRef.current;
    if (!container || !el) return;
    const elAbsTop = el.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
    ignoreProgrammaticScrollUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_IGNORE_MS;
    container.scrollTo({ top: elAbsTop - 16, behavior: "smooth" });
  }, []);

  const markUserScrollIntent = useCallback((event: Event) => {
    if (event instanceof KeyboardEvent) {
      if (!SCROLL_KEYS.has(event.key)) return;
      if (event.target instanceof Element && event.target.closest("input, textarea, [contenteditable='true']")) return;
    }
    if (event.type === "wheel" || event.type === "touchmove") ignoreProgrammaticScrollUntilRef.current = 0;
    userScrollIntentUntilRef.current = Date.now() + USER_SCROLL_INTENT_MS;
  }, []);

  const handleScrollPositionChange = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container || Date.now() < ignoreProgrammaticScrollUntilRef.current) return;
    if (Date.now() > userScrollIntentUntilRef.current) return;
    // A second device can finish a turn while this one reads earlier messages.
    const nearEnd = container.scrollHeight - container.scrollTop - container.clientHeight <= 48;
    if (nearEnd === completionScrollAllowedRef.current) return;
    completionScrollAllowedRef.current = nearEnd;
    setReadingHistory(!nearEnd);
  }, []);

  const restoreSession = useCallback(async (sid: string, showLoading: boolean) => {
    const agentState = await loadSession(sid, showLoading, true, { keepLoaded: true });
    if (sessionIdRef.current !== sid) return;
    if (agentState?.running) {
      void loadTools(sid);
      if (agentState.state?.isStreaming || agentState.state?.isPromptRunning) {
        connectEvents(sid);
        if (!agentState.state.isStreaming && agentState.state.isPromptRunning) {
          void waitForPromptSettlement(sid);
        }
      }
      if (agentState.state?.isBashRunning) void waitForBashSettlement(sid);
    }
  }, [connectEvents, loadSession, loadTools, waitForBashSettlement, waitForPromptSettlement]);

  const refreshSession = useCallback(() => {
    const sid = sessionIdRef.current;
    if (sid) void restoreSession(sid, !snapshotRef.current);
  }, [restoreSession]);

  // Load session on mount
  useEffect(() => {
    let cancelled = false;
    if (session) {
      sessionIdRef.current = session.id;
      // Keep the selected session subscribed even while idle: extensions can
      // ask a question outside a model run, and a second device must see it.
      connectEvents(session.id);
      void (async () => {
        let restoredSnapshot = snapshotRef.current;
        if (!restoredSnapshot) {
          restoredSnapshot = await getPersistedSessionSnapshot(session.id);
          if (cancelled) return;
          if (restoredSnapshot) {
            applySessionSnapshot(restoredSnapshot);
          }
        }

        await restoreSession(session.id, !restoredSnapshot);
      })();
    }
    return () => {
      cancelled = true;
      sessionLoadRef.current?.abort();
      sessionIdRef.current = null;
      bashRecoveryIdRef.current += 1;
      if (eventReconnectTimerRef.current) clearTimeout(eventReconnectTimerRef.current);
      eventReconnectTimerRef.current = null;
      stopWatchRef.current?.();
      eventSourceRef.current?.close();
      eventSourceRef.current = null;
      eventSourceSessionIdRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    onSystemPromptChange?.(systemPrompt);
  }, [systemPrompt, onSystemPromptChange]);

  useEffect(() => {
    if (!onBranchDataChange) return;
    onBranchDataChange(data?.tree ?? [], activeLeafId, handleLeafChange);
  }, [data?.tree, activeLeafId, handleLeafChange, onBranchDataChange]);

  useEffect(() => {
    window.addEventListener("keydown", markUserScrollIntent);
    window.addEventListener("pointerdown", markUserScrollIntent, { passive: true });
    return () => {
      window.removeEventListener("keydown", markUserScrollIntent);
      window.removeEventListener("pointerdown", markUserScrollIntent);
    };
  }, [markUserScrollIntent]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    container.addEventListener("wheel", markUserScrollIntent, { passive: true });
    container.addEventListener("touchstart", markUserScrollIntent, { passive: true });
    container.addEventListener("touchmove", markUserScrollIntent, { passive: true });
    container.addEventListener("scroll", handleScrollPositionChange, { passive: true });
    return () => {
      container.removeEventListener("wheel", markUserScrollIntent);
      container.removeEventListener("touchstart", markUserScrollIntent);
      container.removeEventListener("touchmove", markUserScrollIntent);
      container.removeEventListener("scroll", handleScrollPositionChange);
    };
  }, [messages.length, loading, handleScrollPositionChange, markUserScrollIntent]);

  // The initial API response is capped at 500 messages. Page further only
  // for the saved anchor, and stop if the user navigates or the cursor stalls.
  const [restoreId, setRestoreId] = useState(() => session?.id ? readingAnchor(scope.workspaceTabStorage, session.id) : null);
  const cursors = useRef(new Set<string>());
  const restoring = !!restoreId && !entryIds.includes(restoreId) && hasOlderMessages && !loadOlderFailed;
  useEffect(() => {
    if (!restoreId || loading || loadingOlderMessages || !messages.length) return;
    const cursor = data?.context.page?.beforeEntryId;
    if (!restoring || !cursor || cursors.current.has(cursor) || cursors.current.size >= 10) {
      setRestoreId(null);
      return;
    }
    cursors.current.add(cursor);
    void loadOlderMessages();
  }, [restoreId, restoring, loading, loadingOlderMessages, messages.length, data, loadOlderMessages]);
  useEffect(() => {
    if (!restoring) return;
    const stop = () => setRestoreId(null);
    const events = new AbortController();
    for (const event of ["wheel", "touchstart", "keydown", "pointerdown"]) {
      window.addEventListener(event, stop, { passive: true, signal: events.signal });
    }
    return () => events.abort();
  }, [restoring]);
  useReadingPosition(scrollContainerRef, session?.id, messages.length > 0 && !loading && !restoring, completionScrollAllowedRef, setReadingHistory, initialScrollDoneRef);
  // A retained chat reruns this effect when it is shown again. Only new
  // messages or a finished run may move a reader who scrolled up.
  const lastScrollInputRef = useRef({ count: 0, running: false });
  useEffect(() => {
    const last = lastScrollInputRef.current;
    const changed = last.count !== messages.length || last.running !== agentRunning;
    lastScrollInputRef.current = { count: messages.length, running: agentRunning };
    if (messages.length > 0) {
      if (pendingScrollToUserRef.current) {
        pendingScrollToUserRef.current = false;
        initialScrollDoneRef.current = true;
        scrollUserMsgToTop();
      } else if (!initialScrollDoneRef.current) {
        initialScrollDoneRef.current = true;
        scrollToBottom("instant");
      } else if (changed && !agentRunningRef.current && completionScrollAllowedRef.current) {
        scrollToBottom("smooth");
      }
    }
  }, [messages.length, agentRunning, scrollToBottom, scrollUserMsgToTop]);

  // Load model list
  useEffect(() => {
    const controller = new AbortController();
    loadModels(controller.signal).catch((e) => {
      if (e instanceof DOMException && e.name === "AbortError") return;
    });
    return () => controller.abort();
  }, [loadModels, modelsRefreshKey]);

  // A tab left open should discover new provider models without a page reload.
  useEffect(() => {
    const refreshIfVisible = () => {
      if (document.visibilityState !== "visible" || Date.now() - lastModelsLoadedAtRef.current < 5 * 60_000) return;
      loadModels().catch(() => {});
    };
    const timer = window.setInterval(refreshIfVisible, 5 * 60_000);
    document.addEventListener("visibilitychange", refreshIfVisible);
    window.addEventListener("focus", refreshIfVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshIfVisible);
      window.removeEventListener("focus", refreshIfVisible);
    };
  }, [loadModels]);

  // Keep the failure inspectable; transient notices retain their five-second timeout.
  // Showing a retained chat again must not repeat a notice already given.
  const notifiedCompactErrorRef = useRef<string | null>(null);
  useEffect(() => {
    if (notifiedCompactErrorRef.current === compactError) return;
    notifiedCompactErrorRef.current = compactError;
    if (!compactError) return;
    addNotice({ type: "error", message: compactError });
  }, [compactError, addNotice]);

  useEffect(() => {
    if (!compactResult) return;
    const t = setTimeout(() => setCompactResult(null), 6000);
    return () => clearTimeout(t);
  }, [compactResult]);

  useEffect(() => {
    setSessionStatsOverride(null);
  }, [messages.length, contextUsage?.tokens, contextUsage?.percent, contextUsage?.contextWindow]);

  return {
    // State
    data, syncCheck, delivery, loading, error, activeLeafId, messages, entryIds, streamState,
    hasOlderMessages, loadingOlderMessages, loadOlderFailed, setLoadOlderFailed,
    agentRunning, modelNames, modelList, modelError, modelThinkingLevels, modelThinkingLevelMaps, newSessionModel, toolPreset, thinkingLevel,
    retryInfo, contextUsage, systemPrompt, forkingEntryId,
    isCompacting, recoveryProgress, compactError, compactResult, currentModel, displayModel, sessionStats,
    slashCommands, slashCommandsLoading, queuedMessages,
    notices, dismissNotice, clearNotices, extensionDialog, extensionCustomUi, extensionStatuses, extensionWidgets, subAgents, setSubAgents, respondToExtensionUi, sendExtensionCustomInput,
    isAutoModelSelection: isNew && newSessionModel === null,
    agentPhase,
    isNew,
    // Refs
    sessionIdRef, eventSourceRef, messagesEndRef, scrollContainerRef,
    lastUserMsgRef, pendingScrollToUserRef, initialScrollDoneRef,
    // Actions
    handleSend, handleAbort, handleFork, handleForkCurrent, handleNavigate, handleModelChange,
    handleCompact, handleSteer, handleFollowUp, handlePromptWithStreamingBehavior, handleAbortCompaction,
    handleRecallQueue, showLatestMessages, refreshSession, readingHistory, scrollToBottom,
    handleBuiltinSlashCommand,
    handleToolPresetChange, handleThinkingLevelChange, loadTools, loadSlashCommands, loadOlderMessages, setActiveLeafId, setData, setMessages,
    dispatch, setAgentRunning, setForkingEntryId,
    bashRunning, pendingBash,
    // Subscriptions
    handleAgentEventRef,
  };
}

const agentSessionFor = workspaceService(scope => {
  const { workspaceStorage } = scope;
  function getStoredActiveLeafId(sessionId: string): string | null {
    if (typeof window === "undefined") return null;
    try {
      return workspaceStorage.getItem(`${ACTIVE_LEAF_STORAGE_PREFIX}${sessionId}`);
    } catch {
      return null;
    }
  }

  function isStoredLeafPinned(sessionId: string): boolean {
    try { return workspaceStorage.getItem(`${ACTIVE_LEAF_STORAGE_PREFIX}mode:${sessionId}`) === "pinned"; }
    catch { return false; }
  }

  function rememberActiveLeafId(sessionId: string, leafId: string | null, mode?: "pinned" | "follow"): void {
    if (typeof window === "undefined") return;
    try {
      const key = `${ACTIVE_LEAF_STORAGE_PREFIX}${sessionId}`;
      if (leafId) workspaceStorage.setItem(key, leafId);
      else { workspaceStorage.removeItem(key); workspaceStorage.removeItem(`${ACTIVE_LEAF_STORAGE_PREFIX}mode:${sessionId}`); }
      if (leafId && mode) workspaceStorage.setItem(`${ACTIVE_LEAF_STORAGE_PREFIX}mode:${sessionId}`, mode);
    } catch {
      // Ignore storage quota / privacy-mode errors.
    }
  }

  return { getStoredActiveLeafId, isStoredLeafPinned, rememberActiveLeafId };
});
