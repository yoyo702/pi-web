"use client";

import { RefreshCw } from "lucide-react";
import type { ContextUsage } from "@/lib/context-usage";
import { formatRunDuration } from "@/lib/run-duration";
import { registerAbortHandler } from "@/hooks/useKeyboardShortcuts";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { AgentMessage, AssistantContentBlock, AssistantMessage, BashExecutionMessage, CustomMessage, ExtensionUiRequest, ImageContent, SessionInfo, SessionTreeNode, TextContent, ToolResultMessage, UserMessage } from "@/lib/types";
import { normalizeCustomPanelLines, parseAnsiLine } from "@/lib/ansi";
import { asBracketedPaste, toTerminalKeyData } from "@/lib/terminal-input";
import { countToolCallBlocks, getDisplayableAssistantBlocks, splitFinalAssistantBlocks } from "@/lib/message-display";
import { MessageView } from "./MessageView";
import { SubAgentModels } from "./SubAgentModel";
import { DevTaskCard } from "@/components/DevTaskCard";
import { ChatDock } from "@/components/ChatDock";
import type { DevTaskRoleModel } from "@/lib/dev-tasks-types";
import { PiSubAgents } from "./PiSubAgents";
import { currentPiSubAgentModels } from "@/lib/sub-agent-model";
import { TurnChanges } from "./TurnChanges";
import { collectTurnChanges } from "@/lib/turn-changes";
import { useHubEmbed } from "@/hooks/useHubEmbed";
import { DeliveryStatus } from "@/components/ChatSync";
import { ChatInput, type ChatInputHandle } from "./ChatInput";
import { ChatMinimap, useMessageRefs } from "./ChatMinimap";
import { useWorkspaceActions } from "./workspace/WorkspaceActions";
import { useAgentSession, type ActiveToolProgress, type AgentPhase, type AttachedImage } from "@/hooks/useAgentSession";
import { NoticeShelf } from "./NoticeShelf";
import { CopyTextButton } from "./CopyTextButton";
import { PiReplyNotice } from "./ReplyReminder";
import { CompactionFailure } from "./CompactionFailure";
import { useAudio } from "@/hooks/useAudio";
import { useDragDrop } from "@/hooks/useDragDrop";
import { useCoarsePointer, useIsMobile } from "@/hooks/useIsMobile";
import { useNow } from "@/hooks/useNow";
import type { SessionStatsInfo } from "@/lib/pi-types";
import {
  captureScrollDistance,
  restoreScrollTop,
} from "@/lib/chat-lazy-load";
import { ProductBrand } from "./ProductBrand";
import { isComposingKeyEvent } from "@/lib/keyboard";
import { contextCompactionLabel } from "@/lib/context-recovery-status";
import { getSessionDisplayTitle } from "@/lib/session-list";
import { ExtensionDialog, type ExtensionDialogRequest } from "./ExtensionDialog";

interface Props {
  active?: boolean;
  session: SessionInfo | null;
  newSessionCwd: string | null;
  onAgentEnd?: () => void;
  onSessionCreated?: (session: SessionInfo) => void;
  onSessionForked?: (newSessionId: string) => void;
  modelsRefreshKey?: number;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  onBranchDataChange?: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  onSessionStatsChange?: (stats: SessionStatsInfo | null) => void;
  onSessionStatsPanelOpen?: () => void;
  onRevealSession?: () => void;
  onContextUsageChange?: (usage: ContextUsage | null) => void;
}

function phaseLabel(phase: AgentPhase): string {
  if (phase?.kind === "running_tools") {
    const names = phase.tools.map((t) => t.name);
    if (names.length === 0) return "Running tool...";
    if (names.length === 1) return `Running ${names[0]}...`;
    if (names.length <= 3) return `Running ${names.join(", ")}...`;
    return `Running ${names.slice(0, 2).join(", ")} (+${names.length - 2})...`;
  }
  if (phase?.kind === "waiting_model") return "Waiting for model...";
  if (phase?.kind === "running_command") return "Running command...";
  return "Waiting for model...";
}

function RunningToolsStatus({ tools }: { tools: ActiveToolProgress[] }) {
  const now = useNow();

  return (
    <div className="my-2 space-y-2" aria-live="polite">
      {tools.map((tool) => {
        const startedAt = tool.startedAt ?? now;
        const elapsedMs = Math.max(0, now - startedAt);
        const timeoutMs = typeof tool.timeoutSeconds === "number" ? tool.timeoutSeconds * 1000 : null;
        const remainingMs = timeoutMs === null ? null : Math.max(0, timeoutMs - elapsedMs);
        const idleMs = tool.updatedAt ? Math.max(0, now - tool.updatedAt) : elapsedMs;

        return (
          <div key={tool.id} className="overflow-hidden rounded-md border border-border bg-tool-bg text-[12px]">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-3 py-2 text-text-muted">
              <span className="h-2 w-2 animate-pulse rounded-full bg-accent" />
              <span className="font-medium text-text">Running {tool.name}</span>
              <span>Elapsed {formatRunDuration(elapsedMs)}</span>
              {remainingMs !== null && (
                <span className={remainingMs === 0 ? "text-accent" : ""}>
                  {remainingMs === 0
                    ? "Timeout reached"
                    : `Timeout in ${formatRunDuration(remainingMs)}`}
                </span>
              )}
            </div>
            {tool.command && (
              <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-words border-b border-border px-3 py-2 font-mono text-text">
                <span className="select-none text-text-dim">$ </span>{tool.command}
              </pre>
            )}
            <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words px-3 py-2 font-mono text-text-muted">
              {tool.output || "Waiting for output…"}
            </pre>
            <div className="border-t border-border px-3 py-1.5 text-[11px] text-text-dim">
              {tool.output
                ? `Last output ${formatRunDuration(idleMs)} ago`
                : `No output for ${formatRunDuration(idleMs)}`}
            </div>
          </div>
        );
      })}
    </div>
  );
}

const CHAT_MINIMAP_WIDTH = 36;
const CHAT_COLUMN_PADDING = 16;
const CHAT_INPUT_RIGHT_PADDING = CHAT_COLUMN_PADDING + CHAT_MINIMAP_WIDTH;
const COMPOSITION_END_ENTER_GRACE_MS = 150;

// Extensions can continue after a completed answer without a new user prompt.
// Each answer closes its own process group. Keep intermediate retry errors
// folded, but always surface a terminal failure, even with empty content.
export function turnAnswerIndices(messages: AgentMessage[], userIdx: number, endIdx: number): number[] {
  const answers: number[] = [];
  let lastAssistant = -1;
  let lastError = -1;
  for (let idx = userIdx + 1; idx < endIdx; idx++) {
    const message = messages[idx];
    if (message.role !== "assistant") continue;
    lastAssistant = idx;
    if (message.errorMessage) lastError = idx;
    if (message.stopReason === "toolUse") continue;
    if (finalAssistantParts(message).answerMessage?.content.some((block) =>
      block.type === "image" || (block.type === "text" && block.text.trim().length > 0)
    )) answers.push(idx);
  }
  if (lastError > (answers.at(-1) ?? -1)) answers.push(lastError);
  if (!answers.length && lastAssistant !== -1) answers.push(lastAssistant);
  return answers;
}

