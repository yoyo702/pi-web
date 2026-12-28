"use client";

import { DevicePositions } from "@/components/hub/DeviceChecks";
import { ChatDestination } from "./ChatDestination";
import { InterruptedTurn } from "@/components/ServerRestartNotice";

import { ReadingWindow } from "./ReadingWindow";
import { useNewReplies } from "@/hooks/useNewReplies";
import { ActiveTurn, DisplayContext, useDisplayAnchor, useConversationDisplay } from "@/components/ConversationDisplay";

import { createPortal } from "react-dom";
import { RefreshCw } from "lucide-react";
import type { ContextUsage } from "@/lib/context-usage";
import { formatRunDuration } from "@/lib/run-duration";
import { registerAbortHandler } from "@/hooks/useKeyboardShortcuts";
import { Fragment, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { AgentMessage, AssistantContentBlock, AssistantMessage, BashExecutionMessage, CustomMessage, ExtensionUiRequest, ImageContent, SessionInfo, SessionTreeNode, TextContent, ToolResultMessage, UserMessage } from "@/lib/types";
import { normalizeCustomPanelLines, parseAnsiLine } from "@/lib/ansi";
import { asBracketedPaste, toTerminalKeyData } from "@/lib/terminal-input";
import { OutlineContext, revealPrompt } from "@/components/composer/ConversationTools";
import { ReadingMarker } from "@/components/ReadingMarker";
import { WorkSummary } from "@/components/WorkSummary";
import { step, type Step } from "@/lib/work-summary";
import { splitFinalAssistantBlocks } from "@/lib/message-display";
import { MessageView } from "./MessageView";
import { SubAgentModels } from "./SubAgentModel";
import { DevTaskCard } from "@/components/DevTaskCard";
import { ChatDock } from "@/components/ChatDock";
import type { DevTaskRoleModel } from "@/lib/dev-tasks-types";
import { PiSubAgents } from "./PiSubAgents";
import { BotStrip, ChatSource } from "./bots/BotStrip";
import { isBotWorkspace, type BotHandoffSource } from "@/lib/bot-types";
import { currentPiSubAgentModels } from "@/lib/sub-agent-model";
import { TurnChanges } from "./TurnChanges";
import { collectTurnChanges } from "@/lib/turn-changes";
import { FollowUps, useFollowUps } from "@/components/composer/FollowUps";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useHubEmbed } from "@/hooks/useHubEmbed";
import { RunStatus } from "@/components/hub/HubStatus";
import { DeliveryStatus, HubStatusHost, SharedReading } from "@/components/ChatSync";
import { ChatInput, type ChatInputHandle } from "./ChatInput";
import { ChatMinimap, useMessageRefs } from "./ChatMinimap";
import { useWorkspaceActions } from "./workspace/WorkspaceActions";
import { useAgentSession, type ActiveToolProgress, type AgentPhase, type AttachedImage } from "@/hooks/useAgentSession";
import { NoticeShelf } from "./NoticeShelf";
import { CopyTextButton } from "./CopyTextButton";
import { PiReplyNotice } from "./ReplyReminder";
import { CompactionFailure } from "./CompactionFailure";
import { hubSoundAvailable } from "@/components/hub/HubSounds";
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
  syncHost?: HTMLDivElement | null;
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
// Locate the reply that owns the recorded diff. Rendering is independent:
// even tool-use messages can contain a reply to the user.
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
    if (splitFinalAssistantBlocks(message).answerBlocks.some((block) =>
      block.type === "image" || (block.type === "text" && block.text.trim().length > 0)
    )) answers.push(idx);
  }
  if (lastError > (answers.at(-1) ?? -1)) answers.push(lastError);
  if (!answers.length && lastAssistant !== -1) answers.push(lastAssistant);
  return answers;
}