// Stable per-message React key across "load earlier" prepends.
//
// `entryIds` is always a prefix that lines up 1:1 with the front of
// `messages`: `entryIds[i]` is only ever set for messages already persisted
// to the session file. A message at `idx >= entryIds.length` is still
// in-flight for the active turn — the optimistic user bubble appended by
// `handleSend`, or an assistant/tool message appended on `message_end` —
// and has no entry id until the next `agent_end` resync replaces both arrays
// together (see `hooks/useAgentSession.ts`). Crucially, `loadOlderMessages`
// prepends older entries to `messages` and `entryIds` in lockstep (same
// count, same position), so for a pending message `idx - entryIds.length`
// is unchanged by a prepend even though `idx` itself shifts. Keying on that
// offset (instead of the raw index) keeps a pending message's key — and any
// expanded Thinking/ToolCall/Process-details state under it — stable across
// a "load earlier" prepend that happens mid-turn.
export function stableMessageKey(idx: number, entryIds: string[]): string {
  const entryId = entryIds[idx];
  if (entryId) return entryId;
  return `pending-${idx - entryIds.length}`;
}

function getUserInputText(message: AgentMessage): string | null {
  if (message.role !== "user") return null;
  if (typeof message.content === "string") {
    const text = message.content.trim();
    return text.length > 0 ? text : null;
  }
  const text = message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
  return text.length > 0 ? text : null;
}

function countToolCalls(messages: AgentMessage[], indices: number[]): number {
  let count = 0;
  for (const idx of indices) {
    const msg = messages[idx];
    if (msg?.role !== "assistant") continue;
    count += countToolCallBlocks(getDisplayableAssistantBlocks(msg as AssistantMessage));
  }
  return count;
}

function hasDisplayableProcessMessage(message: AgentMessage): boolean {
  if (message.role === "assistant") {
    return getDisplayableAssistantBlocks(message as AssistantMessage).length > 0;
  }
  return message.role === "custom";
}

// A user message normally anchors a turn (user prompt → process → final
// answer), and the process messages in between get folded into a collapsed
// ProcessDetailsGroup. When compaction fires mid-turn, pi drops the original
// user prompt and inserts a compaction summary (role "custom", customType
// "compaction") in its place; the agent then keeps producing tool calls and a
// final answer with no user message left to anchor them. Treat a compaction
// summary as an anchor too, otherwise every post-compaction message renders
// standalone and never collapses.
function isGroupAnchor(message: AgentMessage): boolean {
  if (message.role === "user") return true;
  return message.role === "custom" && (message as CustomMessage).customType === "compaction";
}

function withAssistantBlocks(
  message: AssistantMessage,
  content: AssistantContentBlock[],
  options: { omitUsage?: boolean } = {},
): AssistantMessage {
  const next = { ...message, content };
  if (options.omitUsage) next.usage = undefined;
  return next;
}

// Split derived messages are cached per source message object so completed
// turns keep a stable identity across streaming re-renders. Without this,
// MessageView's memo misses on every update and all historical answers
// re-parse their Markdown ~13 times per second while a reply streams.
const finalAssistantPartsCache = new WeakMap<AssistantMessage, {
  processMessage: AssistantMessage | null;
  answerMessage: AssistantMessage | null;
  processBlocks: AssistantContentBlock[];
}>();

function finalAssistantParts(message: AssistantMessage) {
  const cached = finalAssistantPartsCache.get(message);
  if (cached) return cached;
  const split = splitFinalAssistantBlocks(message);
  const parts = {
    processMessage: split.processBlocks.length > 0 ? withAssistantBlocks(message, split.processBlocks, { omitUsage: true }) : null,
    answerMessage: split.answerBlocks.length > 0 || message.errorMessage ? withAssistantBlocks(message, split.answerBlocks) : null,
    processBlocks: split.processBlocks,
  };
  finalAssistantPartsCache.set(message, parts);
  return parts;
}

function ProcessDetailsGroup({ messageCount, toolCallCount, children }: { messageCount: number; toolCallCount: number; children: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  const parts = ["Process details", `${messageCount} ${messageCount === 1 ? "message" : "messages"}`];
  if (toolCallCount > 0) parts.push(`${toolCallCount} ${toolCallCount === 1 ? "tool call" : "tool calls"}`);

  return (
    <div className="pi-process" style={{ marginBottom: 14 }}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          width: "auto",
          minHeight: 24,
          padding: "2px 0",
          border: "none",
          background: "transparent",
          color: "var(--text-muted)",
          cursor: "pointer",
          fontSize: 12,
          textAlign: "left",
        }}
        title={expanded ? "Collapse process details" : "Expand process details"}
      >
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, transform: expanded ? "rotate(90deg)" : "none", transition: "transform 0.15s" }}>
          <polyline points="4 2.5 7.5 6 4 9.5" />
        </svg>
        <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {parts.join(" · ")}
        </span>
      </button>
      {expanded && (
        <div style={{ marginTop: 8 }}>
          {children}
        </div>
      )}
    </div>
  );
}

export function ChatWindow({ active = true, session, newSessionCwd, onAgentEnd, onSessionCreated, onSessionForked, modelsRefreshKey, chatInputRef, onBranchDataChange, onSystemPromptChange, onSessionStatsChange, onSessionStatsPanelOpen, onContextUsageChange, onRevealSession }: Props) {
  const { soundEnabled, playDoneSound, unlockAudio } = useAudio();
  const isMobile = useIsMobile();
  // Read once here and passed to every MessageView row, instead of each row subscribing.
  const isCoarsePointer = useCoarsePointer();
  const actions = useWorkspaceActions();
  const handleOpenFile = useCallback((filePath: string) => {
    actions.openFile(filePath, { sourceSessionId: session?.id ?? null });
  }, [actions, session?.id]);

  // Wrap onAgentEnd to play the completion sound. This is more reliable than
  // wrapping handleAgentEventRef because useAgentSession overwrites that ref
  // on every render (it syncs the latest callback), which would blow away an
  // externally-installed wrapper after the first re-render.
  const playDoneSoundRef = useRef(playDoneSound);
  playDoneSoundRef.current = playDoneSound;
  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;
  const wrappedOnAgentEnd = useCallback(() => {
    if (soundEnabledRef.current) {
      playDoneSoundRef.current();
    }
    onAgentEnd?.();
  }, [onAgentEnd]);

  // 稳定化 onEditContent 引用，配合 React.memo 防止历史消息重渲染
  const handleEditContent = useCallback((content: string) => {
    chatInputRef?.current?.insertIfEmpty(content);
  }, [chatInputRef]);

  const { machineName } = useHubEmbed();
  const {
    data, activeLeafId, syncCheck, delivery, loading, error, messages, entryIds, streamState,
    hasOlderMessages, loadingOlderMessages, loadOlderFailed, setLoadOlderFailed,
    agentRunning, bashRunning, pendingBash, modelNames, modelList, modelError, modelThinkingLevels, modelThinkingLevelMaps, toolPreset, thinkingLevel,
    retryInfo, contextUsage, forkingEntryId,
    isCompacting, recoveryProgress, compactError, compactResult, displayModel: displayModelValue, sessionStats,
    slashCommands, slashCommandsLoading, queuedMessages,
    notices, dismissNotice, clearNotices, extensionDialog, extensionCustomUi, extensionStatuses, extensionWidgets, subAgents, setSubAgents, respondToExtensionUi, sendExtensionCustomInput,
    isAutoModelSelection,
    agentPhase,
    isNew,
    sessionIdRef, messagesEndRef, scrollContainerRef,
    lastUserMsgRef,
    handleSend, handleAbort, handleFork, handleForkCurrent, handleNavigate, handleModelChange,
    handleCompact, handleSteer, handleFollowUp, handlePromptWithStreamingBehavior, handleAbortCompaction,
    handleRecallQueue, showLatestMessages, refreshSession, readingHistory, scrollToBottom,
    handleBuiltinSlashCommand,
    handleToolPresetChange, handleThinkingLevelChange, loadSlashCommands, loadOlderMessages,
  } = useAgentSession({
    session, newSessionCwd, onAgentEnd: wrappedOnAgentEnd, onSessionCreated, onSessionForked,
    modelsRefreshKey, chatInputRef, onBranchDataChange, onSystemPromptChange, onSessionStatsPanelOpen,
  });
  const [extensionSelectReference, setExtensionSelectReference] = useState<{
    title: string;
    options: string[];
  } | null>(null);
  const extensionSelectReferenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleExtensionDialogResponse = useCallback((
    request: ExtensionDialogRequest,
    response: { value: string } | { confirmed: boolean } | { cancelled: true },
  ) => {
    if (extensionSelectReferenceTimerRef.current) {
      clearTimeout(extensionSelectReferenceTimerRef.current);
      extensionSelectReferenceTimerRef.current = null;
    }
    if (request.method === "select" && "value" in response) {
      setExtensionSelectReference({
        title: request.title,
        options: [...request.options],
      });
      extensionSelectReferenceTimerRef.current = setTimeout(() => {
        setExtensionSelectReference(null);
        extensionSelectReferenceTimerRef.current = null;
      }, 5_000);
    } else if (request.method === "input" || "cancelled" in response) {
      setExtensionSelectReference(null);
    }
    respondToExtensionUi(request, response);
  }, [respondToExtensionUi]);

  const handleRetryExtensionQuestion = useCallback(async (request: ExtensionDialogRequest): Promise<string | null> => {
    const sid = sessionIdRef.current;
    if (!sid) return "No active session";
    // Queue the clarification while the tool is still waiting, then cancel
    // its questionnaire so the remaining questions are not mistaken for answers.
    const error = await handleSteer("这组询问中出现了乱码，请重新生成文字完整、选项顺序清晰的询问，然后再让我选择。不要将本次取消视为任何选项或操作的确认。");
    if (error) return error;
    if (sessionIdRef.current !== sid) return "Session changed; return to the original conversation to ask again";
    setExtensionSelectReference(null);
    return await respondToExtensionUi(request, { cancelled: true });
  }, [handleSteer, respondToExtensionUi, sessionIdRef]);

  useEffect(() => () => {
    if (!extensionSelectReferenceTimerRef.current) return;
    // A hidden chat keeps its state, so the reference must go with its timer.
    clearTimeout(extensionSelectReferenceTimerRef.current);
    extensionSelectReferenceTimerRef.current = null;
    setExtensionSelectReference(null);
  }, []);

  useEffect(() => {
    if (extensionDialog?.method === "input" && extensionSelectReferenceTimerRef.current) {
      clearTimeout(extensionSelectReferenceTimerRef.current);
      extensionSelectReferenceTimerRef.current = null;
    }
  }, [extensionDialog]);
  const sessionBusy = agentRunning || bashRunning;

  // The most recent user turn, for Regenerate: navigating back to its entry
  // id forks the tree there (dropping the assistant reply that followed),
  // then resending its content produces a fresh reply — the same in-session
  // branch mechanism "Edit from here" uses, without the input-box round trip.
  const lastUserTurn = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message.role !== "user") continue;
      const entryId = entryIds[i];
      if (!entryId) return null;
      return { entryId, message: message as UserMessage };
    }
    return null;
  }, [messages, entryIds]);

  const canRegenerate = Boolean(lastUserTurn)
    && !isNew
    && !sessionBusy
    && messages.length > 0
    && messages[messages.length - 1].role === "assistant";

  const [regenerating, setRegenerating] = useState(false);

  const handleRegenerate = useCallback(async () => {
    if (!lastUserTurn) return;
    const { entryId, message } = lastUserTurn;
    const text = typeof message.content === "string"
      ? message.content
      : message.content.filter((block): block is TextContent => block.type === "text").map((block) => block.text).join("\n");
    const imageBlocks: ImageContent[] = typeof message.content === "string"
      ? []
      : message.content.filter((block): block is ImageContent => block.type === "image");
    // AttachedImage only carries inline base64 data (no previewUrl for a bare
    // remote URL), so a `source.type === "url"` image block can't be
    // reconstructed here and is silently dropped from the resend.
    const images: AttachedImage[] = imageBlocks
      .filter((block) => block.source?.type === "base64" && block.source.data)
      .map((block) => {
        const mimeType = block.source.media_type || "image/png";
        const data = block.source.data as string;
        return { data, mimeType, previewUrl: `data:${mimeType};base64,${data}` };
      });
    setRegenerating(true);
    try {
      const navigated = await handleNavigate(entryId);
      if (!navigated) return;
      await handleSend(text, images.length ? images : undefined);
    } finally {
      setRegenerating(false);
    }
  }, [lastUserTurn, handleNavigate, handleSend]);

  // Register the abort handler for the global Esc shortcut
  useEffect(() => {
    registerAbortHandler(sessionBusy ? handleAbort : null);
  }, [sessionBusy, handleAbort]);

  // --- Server-paged historical messages ---
  // The initial API response contains only the tail of the conversation.
  // Reaching the top fetches the preceding page and preserves the viewport.
  const sentinelRef = useRef<HTMLDivElement>(null);
  const prevScrollDistanceRef = useRef<number | null>(null);

  // Browsers do not reliably keep the offset of a chat hidden by ProjectChats.
  // At 0 the sentinel would also load another page as soon as it is shown.
  const hiddenScrollTopRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    if (container && hiddenScrollTopRef.current !== null) container.scrollTop = hiddenScrollTopRef.current;
    hiddenScrollTopRef.current = null;
    // The list may mount after this effect, so read the ref when hiding.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    return () => { hiddenScrollTopRef.current = scrollContainerRef.current?.scrollTop ?? null; };
  }, [scrollContainerRef]);

  // IntersectionObserver on the sentinel div at the top of the message list.
  // When it becomes visible, load the next page of older messages. After a
  // failed load, stop auto-retriggering (the sentinel stays in view, so
  // re-observing it would otherwise refire immediately and loop forever) —
  // only a fresh crossing (scrolled out, then back in) or the explicit Retry
  // button tries again.
  useEffect(() => {
    const sentinel = sentinelRef.current;
    const container = scrollContainerRef.current;
    if (!sentinel || !container) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const isIntersecting = entries[0]?.isIntersecting ?? false;
        if (!isIntersecting) {
          if (loadOlderFailed) setLoadOlderFailed(false);
          return;
        }
        if (hasOlderMessages && !loadingOlderMessages && !loadOlderFailed) {
          // Save distance from top before prepending to restore scroll later
          prevScrollDistanceRef.current = captureScrollDistance(container.scrollHeight, container.scrollTop);
          void loadOlderMessages();
        }
      },
      { root: container, threshold: 0 }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasOlderMessages, loadingOlderMessages, loadOlderFailed, setLoadOlderFailed, loadOlderMessages, messages.length, scrollContainerRef]);

  // Explicit retry for the sentinel's "Could not load earlier messages" state.
  const handleRetryLoadOlder = useCallback(() => {
    const container = scrollContainerRef.current;
    if (container) prevScrollDistanceRef.current = captureScrollDistance(container.scrollHeight, container.scrollTop);
    setLoadOlderFailed(false);
    void loadOlderMessages();
  }, [loadOlderMessages, setLoadOlderFailed, scrollContainerRef]);

  // After older messages are prepended, restore the
  // scroll position so the viewport doesn't jump.
  useEffect(() => {
    if (loadingOlderMessages || prevScrollDistanceRef.current == null) return;
    const container = scrollContainerRef.current;
    if (!container) return;
    container.scrollTop = restoreScrollTop(container.scrollHeight, prevScrollDistanceRef.current);
    prevScrollDistanceRef.current = null;
  }, [loadingOlderMessages, messages.length, scrollContainerRef]);
  // Push session stats up to AppShell for the top bar.
  // Compare scalar fields to avoid loops from new object identity each render.
  const statsKey = sessionStats
    ? [
      sessionStats.sessionId,
      sessionStats.sessionFile ?? "",
      sessionStats.sessionName ?? "",
      sessionStats.userMessages,
      sessionStats.assistantMessages,
      sessionStats.toolCalls,
      sessionStats.toolResults,
      sessionStats.totalMessages,
      sessionStats.tokens.input,
      sessionStats.tokens.output,
      sessionStats.tokens.cacheRead,
      sessionStats.tokens.cacheWrite,
      sessionStats.tokens.total,
      sessionStats.cost ?? 0,
    ].join("|")
    : null;
  const sessionStatsRef = useRef(sessionStats);
  sessionStatsRef.current = sessionStats;
  useEffect(() => {
    onSessionStatsChange?.(sessionStatsRef.current);
  }, [statsKey, onSessionStatsChange]);
  useEffect(() => () => { onSessionStatsChange?.(null); }, [onSessionStatsChange]);

  // Push context usage up to AppShell as well.
  const ctxKey = contextUsage
    ? JSON.stringify(contextUsage)
    : null;
  const contextUsageRef = useRef(contextUsage);
  contextUsageRef.current = contextUsage;
  useEffect(() => {
    onContextUsageChange?.(contextUsageRef.current);
  }, [ctxKey, onContextUsageChange]);
  useEffect(() => () => { onContextUsageChange?.(null); }, [onContextUsageChange]);

  const onDrop = useCallback((files: File[]) => {
    if (sessionBusy) return;
    chatInputRef?.current?.addImages(files);
  }, [sessionBusy, chatInputRef]);

  const { isDragOver, handleDragEnter, handleDragOver, handleDragLeave, handleDrop } = useDragDrop(onDrop);

  const visibleMessages = messages.filter((m) => m.role === "user" || m.role === "assistant");
  const inputHistory = useMemo(() => {
    const seen = new Set<string>();
    const history: string[] = [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const text = getUserInputText(messages[i]);
      if (!text || seen.has(text)) continue;
      seen.add(text);
      history.push(text);
      if (history.length >= 50) break;
    }
    return history.reverse();
  }, [messages]);
  const messageRefs = useMessageRefs(visibleMessages.length);

  const isEmptyNew = isNew && messages.length === 0 && !streamState.isStreaming && !sessionBusy;
  const messageCwd = session?.cwd ?? newSessionCwd ?? undefined;

  const availableThinkingLevels = displayModelValue
    ? (modelThinkingLevels[`${displayModelValue.provider}:${displayModelValue.modelId}`] ?? null)
    : null;

  const devTaskCwd = session?.cwd ?? newSessionCwd ?? "";
  // `null` roles follow the chat's model; with "auto" thinking the level is unknown, so only explicit roles are compared.
  const devTaskMainModel = useMemo<DevTaskRoleModel | null>(() => (
    displayModelValue && thinkingLevel !== "auto"
      ? { provider: displayModelValue.provider, model: displayModelValue.modelId, thinkingLevel }
      : null
  ), [displayModelValue, thinkingLevel]);

  const currentThinkingLevelMap = displayModelValue
    ? (modelThinkingLevelMaps[`${displayModelValue.provider}:${displayModelValue.modelId}`] ?? null)
    : null;

  const chatInputElement = (
    <>
    <ChatInput
      ref={chatInputRef}
      onSend={handleSend}
      onAbort={handleAbort}
      onForkCurrent={session && !loading && !error ? handleForkCurrent : undefined}
      isForking={forkingEntryId !== null}
      onSteer={agentRunning ? handleSteer : undefined}
      onFollowUp={agentRunning ? handleFollowUp : undefined}
      onPromptWithStreamingBehavior={agentRunning ? handlePromptWithStreamingBehavior : undefined}
      isStreaming={sessionBusy}
      model={displayModelValue}
      isAutoModelSelection={isAutoModelSelection}
      modelNames={modelNames}
      modelList={modelList}
      modelError={modelError}
      onModelChange={handleModelChange}
      onCompact={session || isNew ? handleCompact : undefined}
      onAbortCompaction={handleAbortCompaction}
      isCompacting={isCompacting}
      compactResult={compactResult}
      toolPreset={toolPreset}
      onToolPresetChange={session || isNew ? handleToolPresetChange : undefined}
      thinkingLevel={thinkingLevel}
      onThinkingLevelChange={session || isNew ? handleThinkingLevelChange : undefined}
      availableThinkingLevels={availableThinkingLevels}
      thinkingLevelMap={currentThinkingLevelMap}
      retryInfo={retryInfo}
      queuedMessages={queuedMessages}
      inputHistory={inputHistory}
      onRecallQueue={handleRecallQueue}
      slashCommands={slashCommands}
      slashCommandsLoading={slashCommandsLoading}
      onLoadSlashCommands={loadSlashCommands}
      onBuiltinCommand={handleBuiltinSlashCommand}
      onAudioUnlock={unlockAudio}
      draftKey={session?.id ?? (newSessionCwd ? `new:${newSessionCwd}` : undefined)}
      cwd={session?.cwd ?? newSessionCwd}
    />
    {!isMobile && <div role="group" aria-label="Message destination" style={{ padding: "0 16px 4px", textAlign: "center" }}>
      <button type="button" onClick={onRevealSession} disabled={!session || !onRevealSession} aria-label="Locate current session in list" title={session ? `Locate in session list: ${getSessionDisplayTitle(session)} · ${session.id}\n${messageCwd ?? ""}` : "New Pi session"} style={{ display: "block", maxWidth: "100%", margin: "0 auto", padding: 0, border: 0, background: "none", color: "var(--text-dim)", fontSize: 10, lineHeight: "14px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", cursor: session ? "pointer" : "default" }}>
        {session ? `${getSessionDisplayTitle(session)} · #${session.id.slice(0, 8)}` : "New Pi session"}
      </button>
    </div>}
    </>
  );

  const aboveEditorWidgets = extensionWidgets.filter((widget) => widget.placement !== "belowEditor");
  const belowEditorWidgets = extensionWidgets.filter((widget) => widget.placement === "belowEditor");
  const subAgentModels = useMemo(() => currentPiSubAgentModels(messages, agentPhase?.kind === "running_tools" ? agentPhase.tools : []), [messages, agentPhase]);

  // Memoized so the (potentially large) message list only re-renders when
  // something it actually reads changes. In particular this depends on
  // `streamState.isStreaming` (a boolean that flips twice per turn), never on
  // `streamState.streamingMessage` (which changes on every streamed token) —
  // that's what keeps token-by-token streaming from re-running this block.
  const renderedMessages = useMemo(() => {
    const toolResultsMap = new Map<string, ToolResultMessage>();
    for (const msg of messages) {
      if (msg.role === "toolResult") {
        toolResultsMap.set((msg as ToolResultMessage).toolCallId, msg as ToolResultMessage);
      }
    }

    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "user") { lastUserIdx = i; break; }
    }
    // Anchor for live-tail detection: the last user message, or a
    // compaction summary when compaction has replaced it mid-turn.
    // Computed independently from lastUserIdx (which is kept for the
    // scroll-to-user ref) because a compaction summary can sit after
    // the last user message and anchor the still-streaming segment.
    let lastAnchorIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (isGroupAnchor(messages[i])) { lastAnchorIdx = i; break; }
    }

    const visibleRefIndexByMessage = new Map<number, number>();
    let refIdx = 0;
    messages.forEach((msg, idx) => {
      if (msg.role === "user" || msg.role === "assistant") {
        visibleRefIndexByMessage.set(idx, refIdx++);
      }
    });

    const attachVisibleRef = (idx: number, refIndex: number) => (el: HTMLDivElement | null) => {
      messageRefs.current[refIndex] = el;
      if (idx === lastUserIdx) { (lastUserMsgRef as { current: HTMLDivElement | null }).current = el; }
    };

    const renderMessage = (idx: number, options: { attachRef?: boolean; keyPrefix?: string; messageOverride?: AgentMessage; showTimestamp?: boolean } = {}): ReactNode => {
      const msg = options.messageOverride ?? messages[idx];
      const prevAssistantEntryId =
        msg.role === "user" && idx > 0 && messages[idx - 1].role === "assistant"
          ? entryIds[idx - 1]
          : undefined;
      const isVisible = msg.role === "user" || msg.role === "assistant";
      const currentRefIdx = visibleRefIndexByMessage.get(idx);
      const keyPrefix = options.keyPrefix ?? "message";
      const stableKey = stableMessageKey(idx, entryIds);
      let showTimestamp = false;
      if (msg.role === "assistant") {
        showTimestamp = true;
        for (let j = idx + 1; j < messages.length; j++) {
          const r = messages[j].role;
          if (r === "user") break;
          if (r === "assistant") { showTimestamp = false; break; }
        }
        // Hide on the currently-streaming tail (the streaming bubble owns the live timestamp)
        if (showTimestamp && streamState.isStreaming && idx === messages.length - 1) {
          showTimestamp = false;
        }
      }
      if (options.showTimestamp !== undefined) showTimestamp = options.showTimestamp;
      const view = (
        <MessageView
          isCoarsePointer={isCoarsePointer}
          key={`${keyPrefix}-view-${stableKey}`}
          message={msg}
          toolResults={toolResultsMap}
          modelNames={modelNames}
          cwd={messageCwd}
          onOpenFile={handleOpenFile}
          entryId={entryIds[idx]}
          onFork={sessionBusy || isNew || (idx === 0 && msg.role === "user") ? undefined : handleFork}
          forking={forkingEntryId === entryIds[idx]}
          onNavigate={sessionBusy ? undefined : handleNavigate}
          prevAssistantEntryId={sessionBusy ? undefined : prevAssistantEntryId}
          onEditContent={handleEditContent}
          showTimestamp={showTimestamp}
          prevTimestamp={idx > 0 ? (messages[idx - 1] as AgentMessage & { timestamp?: number }).timestamp : undefined}
          sessionId={session?.id ?? sessionIdRef.current ?? undefined}
        />
      );
      if (!isVisible || options.attachRef === false || currentRefIdx === undefined) return view;
      return (
        <div
          key={`${keyPrefix}-${stableKey}`}
          data-entry-id={entryIds[idx] ?? undefined}
          className="[content-visibility:auto] [contain-intrinsic-size:auto_480px]"
          ref={attachVisibleRef(idx, currentRefIdx)}
        >
          {view}
        </div>
      );
    };

    const rendered: ReactNode[] = [];
    for (let idx = 0; idx < messages.length;) {
      const msg = messages[idx];
      if (!isGroupAnchor(msg)) {
        rendered.push(renderMessage(idx));
        idx += 1;
        continue;
      }

      const userIdx = idx;
      let endIdx = userIdx + 1;
      while (endIdx < messages.length && !isGroupAnchor(messages[endIdx])) endIdx += 1;

      const isLiveTail = (sessionBusy || streamState.isStreaming) && endIdx === messages.length && userIdx === lastAnchorIdx;
      const answers = isLiveTail ? [] : turnAnswerIndices(messages, userIdx, endIdx);
      const lastAnswerIdx = answers.at(-1);
      if (lastAnswerIdx === undefined) {
        for (let renderIdx = userIdx; renderIdx < endIdx; renderIdx++) {
          rendered.push(renderMessage(renderIdx));
        }
        idx = endIdx;
        continue;
      }

      rendered.push(renderMessage(userIdx));

      let processStart = userIdx + 1;
      for (const finalAssistantIdx of answers) {
        const processIndices: number[] = [];
        for (let processIdx = processStart; processIdx < finalAssistantIdx; processIdx++) {
          processIndices.push(processIdx);
        }
        const visibleProcessIndices = processIndices.filter((processIdx) => hasDisplayableProcessMessage(messages[processIdx]));
        const finalAssistant = messages[finalAssistantIdx] as AssistantMessage;
        const finalSplit = finalAssistantParts(finalAssistant);
        const finalProcessMessage = finalSplit.processMessage;
        const finalAnswerMessage = finalSplit.answerMessage;

        const processCount = visibleProcessIndices.length + (finalProcessMessage ? 1 : 0);
        if (processCount > 0) {
          const processRefIdx = visibleProcessIndices
            .map((processIdx) => visibleRefIndexByMessage.get(processIdx))
            .find((value): value is number => typeof value === "number")
            ?? (finalAnswerMessage ? undefined : visibleRefIndexByMessage.get(finalAssistantIdx));
          const processGroup = (
            <ProcessDetailsGroup
              messageCount={processCount}
              toolCallCount={countToolCalls(messages, visibleProcessIndices) + countToolCallBlocks(finalSplit.processBlocks)}
            >
              {visibleProcessIndices.map((processIdx) => renderMessage(processIdx, { attachRef: false, keyPrefix: "process" }))}
              {finalProcessMessage && renderMessage(finalAssistantIdx, { attachRef: false, keyPrefix: "process-final", messageOverride: finalProcessMessage, showTimestamp: false })}
            </ProcessDetailsGroup>
          );
          rendered.push(
            <div
              key={`process-group-${stableMessageKey(userIdx, entryIds)}-${stableMessageKey(finalAssistantIdx, entryIds)}`}
              ref={processRefIdx === undefined ? undefined : (el) => { messageRefs.current[processRefIdx] = el; }}
            >
              {processGroup}
            </div>,
          );
        }

        if (finalAnswerMessage) {
          rendered.push(renderMessage(finalAssistantIdx, { messageOverride: finalAnswerMessage }));
        }
        processStart = finalAssistantIdx + 1;
      }
      for (let renderIdx = lastAnswerIdx + 1; renderIdx < endIdx; renderIdx++) {
        rendered.push(renderMessage(renderIdx));
      }
      const replyEntryId = entryIds[lastAnswerIdx];
      if (messages[userIdx].role === "user" && session?.id && replyEntryId && messageCwd) {
        const files = collectTurnChanges(messages.slice(userIdx, lastAnswerIdx + 1), messageCwd);
        if (files.length) rendered.push(<TurnChanges key={`changes-${replyEntryId}`} files={files} sessionId={session.id} replyEntryId={replyEntryId} cwd={messageCwd} />);
      }
      idx = endIdx;
    }
    return (
      <>
        {(hasOlderMessages || loadingOlderMessages) && (
          <div ref={sentinelRef} className="py-3 text-center text-xs text-text-muted">
            {loadingOlderMessages
              ? "Loading earlier messages..."
              : loadOlderFailed
                ? (
                  <button type="button" onClick={handleRetryLoadOlder} className="underline hover:text-text">
                    Retry loading earlier messages
                  </button>
                )
                : "Scroll up to load earlier messages"}
          </div>
        )}
        {rendered}
        {canRegenerate && (
          <div style={{ display: "flex", justifyContent: "center", margin: "4px 0 12px" }}>
            <button
              type="button"
              onClick={() => void handleRegenerate()}
              disabled={regenerating}
              aria-label="Regenerate response"
              style={{
                display: "flex", alignItems: "center", gap: 6,
                padding: "5px 12px", borderRadius: 999,
                border: "1px solid var(--border)", background: "var(--bg-panel)",
                color: "var(--text-dim)", fontSize: 12, cursor: regenerating ? "default" : "pointer",
                opacity: regenerating ? 0.6 : 1,
              }}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 12a9 9 0 0 1 15-6.7L21 8M21 3v5h-5M21 12a9 9 0 0 1-15 6.7L3 16M3 21v-5h5" />
              </svg>
              {regenerating ? "Regenerating…" : "Regenerate"}
            </button>
          </div>
        )}
      </>
    );
  }, [
    messages, entryIds, streamState.isStreaming, sessionBusy, isNew, forkingEntryId, handleFork, handleNavigate,
    handleEditContent, messageCwd, modelNames, session?.id, hasOlderMessages, loadingOlderMessages, handleOpenFile,
    canRegenerate, regenerating, handleRegenerate, loadOlderFailed, handleRetryLoadOlder, sentinelRef, messageRefs,
    lastUserMsgRef, sessionIdRef, isCoarsePointer,
  ]);

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center text-text-muted">
        Loading session...
      </div>
    );
  }

  const differentTip = data?.latestLeafId !== undefined && activeLeafId !== data.latestLeafId;
  const running = sessionBusy || isCompacting || streamState.isStreaming;
  const syncLabel = syncCheck.status === "failed" ? "Check failed"
    : syncCheck.status === "checking" ? "Checking…"
    : running ? "Running · Last read"
    : data?.latestLeafId === undefined ? "Loaded"
    : differentTip ? "History" : "Synced";
  const keepHistory = error && messages.length > 0 && !/HTTP (401|403|404)/.test(error);
  if (error && !keepHistory) {
    return (
      <div className="flex h-full flex-col items-center gap-3 overflow-y-auto p-4 text-red-400">
        <div role="alert" style={{ width: "100%", maxWidth: 820, marginTop: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere", wordBreak: "break-word", userSelect: "text" }}>{error}</div>
        <div className="mb-auto flex flex-wrap items-center justify-center gap-3">
          <button type="button" onClick={refreshSession} className="rounded-md bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-500">
            Refresh session
          </button>
          <CopyTextButton text={error} label="Copy error" />
        </div>
      </div>
    );
  }

  const compactRefresh = isMobile && !differentTip && syncCheck.status !== "failed";
  const syncMarker = data && !keepHistory && (
    <div aria-label="Session sync" role="group" data-status={differentTip ? "history" : running && syncCheck.status === "verified" ? "running" : syncCheck.status} className="pi-sync-marker flex shrink-0 items-center justify-between gap-1 border-b border-border px-3 text-xs text-text-muted">
      <span className="flex min-w-0 flex-wrap items-center gap-x-2">
        {machineName && <strong className="max-w-24 truncate" title={machineName}>{machineName}</strong>}
        <span style={differentTip || syncCheck.status === "failed" ? { color: "var(--accent)" } : undefined}>{syncLabel}</span>
        <span className="font-mono" title="Current entry ID">{activeLeafId ?? "—"}</span>
        {differentTip && data.leafId === activeLeafId && data.messagesToTip !== undefined && <span>{data.messagesToTip} newer messages</span>}
        {differentTip && <span>Latest <span className="font-mono">{data.latestLeafId ?? "—"}</span></span>}
        <DeliveryStatus value={delivery} />
        {syncCheck.at && <time className="tabular-nums" title="Last checked">{new Date(syncCheck.at).toLocaleTimeString("en-GB", { hourCycle: "h23" })}</time>}
      </span>
      <button type="button" className="min-h-8 shrink-0 px-1 text-text disabled:opacity-50"
        data-hint={differentTip ? "Return to the latest message" : "Refresh session · Check this machine for new messages"}
        aria-label={compactRefresh ? "Refresh session" : undefined}
        title={compactRefresh ? "Refresh session" : undefined}
        disabled={syncCheck.status === "checking" || bashRunning}
        onClick={() => void showLatestMessages()}>
        {differentTip ? "Show latest" : compactRefresh ? <RefreshCw aria-hidden="true" size={14} /> : "Resync"}
      </button>
    </div>
  );

  return (
    <div
      className="pi-chat relative flex h-full flex-col overflow-hidden"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {!isMobile && syncMarker}
      {keepHistory && <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-xs">
        <span role="alert" className="min-w-0 flex-1 break-words">Sync failed. Showing the last loaded messages. {error}</span>
        <button type="button" className="rounded-md bg-blue-600 px-3 py-2 text-white" onClick={refreshSession}>Refresh session</button>
        <CopyTextButton text={error} label="Copy error" />
      </div>}
      {isDragOver && !sessionBusy && (
        <div className="pointer-events-none absolute inset-0 z-50 flex animate-[drop-zone-in_0.15s_ease_both] items-center justify-center bg-[rgba(37,99,235,0.06)] backdrop-blur-[1px]">
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            {[0, 0.8, 1.6].map((delay) => (
              <div
                key={delay}
                className="absolute h-[720px] w-[720px] rounded-full border-[1.5px] border-solid border-[rgba(37,99,235,0.5)] animate-[drop-ripple_2.4s_ease-out_infinite_backwards]"
                style={{ transformOrigin: "center", animationDelay: `${delay}s` }}
              />
            ))}
          </div>
          <svg
            width="280" height="280" viewBox="0 0 140 140" fill="none" xmlns="http://www.w3.org/2000/svg"
            className="drop-shadow-[0_6px_18px_rgba(37,99,235,0.18)]"
          >
            <rect x="28" y="44" width="84" height="60" rx="8" fill="rgba(37,99,235,0.08)" stroke="rgba(37,99,235,0.50)" strokeWidth="1.8"/>
            <path d="M36 100 L54 72 L68 88 L80 74 L104 100Z" fill="rgba(37,99,235,0.16)" stroke="rgba(37,99,235,0.40)" strokeWidth="1.4" strokeLinejoin="round"/>
            <circle cx="96" cy="58" r="8" fill="rgba(37,99,235,0.22)" stroke="rgba(37,99,235,0.55)" strokeWidth="1.6"/>
            <g stroke="rgba(37,99,235,0.45)" strokeWidth="1.4" strokeLinecap="round">
              <line x1="96" y1="46" x2="96" y2="43"/>
              <line x1="96" y1="70" x2="96" y2="73"/>
              <line x1="84" y1="58" x2="81" y2="58"/>
              <line x1="108" y1="58" x2="111" y2="58"/>
              <line x1="87.5" y1="49.5" x2="85.4" y2="47.4"/>
              <line x1="104.5" y1="66.5" x2="106.6" y2="68.6"/>
              <line x1="104.5" y1="49.5" x2="106.6" y2="47.4"/>
              <line x1="87.5" y1="66.5" x2="85.4" y2="68.6"/>
            </g>
          </svg>
        </div>
      )}

      {extensionDialog && (
        <ExtensionDialog
          key={`${session?.id ?? "new"}:${extensionDialog.id}`}
          request={extensionDialog}
          reference={extensionDialog.method === "input"
            && extensionSelectReference
            ? extensionSelectReference
            : undefined}
          onRespond={handleExtensionDialogResponse}
          onRetryQuestion={agentRunning ? handleRetryExtensionQuestion : undefined}
        />
      )}

      {extensionCustomUi && (
        <ExtensionCustomPanel
          request={extensionCustomUi}
          onInput={sendExtensionCustomInput}
        />
      )}

      {isEmptyNew ? (
        <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-4 py-8">
          <div className="w-full max-w-[820px]">
            <div
              className="mb-3"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                marginLeft: 16,
                marginRight: 52,
                fontFamily: "var(--font-mono)",
              }}
            >
              <div style={{ display: "flex", alignItems: "baseline", minWidth: 0, flex: 1, lineHeight: 1.4, overflow: "hidden" }}>
                <ProductBrand size={22} style={{ flexShrink: 0 }} />
              </div>
              <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 2, flexShrink: 0 }}>
                <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  app <span style={{ color: "var(--text)" }}>v{process.env.NEXT_PUBLIC_APP_VERSION ?? "0.0.0"}</span>
                </span>
                <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  pi <span style={{ color: "var(--text)" }}>v{process.env.NEXT_PUBLIC_PI_VERSION ?? "0.0.0"}</span>
                </span>
              </div>
            </div>
            <CompactionFailure error={compactError} progress={recoveryProgress} />
            <NoticeShelf notices={notices} onDismiss={dismissNotice} onClear={clearNotices} />
            <DevTaskCard cwd={session?.cwd ?? newSessionCwd ?? ""} sessionId={sessionIdRef.current} active={active} models={modelList} thinkingLevels={modelThinkingLevels} mainModel={devTaskMainModel} />
            {active && devTaskCwd && <ChatDock engine="pi" cwd={devTaskCwd} sessionId={sessionIdRef.current} isMobile={isMobile} />}
            <DeliveryStatus value={delivery} />
            {chatInputElement}
          </div>
        </div>
      ) : (
      <>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {(notices.length > 0 || compactError || recoveryProgress?.status === "failed") && <div style={{ flexShrink: 0, padding: `8px ${CHAT_COLUMN_PADDING}px 0`, paddingRight: isMobile ? CHAT_COLUMN_PADDING : CHAT_INPUT_RIGHT_PADDING }}>
          <div style={{ maxWidth: 820, margin: "0 auto" }}>
            <CompactionFailure error={compactError} progress={recoveryProgress} />
            <NoticeShelf notices={notices} onDismiss={dismissNotice} onClear={clearNotices} />
          </div>
        </div>}
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div ref={scrollContainerRef} className="flex-1 overflow-y-auto pt-4 [scrollbar-width:none]">
          <div style={{ padding: `0 ${CHAT_COLUMN_PADDING}px` }}>
            <div style={{ maxWidth: 820, margin: "0 auto" }}>
              <ExtensionStatusBar statuses={extensionStatuses} />
              <ExtensionWidgets widgets={aboveEditorWidgets} />

            {renderedMessages}
            {!isCompacting && streamState.isStreaming && streamState.streamingMessage && (
              <MessageView message={streamState.streamingMessage as AgentMessage} isStreaming modelNames={modelNames} cwd={messageCwd} onOpenFile={handleOpenFile} isCoarsePointer={isCoarsePointer} />
            )}

            {!isCompacting && agentRunning && !streamState.streamingMessage && agentPhase?.kind === "running_tools" && (
              <RunningToolsStatus tools={agentPhase.tools} />
            )}

            {(isCompacting || (agentRunning && !streamState.streamingMessage && agentPhase?.kind !== "running_tools")) && (
              <div role="status" aria-label="Agent activity" className="py-2 text-[13px] text-text-muted">
                <span className="animate-[pulse_1.5s_infinite]">{isCompacting ? contextCompactionLabel(recoveryProgress) : phaseLabel(agentPhase)}</span>
              </div>
            )}

            {bashRunning && !pendingBash && (
              <div className="py-2 text-[13px] text-text-muted">
                <span className="animate-[pulse_1.5s_infinite]">Running command...</span>
              </div>
            )}

            {pendingBash && (
              <MessageView
                isCoarsePointer={isCoarsePointer}
                message={{
                  role: "bashExecution",
                  command: pendingBash.command,
                  output: "",
                  excludeFromContext: pendingBash.excludeFromContext,
                } as BashExecutionMessage}
                sessionId={session?.id ?? sessionIdRef.current ?? undefined}
              />
            )}

            {agentRunning && (
              <div style={{ height: scrollContainerRef.current ? scrollContainerRef.current.clientHeight : "80vh" }} />
            )}

            <div ref={messagesEndRef} />
            </div>
          </div>
        </div>
        {isMobile && readingHistory && !agentRunning && (
          <button type="button" onClick={() => scrollToBottom("instant")}
            className="absolute right-3 bottom-3 min-h-10 rounded-full border border-border px-3 text-xs text-text shadow-sm"
            style={{ background: "var(--bg)" }}>
            ↓ Jump to bottom
          </button>
        )}
        {isMobile ? null : (
          <ChatMinimap
            messages={messages}
            streamingMessage={streamState.streamingMessage}
            scrollContainer={scrollContainerRef}
            messageRefs={messageRefs}
          />
        )}
        </div>
      </div>

      <div className="relative">
        <div
          style={{
            padding: `0 ${CHAT_COLUMN_PADDING}px`,
            paddingRight: isMobile ? CHAT_COLUMN_PADDING : CHAT_INPUT_RIGHT_PADDING,
          }}
        >
          <div style={{ maxWidth: 820, margin: "0 auto" }}>
            <ExtensionWidgets widgets={belowEditorWidgets} />
            <DevTaskCard cwd={session?.cwd ?? newSessionCwd ?? ""} sessionId={sessionIdRef.current} active={active} models={modelList} thinkingLevels={modelThinkingLevels} mainModel={devTaskMainModel} />
            <PiSubAgents key={sessionIdRef.current} sessionId={sessionIdRef.current} agents={subAgents} onChange={setSubAgents} />
            {subAgentModels.length > 0 && <section className="pi-subagent-models" aria-label="Pi sub-agent models"><strong>Sub-agents</strong><SubAgentModels rows={subAgentModels} /></section>}
            <PiReplyNotice sessionId={sessionIdRef.current} messages={messages} busy={agentRunning || isCompacting || bashRunning} onView={() => void showLatestMessages()} />
            <div className={isMobile ? "pi-mobile-actions" : undefined}>
              {active && devTaskCwd && <ChatDock engine="pi" cwd={devTaskCwd} sessionId={sessionIdRef.current} isMobile={isMobile} />}
              {isMobile && syncMarker}
              {!syncMarker && <DeliveryStatus value={delivery} />}
            </div>
          </div>
        </div>
        {chatInputElement}
      </div>
      </>
      )}
    </div>
  );
}