export function emptyCompletedReply(messages: AgentMessage[], userIndex: number) {
  const last = messages.at(-1);
  if (last?.role !== "assistant" || last.stopReason !== "stop") return false;
  for (let i = userIndex + 1; i < messages.length; i++) {
    const item = messages[i];
    if (item.role !== "assistant") continue;
    if (item.errorMessage || item.content?.some(block => block.type === "image" ||
      (block.type === "text" && block.text.trim()))) return false;
  }
  return true;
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
// A tool-use stop reason describes execution, not whether prose is safe to hide.
const presentation = new WeakMap<AssistantMessage, { body: AssistantMessage | null; work: AssistantMessage | null }>();
function visibleParts(message: AssistantMessage) {
  const cached = presentation.get(message);
  if (cached) return cached;
  const { answerBlocks: body, processBlocks } = splitFinalAssistantBlocks(message);
  const work = processBlocks
    .map(b => b.type === "thinking" && b.deferred ? { ...b, sourceBlockIndex: message.content.indexOf(b) } : b);
  const value = {
    body: !work.length ? message : body.length || message.errorMessage ? withAssistantBlocks(message, body) : null,
    work: work.length ? { ...withAssistantBlocks(message, work, { omitUsage: true }), errorMessage: undefined } : null,
  };
  presentation.set(message, value);
  return value;
}

export function ChatWindow({ syncHost, active = true, session, newSessionCwd, onAgentEnd, onSessionCreated, onSessionForked, modelsRefreshKey, chatInputRef, onBranchDataChange, onSystemPromptChange, onSessionStatsChange, onSessionStatsPanelOpen, onContextUsageChange }: Props) {
  const { soundEnabled, playDoneSound, unlockAudio } = useAudio();
  const isMobile = useIsMobile();
  const footer = useContext(HubStatusHost);
  const statusHost = footer ?? syncHost;
  const { display } = useConversationDisplay(session?.id ? "pi:" + session.id : undefined);
  const compact = display.mode === "compact";
  const [syncOpen, setSyncOpen] = useState(false);
  const syncRoot = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!syncOpen) return;
    const outside = (event: PointerEvent) => {
      if (!syncRoot.current?.contains(event.target as Node)) setSyncOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSyncOpen(false);
        syncRoot.current?.querySelector("button")?.focus();
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [syncOpen]);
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
  const inHub = !!useWorkspaceScope().workspaceMachine();
  const wrappedOnAgentEnd = useCallback(() => {
    if (soundEnabledRef.current && (!inHub || !hubSoundAvailable())) {
      // Standalone or an older Hub without foreground sound delivery.
      if (!inHub || !navigator.serviceWorker) playDoneSoundRef.current();
      else void navigator.serviceWorker.getRegistration("/")
        .then(worker => worker?.pushManager?.getSubscription())
        .then(subscription => { if (!subscription) playDoneSoundRef.current(); })
        .catch(() => {});
    }
    onAgentEnd?.();
  }, [inHub, onAgentEnd]);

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
  useDisplayAnchor(scrollContainerRef, session?.id ? "pi:" + session.id : undefined);
  const newReplies = useNewReplies(scrollContainerRef, session?.id, readingHistory && !loading, entryIds.at(-1));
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
      return { entryId, message: message as UserMessage, index: i };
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
    if (!active || !sessionBusy) return;
    return registerAbortHandler(handleAbort);
  }, [active, sessionBusy, handleAbort]);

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
  const followUps = useFollowUps("pi", session?.id, session?.cwd);
  const enqueuePi = async (text: string) => await followUps.append({ text, images: [] }) ? null : "Check the shared queue before retrying";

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

  const botSourceId = session?.id ?? "", botSourceCwd = session?.cwd ?? newSessionCwd ?? "", botSourceTitle = session ? getSessionDisplayTitle(session) : "";
  const chatSource = useMemo<BotHandoffSource>(() => ({ engine: "pi", sessionId: botSourceId, cwd: botSourceCwd, title: botSourceTitle }), [botSourceCwd, botSourceId, botSourceTitle]);
  const chatInputElement = (
    <ChatSource.Provider value={chatSource}><OutlineContext.Provider value={() => visibleMessages.flatMap((message, index) => {
      const text = getUserInputText(message);
      return text ? [{ text, jump: done => done(revealPrompt(messageRefs.current[index])) }] : [];
    })}>
    <HubStatusHost.Provider value={active ? footer : null}>
    {active && <InterruptedTurn kind="pi" id={session?.id} disabled={sessionBusy || loading || !!error || !data} send={handleSend} />}
    <FollowUps key={followUps.key} model={followUps} />
    <RunStatus key={session?.id} running={sessionBusy} queued={(followUps.queue?.items.length ?? 0) + (queuedMessages?.steering.length ?? 0) + (queuedMessages?.followUp.length ?? 0)} />
    <ChatInput
      ref={chatInputRef}
      onSend={handleSend}
      onAbort={handleAbort}
      onForkCurrent={session && !loading && !error ? handleForkCurrent : undefined}
      isForking={forkingEntryId !== null}
      onSteer={agentRunning ? handleSteer : undefined}
      onFollowUp={agentRunning ? followUps.enabled ? enqueuePi : handleFollowUp : undefined}
      onPromptWithStreamingBehavior={agentRunning ? (message, behavior, images) =>
        followUps.enabled && behavior === "followUp" ? enqueuePi(message) : handlePromptWithStreamingBehavior(message, behavior, images) : undefined}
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
    </HubStatusHost.Provider>
    <ChatDestination />
    </OutlineContext.Provider></ChatSource.Provider>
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
        <ActiveTurn.Provider key={keyPrefix + "-turn-" + stableKey} value={sessionBusy && idx > lastAnchorIdx}>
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
        </ActiveTurn.Provider>
      );
      if (!isVisible || options.attachRef === false || currentRefIdx === undefined) return view;
      return (
        <div
          key={`${keyPrefix}-${stableKey}`}
          data-entry-id={entryIds[idx] ?? undefined}
          data-prompt={messages[idx].role === "user" ? "" : undefined}
          data-readable={messages[idx].role === "user" || messages[idx].role === "assistant" ? "" : undefined}
          className="[content-visibility:auto] [contain-intrinsic-size:auto_480px]"
          ref={attachVisibleRef(idx, currentRefIdx)}
        >
          <ReadingWindow enabled={!display.keepLoaded && messages.length > 250 && idx < messages.length - 12 &&
              (msg.role === "user" || (msg.role === "assistant" && msg.content.every(block => block.type === "text" && !/[\x60\[<]/.test(block.text))))}>
            {view}
          </ReadingWindow>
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
      const lastAnswerIdx = isLiveTail ? undefined : turnAnswerIndices(messages, userIdx, endIdx).at(-1);
      rendered.push(renderMessage(userIdx));
      let group: { index: number; work: AssistantMessage; steps: Step[] }[] = [];
      function flush() {
        if (!group.length) return;
        const entries = group;
        group = [];
        const first = entries[0].index;
        rendered.push(<div key={"work-" + stableMessageKey(first, entryIds)} data-entry-id={visibleParts(messages[first] as AssistantMessage).body ? undefined : entryIds[first]}
          ref={el => {
            for (const { index } of entries) {
              const ref = visibleRefIndexByMessage.get(index);
              if (ref !== undefined && !visibleParts(messages[index] as AssistantMessage).body) messageRefs.current[ref] = el;
            }
          }}>
          <WorkSummary memoryKey={session?.id && entryIds[first] ? JSON.stringify(["pi", session.id, entryIds[first]]) : undefined} steps={entries.flatMap(row => row.steps)}>
            {entries.map(({ index, work }) => renderMessage(index, { attachRef: false, keyPrefix: "step", messageOverride: work, showTimestamp: false }))}
          </WorkSummary>
        </div>);
      }
      for (let i = userIdx + 1; i < endIdx; i++) {
        const item = messages[i];
        if (item.role === "toolResult") continue; // rendered with the call
        if (!compact || item.role !== "assistant" || item.errorMessage || (item.content ?? []).some(b =>
          b.type === "toolCall" && (!toolResultsMap.has(b.toolCallId) || toolResultsMap.get(b.toolCallId)?.isError))) {
          flush();
          rendered.push(renderMessage(i));
          continue;
        }
        // A single process summary cannot represent text on both sides of a call.
        const order = item.content.map(b => b.type === "toolCall" || b.type === "thinking" ? "w" : "b").join("");
        if (/b+w+b|w+b+w/.test(order)) {
          flush();
          rendered.push(renderMessage(i));
          continue;
        }
        const { body, work } = visibleParts(item);
        const before = body && order.startsWith("b");
        if (body && before) { flush(); rendered.push(renderMessage(i, { messageOverride: body })); }
        if (work) group.push({ index: i, work, steps: work.content.map(b => {
          if (b.type !== "toolCall") return { name: "thinking" };
          const details = toolResultsMap.get(b.toolCallId)?.details as { durationMs?: number } | undefined;
          const durationMs = details?.durationMs;
          return { ...step(b.toolName, b.input), ...(typeof durationMs === "number" && durationMs > 0 && { durationMs }) };
        }) });
        if (body && !before) { flush(); rendered.push(renderMessage(i, { messageOverride: body })); }
      }
      flush();
      if (lastAnswerIdx === undefined) { idx = endIdx; continue; }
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
        {canRegenerate && lastUserTurn && !streamState.isStreaming &&
          emptyCompletedReply(messages, lastUserTurn.index) && (
          <div role="status" className="my-2 text-center text-xs text-text-muted">
            This turn ended without a reply. Check any tool results before retrying.
          </div>
        )}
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
    compact, display.keepLoaded, messages, entryIds, streamState.isStreaming, sessionBusy, isNew, forkingEntryId, handleFork, handleNavigate,
    handleEditContent, messageCwd, modelNames, session?.id, hasOlderMessages, loadingOlderMessages, handleOpenFile,
    canRegenerate, lastUserTurn, regenerating, handleRegenerate, loadOlderFailed, handleRetryLoadOlder, sentinelRef, messageRefs,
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
  const refreshAction = (
    <button type="button" className="min-h-8 shrink-0 px-1 text-text disabled:opacity-50"
      data-hint={differentTip ? "Return to the latest message" : "Refresh session · Check this machine for new messages"}
      aria-label={compactRefresh ? "Refresh session" : undefined}
      title={compactRefresh ? "Refresh session" : undefined}
      disabled={syncCheck.status === "checking" || bashRunning}
      onClick={() => void showLatestMessages()}>
      {differentTip ? "Show latest" : compactRefresh ? <RefreshCw aria-hidden="true" size={14} /> : "Resync"}
    </button>
  );
  const syncMarker = data && !keepHistory && (
    <div ref={syncRoot} aria-label="Session sync" role="group" data-status={differentTip ? "history" : running && syncCheck.status === "verified" ? "running" : syncCheck.status}
      className="pi-sync-marker flex items-center gap-1 text-xs text-text-muted">
      <button className="sync-disclosure" type="button" aria-label="Sync details" aria-expanded={syncOpen}
        data-hint={syncLabel + " · Sync details"} onClick={() => setSyncOpen(open => !open)}>
        <span className="sync-light" data-tone={syncCheck.status === "failed" ? "failed" : differentTip ? "behind" : syncCheck.status} />
        {machineName && <strong className="max-w-24 truncate">{machineName}</strong>}
        {(differentTip || syncCheck.status === "failed") && syncLabel}
      </button>
      <DeliveryStatus value={delivery} />
      <div className="pi-sync-info" hidden={!syncOpen}>
        <strong>{syncLabel}</strong>
        <span>Current <code>{activeLeafId ?? "—"}</code></span>
        {differentTip && data.leafId === activeLeafId && data.messagesToTip !== undefined && <span>{data.messagesToTip} newer messages</span>}
        {differentTip && <span>Latest <code>{data.latestLeafId ?? "—"}</code></span>}
      {active && <DevicePositions open={syncOpen} conversation={session ? "pi:"+session.id : undefined} cursor={()=>activeLeafId ?? ""}/> }
        {syncOpen && session?.id && <SharedReading conversation={"pi:" + session.id} />}
        {syncCheck.ms !== undefined && <span>{syncCheck.reload ? "Session reload" : "Revision check"} · {syncCheck.ms} ms</span>}
        {syncCheck.at && <span>Last checked <time>{new Date(syncCheck.at).toLocaleTimeString("en-GB", { hourCycle: "h23" })}</time></span>}
        {!isMobile && !differentTip && refreshAction}
      </div>
      {(isMobile || differentTip) && refreshAction}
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
      {!isMobile && active && statusHost && syncMarker && createPortal(syncMarker, statusHost)}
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
            {/* As wide as the message box, which has the same margins. */}
            <div style={{ padding: `0 ${isMobile ? CHAT_COLUMN_PADDING : CHAT_INPUT_RIGHT_PADDING}px 0 ${CHAT_COLUMN_PADDING}px` }}>
              <DevTaskCard cwd={session?.cwd ?? newSessionCwd ?? ""} sessionId={sessionIdRef.current} active={active} models={modelList} thinkingLevels={modelThinkingLevels} mainModel={devTaskMainModel} />
              {active && <BotStrip engine="pi" cwd={session?.cwd ?? newSessionCwd ?? ""} sessionId={sessionIdRef.current} />}
              {active && devTaskCwd && !isBotWorkspace(devTaskCwd) && <ChatDock engine="pi" cwd={devTaskCwd} sessionId={sessionIdRef.current} isMobile={isMobile} />}
            </div>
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
        <div ref={scrollContainerRef} data-reading-viewport="" className="flex-1 overflow-y-auto pt-4 [scrollbar-width:none]">
          <div style={{ padding: `0 ${CHAT_COLUMN_PADDING}px` }}>
            <div style={{ maxWidth: 820, margin: "0 auto" }}>
              <ExtensionStatusBar statuses={extensionStatuses} />
              <ExtensionWidgets widgets={aboveEditorWidgets} />

            <DisplayContext.Provider value={display}>
            {renderedMessages}
            {!isCompacting && streamState.isStreaming && streamState.streamingMessage && (
              <MessageView message={streamState.streamingMessage as AgentMessage} isStreaming modelNames={modelNames} cwd={messageCwd} onOpenFile={handleOpenFile} isCoarsePointer={isCoarsePointer} />
            )}

            </DisplayContext.Provider>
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

            {agentRunning && !isMobile && (
              <div style={{ height: scrollContainerRef.current ? scrollContainerRef.current.clientHeight : "80vh" }} />
            )}

            <div ref={messagesEndRef} />
            </div>
          </div>
        </div>
        {active && session?.id && !differentTip && !loading && data && <ReadingMarker key={session.id}
          viewport={scrollContainerRef} conversation={"pi:" + session.id} tail={entryIds.at(-1) ?? undefined} />}
        {readingHistory && (
          <button type="button" aria-label="Jump to bottom" onClick={() => scrollToBottom("instant")}
            className="absolute right-3 bottom-3 min-h-10 rounded-full border border-border px-3 text-xs text-text shadow-sm"
            style={{ background: "var(--bg)" }}>
            ↓ {newReplies > 0 && (newReplies+" new · ")}{extensionDialog ? "Waiting for input" : error ? "Request failed" : sessionBusy ? "Running" : "Jump to bottom"}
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
            {active && <BotStrip engine="pi" cwd={session?.cwd ?? newSessionCwd ?? ""} sessionId={sessionIdRef.current} />}
            <PiSubAgents key={sessionIdRef.current} sessionId={sessionIdRef.current} agents={subAgents} onChange={setSubAgents} />
            {subAgentModels.length > 0 && <section className="pi-subagent-models" aria-label="Pi sub-agent models"><strong>Sub-agents</strong><SubAgentModels rows={subAgentModels} /></section>}
            <PiReplyNotice sessionId={sessionIdRef.current} messages={messages} busy={agentRunning || isCompacting || bashRunning} onView={() => void showLatestMessages()} />
            <div className={isMobile ? "pi-mobile-actions" : undefined}>
              {active && devTaskCwd && !isBotWorkspace(devTaskCwd) && <ChatDock engine="pi" cwd={devTaskCwd} sessionId={sessionIdRef.current} isMobile={isMobile} />}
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