function ExtensionStatusBar({ statuses }: { statuses: Array<{ key: string; text: string }> }) {
  if (statuses.length === 0) return null;
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 10 }}>
      {statuses.map((status) => (
        <div
          key={status.key}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            maxWidth: "100%",
            padding: "4px 8px",
            border: "1px solid color-mix(in srgb, var(--accent) 24%, var(--border))",
            borderRadius: 6,
            background: "color-mix(in srgb, var(--accent) 7%, var(--bg))",
            color: "var(--text-muted)",
            fontSize: 12,
          }}
        >
          <span style={{ color: "var(--accent)", fontFamily: "var(--font-mono)", fontSize: 11 }}>{status.key}</span>
          <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{status.text}</span>
        </div>
      ))}
    </div>
  );
}

function ExtensionWidgets({ widgets }: { widgets: Array<{ key: string; lines: string[] }> }) {
  if (widgets.length === 0) return null;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 10 }}>
      {widgets.map((widget) => (
        <div
          key={widget.key}
          style={{
            border: "1px solid var(--border)",
            borderRadius: 7,
            background: "var(--bg-panel)",
            overflow: "hidden",
          }}
        >
          <div style={{ padding: "5px 9px", borderBottom: "1px solid var(--border)", color: "var(--text-dim)", fontSize: 11, fontFamily: "var(--font-mono)" }}>
            {widget.key}
          </div>
          <pre style={{ margin: 0, padding: "8px 9px", color: "var(--text-muted)", fontSize: 12, lineHeight: 1.5, whiteSpace: "pre-wrap", wordBreak: "break-word", fontFamily: "var(--font-mono)" }}>
            {widget.lines.join("\n")}
          </pre>
        </div>
      ))}
    </div>
  );
}

type ExtensionCustomRequest = Extract<ExtensionUiRequest, { method: "custom" }>;

function renderAnsiLine(line: string, keyPrefix: string): ReactNode[] {
  return parseAnsiLine(line).map((segment, index) => (
    Object.keys(segment.style).length > 0
      ? <span key={`${keyPrefix}-${index}`} style={segment.style}>{segment.text}</span>
      : segment.text
  ));
}

function ExtensionCustomPanel({
  request,
  onInput,
}: {
  request: ExtensionCustomRequest;
  onInput: (request: ExtensionCustomRequest, data: string) => void;
}) {
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  const displayLines = normalizeCustomPanelLines(request.lines);

  useEffect(() => {
    inputRef.current?.focus();
  }, [request.id]);

  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 95,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
        background: "rgba(0,0,0,0.18)",
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        onClick={(event) => {
          if (!(event.target as HTMLElement).closest("button")) inputRef.current?.focus();
        }}
        style={{
          position: "relative",
          width: "min(920px, 100%)",
          maxHeight: "min(760px, calc(100vh - 40px))",
          border: "1px solid var(--border)",
          borderRadius: 8,
          background: "var(--bg)",
          boxShadow: "0 20px 60px rgba(0,0,0,0.28)",
          overflow: "hidden",
          outline: "none",
        }}
      >
        <textarea
          ref={inputRef}
          aria-label="Extension terminal input"
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          onKeyDown={(event) => {
            const recentlyComposed = Date.now() - lastCompositionEndAtRef.current < COMPOSITION_END_ENTER_GRACE_MS;
            const isComposing = composingRef.current || isComposingKeyEvent(event);
            if (isComposing) return;
            if (event.key === "Enter" && recentlyComposed) {
              event.preventDefault();
              event.stopPropagation();
              return;
            }
            const data = toTerminalKeyData(event);
            if (!data) return;
            event.preventDefault();
            event.stopPropagation();
            onInput(request, data);
          }}
          onInput={(event) => {
            if (composingRef.current || event.nativeEvent.isComposing) return;
            const text = event.currentTarget.value;
            event.currentTarget.value = "";
            if (text) onInput(request, text);
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false;
            lastCompositionEndAtRef.current = Date.now();
            const input = event.currentTarget;
            queueMicrotask(() => {
              const text = input.value;
              input.value = "";
              if (text) onInput(request, text);
            });
          }}
          onPaste={(event) => {
            event.preventDefault();
            const text = event.clipboardData.getData("text");
            if (text) onInput(request, asBracketedPaste(text));
          }}
          style={{
            position: "absolute",
            width: 1,
            height: 1,
            padding: 0,
            border: 0,
            opacity: 0,
            pointerEvents: "none",
          }}
        />
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "10px 12px", borderBottom: "1px solid var(--border)" }}>
          <div style={{ color: "var(--text)", fontSize: 13, fontWeight: 650 }}>Extension panel</div>
          <button
            onClick={() => onInput(request, "\x03")}
            style={{
              padding: "5px 9px",
              borderRadius: 6,
              border: "1px solid var(--border)",
              background: "var(--bg-panel)",
              color: "var(--text-muted)",
              cursor: "pointer",
              fontSize: 12,
            }}
          >
            Close
          </button>
        </div>
        <pre
          style={{
            margin: 0,
            padding: 14,
            maxHeight: "calc(min(760px, 100vh - 40px) - 48px)",
            overflow: "auto",
            background: "var(--bg-panel)",
            color: "var(--text)",
            fontFamily: "var(--font-mono)",
            fontSize: 13,
            lineHeight: 1.45,
            whiteSpace: "pre",
          }}
        >
          {(displayLines.length ? displayLines : [""]).map((line, index, allLines) => (
            <Fragment key={index}>
              {renderAnsiLine(line, `line-${index}`)}
              {index < allLines.length - 1 ? "\n" : null}
            </Fragment>
          ))}
        </pre>
      </div>
    </div>
  );
}
