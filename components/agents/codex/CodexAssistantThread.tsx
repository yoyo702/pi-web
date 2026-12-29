"use client";

import { ChatDestination } from "@/components/ChatDestination";
import { useNewReplies } from "@/hooks/useNewReplies";
import { ActiveTurn, DisplayContext, InlineThinking, useDisplayAnchor, useConversationDisplay } from "@/components/ConversationDisplay";
import { useHubEmbed } from "@/hooks/useHubEmbed";
import { RunStatus } from "@/components/hub/HubStatus";
import { HubStatusHost } from "@/components/ChatSync";
import { Children } from "react";
import { OutlineContext, revealPrompt } from "@/components/composer/ConversationTools";
import { ReadingMarker } from "@/components/ReadingMarker";
import { WorkSummary } from "@/components/WorkSummary";
import { finishedStep, type Step } from "@/lib/work-summary";
import { readingAnchor, useReadingPosition } from "@/hooks/useReadingPosition";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { FollowUps, useFollowUps } from "@/components/composer/FollowUps";
import { chatQueueStoreFor, type ChatQueue } from "@/lib/chat-queue-store";

import { AssistantRuntimeProvider, MessagePrimitive, ThreadPrimitive, useAuiState, useExternalStoreRuntime, useMessagePartText, type AppendMessage, type ThreadMessage } from "@assistant-ui/react";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { TurnChanges } from "../../TurnChanges";
import { agentTurnSummaries } from "@/lib/agents/turn-changes";
import type { TurnFileChange } from "@/lib/turn-changes";
import { agentsCallTitle, type CodexConversationItem } from "@/lib/agents/codex-conversation";
import { EMPTY_CHAT_QUEUE } from "@/lib/chat-queue-store";
import { type ChatDraftImage } from "@/lib/draft-store";
import type { AgentMessage, AssistantMessage, BashExecutionMessage, ToolResultMessage, UserMessage } from "@/lib/types";
import { CODEX_CHAT_PERMISSION_OPTIONS, type PermissionOption } from "@/lib/chat-permissions";
import { MessageView } from "../../MessageView";
import { useCoarsePointer } from "@/hooks/useIsMobile";
import type { ComposerHandle } from "@/components/composer/Composer";
import { DropOverlay } from "@/components/composer/DropOverlay";
import { useDragDrop } from "@/hooks/useDragDrop";
import { AgentComposer, type AgentModelOption, type SlashCommand } from "../AgentComposer";
import { CodexAgentsCard } from "./CodexAgentsCard";
import { CodexRequestCard, type CodexRequestAnswer, type CodexServerRequest } from "./CodexRequestCard";

function dateFor(messageDates: Map<string, Date>, id: string) { let value = messageDates.get(id); if (!value) { value = new Date(); messageDates.set(id, value); } return value; }
const ChatActionsContext = createContext<{ cwd?: string; expandDetails: boolean; liveThinking?: string; activeThoughts?: Set<string>; onRetry: (text: string) => void; onQuote: (text: string) => void; onEdit: (text: string) => void; onOpenFile?: (path: string) => void; forkTargets?: Map<string, string>; onForkFrom?: (itemId: string) => void; toolDetail?: (item: CodexConversationItem) => ReactNode }>({ expandDetails: false, onRetry: () => undefined, onQuote: () => undefined, onEdit: () => undefined });

type ChangeSource = { provider: "codex" | "claude"; sessionId: string };
const RecordedTurnsContext = createContext<(ChangeSource & { cwd: string; summaries: Map<string, TurnFileChange[]> }) | null>(null);

function messagesFrom(messageDates: Map<string, Date>, items: CodexConversationItem[], compact: boolean, summaries?: Map<string, TurnFileChange[]>): readonly ThreadMessage[] {
  const seenMessages = new Set<string>();
  const visibleItems = [...items].reverse().filter(item => {
    // Text is not an identity. Two valid replies can differ only in code
    // indentation. Only coalesce replay of the same message id.
    if (item.kind === "message") {
      if ((item.role === "assistant" && !item.text.trim()) || seenMessages.has(item.id)) return false;
      seenMessages.add(item.id);
      return true;
    }
    return item.kind !== "reasoning" || !!(item.summary || item.content).trim();
  }).reverse().filter((item, index, all) => {
    const previous = all[index - 1];
    return item.kind !== "plan" || previous?.kind !== "plan" || item.text.trim() !== previous.text.trim();
  });
  const groups = new Map<string, { items: CodexConversationItem[]; steps: Step[] }>();
  let group: { items: CodexConversationItem[]; steps: Step[] } | undefined;
  const rows = visibleItems.filter(item => {
    const action = summaries?.has(item.id) || (!compact && item.kind === "reasoning") ? null : finishedStep(item);
    if (!action) { group = undefined; return true; }
    if (!group) {
      group = { items: [], steps: [] };
      groups.set(item.id, group);
    }
    group.items.push(item);
    group.steps.push(action);
    return group.items.length === 1;
  });
  return rows.map((item) => {
    if (item.kind === "message" && item.role === "user") return { id: item.id, createdAt: dateFor(messageDates, item.id), role: "user" as const, content: [{ type: "text" as const, text: item.text }], attachments: [], metadata: { custom: { codexItem: item } } };
    const text = item.kind === "message" ? item.text : item.kind === "command" ? item.command : item.kind === "fileChange" ? item.files.join("\n") : item.kind === "reasoning" ? item.summary || item.content : item.kind === "plan" ? item.text : item.kind === "tool" ? item.title : item.kind === "toolCall" ? item.toolName : item.kind === "todo" ? item.steps.map((step) => step.text).join("\n") : item.kind === "agents" ? [agentsCallTitle(item), ...item.agents.map((agent) => agent.name ?? agent.id)].join("\n") : item.text;
    return { id: item.id, createdAt: dateFor(messageDates, item.id), role: "assistant" as const, content: [{ type: "text" as const, text }], status: { type: "complete" as const, reason: "stop" as const }, metadata: { unstable_state: null, unstable_annotations: [], unstable_data: [], steps: [], custom: { codexItem: item, group: groups.get(item.id) } } };
  });
}
function StyledText() {
  const role = useAuiState(state => state.message.role);
  const { codexItem, group } = useAuiState(state => state.message.metadata.custom) as {
    codexItem?: CodexConversationItem; group?: { items: CodexConversationItem[]; steps: Step[] };
  };
  const part = useMessagePartText();
  const { expandDetails } = useContext(ChatActionsContext);
  const source = useContext(RecordedTurnsContext);
  if (group) return <WorkSummary key={String(expandDetails)} memoryKey={source && codexItem ? JSON.stringify([source.provider, source.sessionId, codexItem.id, expandDetails]) : undefined} steps={group.steps} expanded={expandDetails}>
    {group.items.map(item => <ItemView key={item.id} item={item} text="" role="assistant" />)}
  </WorkSummary>;
  return <ItemView role={role} text={part.text} item={codexItem} />;
}
function ItemView({ role, text, item }: { role: string; text: string; item?: CodexConversationItem }) {
  const isCoarsePointer = useCoarsePointer();
  const { cwd, expandDetails, liveThinking, activeThoughts, onEdit, onOpenFile, forkTargets, onForkFrom, toolDetail } = useContext(ChatActionsContext);
  if (item?.kind === "command") {
    const message: BashExecutionMessage = { role: "bashExecution", command: item.command, output: item.output ?? "", exitCode: item.exitCode ?? undefined, cancelled: item.status === "cancelled" };
    return <div className="codex-aui-pi-message"><MessageView isCoarsePointer={isCoarsePointer} message={message} cwd={cwd} onOpenFile={onOpenFile} /></div>;
  }
  if (item?.kind === "reasoning") {
    const thinking = item.summary || item.content;
    if (!thinking.trim()) return null;
    return <ActiveTurn.Provider value={!!activeThoughts?.has(item.id)}>
      <InlineThinking text={thinking} live={liveThinking === item.id} />
    </ActiveTurn.Provider>;
  }
  if (item?.kind === "plan" || item?.kind === "review") {
    const message: AssistantMessage = { role: "assistant", content: [{ type: "text", text: item.text }], model: "", provider: "" };
    return <div className="codex-aui-pi-message"><MessageView isCoarsePointer={isCoarsePointer} message={message} isStreaming={item.kind === "plan" && item.streaming} cwd={cwd} onOpenFile={onOpenFile} /></div>;
  }
  if (item?.kind === "tool") {
    const message: AssistantMessage = { role: "assistant", content: [{ type: "toolCall", toolCallId: item.id, toolName: item.title || "tool", input: {} }], model: "", provider: "" };
    const result: ToolResultMessage = { role: "toolResult", toolCallId: item.id, toolName: item.title || "tool", content: [{ type: "text", text: item.output ?? (item.done ? "(no output)" : "Running…") }] };
    return <div className="codex-aui-pi-message"><MessageView isCoarsePointer={isCoarsePointer} message={message} isStreaming={!item.done} toolResults={new Map([[item.id, result]])} cwd={cwd} onOpenFile={onOpenFile} /></div>;
  }
  if (item?.kind === "toolCall") {
    const message: AssistantMessage = { role: "assistant", content: [{ type: "toolCall", toolCallId: item.id, toolName: item.toolName, input: item.input }], model: "", provider: "" };
    const result = { role: "toolResult", toolCallId: item.id, toolName: item.toolName, isError: item.isError, content: [{ type: "text", text: item.output || "(no output)" }], ...(item.diff ? { details: { diff: item.diff } } : {}) } as ToolResultMessage;
    return <div className="codex-aui-pi-message"><MessageView isCoarsePointer={isCoarsePointer} message={message} isStreaming={!item.done} toolResults={item.done ? new Map([[item.id, result]]) : undefined} cwd={cwd} onOpenFile={onOpenFile} />{toolDetail?.(item)}</div>;
  }
  if (item?.kind === "todo") return <TodoList item={item} />;
  if (item?.kind === "agents") return <CodexAgentsCard item={item} />;
  if (item?.kind === "notice") return <div className={`codex-aui-item-notice${item.tone === "error" ? " is-error" : ""}`} role={item.tone === "error" ? "alert" : undefined}>{item.text}</div>;
  if (item?.kind === "fileChange") {
    const path = item.files.length === 1 ? item.files[0] : `${item.files.length} files`;
    const message: AssistantMessage = { role: "assistant", content: [{ type: "toolCall", toolCallId: item.id, toolName: "edit", input: { path } }], model: "", provider: "" };
    const result = { role: "toolResult", toolCallId: item.id, toolName: "edit", ...(item.isError ? { isError: true } : {}), content: [{ type: "text", text: item.files.length ? item.files.join("\n") : "(no files reported)" }], ...(item.diff ? { details: { diff: item.diff } } : {}) } as ToolResultMessage;
    return <div className="codex-aui-pi-message"><MessageView isCoarsePointer={isCoarsePointer} message={message} isStreaming={!item.done} toolResults={item.done ? new Map([[item.id, result]]) : undefined} cwd={cwd} onOpenFile={onOpenFile} />{expandDetails && item.files.length > 0 && <div className="codex-aui-file-links">{item.files.map((file) => <button type="button" key={file} onClick={() => onOpenFile?.(file)}>{file}</button>)}</div>}</div>;
  }
  if (item && item.kind !== "message") return null;
  if (!text.trim()) return null;
  const message: AgentMessage = role === "user"
    ? { role: "user", content: text } satisfies UserMessage
    : { role: "assistant", content: [{ type: "text", text }], model: "", provider: "" } satisfies AssistantMessage;
  // Forking from a user message keeps the turns before it; the fork's entry id is this item's id.
  const canFork = role === "user" && item && forkTargets?.has(item.id) && onForkFrom;
  return <div className="codex-aui-pi-message"><MessageView isCoarsePointer={isCoarsePointer} message={message} isStreaming={item?.kind === "message" && item.streaming} cwd={cwd} onOpenFile={onOpenFile} onEditContent={role === "user" ? onEdit : undefined} entryId={canFork ? item?.id : undefined} onFork={canFork ? onForkFrom : undefined} /></div>;
}
const TODO_MARKS = { pending: "○", inProgress: "◐", completed: "●" } as const;
const TODO_LABELS = { pending: "pending", inProgress: "in progress", completed: "done" } as const;
function TodoList({ item }: { item: Extract<CodexConversationItem, { kind: "todo" }> }) {
  const done = item.steps.filter((step) => step.status === "completed").length;
  return <section className="codex-aui-todo" aria-label="Tasks">
    <header><strong>Tasks</strong><span>{done}/{item.steps.length} done</span></header>
    {item.explanation && <p>{item.explanation}</p>}
    <ol>{item.steps.map((step, index) => <li key={index} className={`is-${step.status}`} aria-label={`${step.text} (${TODO_LABELS[step.status]})`}><span aria-hidden="true">{TODO_MARKS[step.status]}</span><span>{step.text}</span></li>)}</ol>
  </section>;
}
function StyledMessage() {
  const source = useContext(RecordedTurnsContext);
  const custom = useAuiState((state) => state.message.metadata.custom) as { codexItem?: CodexConversationItem };
  const item = custom.codexItem;
  const files = item && source?.summaries.get(item.id);
  return <MessagePrimitive.Root data-prompt={item?.kind === "message" && item.role === "user" ? "" : undefined} data-entry-id={item?.id} data-readable={item?.kind === "message" && !item.pending && !item.streaming ? "" : undefined} className="codex-aui-message"><MessagePrimitive.Parts components={{ Text: StyledText }} />{files && source && item && <TurnChanges files={files} provider={source.provider} sessionId={source.sessionId} replyEntryId={item.id} cwd={source.cwd} />}</MessagePrimitive.Root>;
}
const CODEX_SLASH_COMMANDS = ["/model", "/review", "/compact"];
const NO_FORK_TARGETS = new Map<string, string>();
export type { PermissionOption, SlashCommand };
function QueueControls({ draftKey, queue, running }: { draftKey: string; queue: ChatQueue; running: boolean }) {
  const { removeQueued, updateChatQueue, subscribeChatQueues, isSending } = chatQueueStoreFor(useWorkspaceScope());
  const sending = useSyncExternalStore(subscribeChatQueues, () => isSending(draftKey), () => false);
  const [undo, setUndo] = useState<ReturnType<typeof removeQueued>>();
  useEffect(() => {
    if (!undo) return;
    if (queue !== undo.remaining) { setUndo(undefined); return; }
    const timer = window.setTimeout(() => setUndo(undefined), 8000);
    return () => clearTimeout(timer);
  }, [queue, undo]);
  const canUndo = undo && queue === undo.remaining;
  if (!queue.items.length && !canUndo) return null;
  return <div className="codex-aui-queue" role={queue.failed ? "alert" : undefined}>
    <div className="codex-aui-queue-head">
      <span>{queue.items.length ? queue.items.length + " queued" + (sending ? " · sending…" : queue.failed ? " · sending failed" : queue.paused ? " · paused" : " · sends after this reply") : "Queue cleared"}</span>
      {canUndo && <button type="button" onClick={() => { undo.restore(running); setUndo(undefined); }}>Undo</button>}
      {(queue.failed || queue.paused) && <button type="button" onClick={() => updateChatQueue(draftKey, current => ({ ...current, failed: false, paused: false }))}>Retry</button>}
      {queue.items.length > (sending ? 1 : 0) && <button type="button" onClick={() => setUndo(removeQueued(draftKey, queue))}>{sending ? "Clear pending" : "Clear"}</button>}
    </div>
    {queue.items.length > 0 && <ol className="codex-aui-queue-list" aria-label="Queued messages">
      {queue.items.map((item, index) => <li key={index} title={item.text}>
        <span>{item.text || "Image"}{item.images.length > 0 && item.text ? " · " + item.images.length + " image" + (item.images.length === 1 ? "" : "s") : ""}</span>
        {sending && index === 0 ? <small role="status">Sending…</small> : <button type="button" aria-label={"Remove queued message " + (index + 1)} title="Remove" onClick={() => setUndo(removeQueued(draftKey, queue, index))}>×</button>}
      </li>)}
    </ol>}
  </div>;
}

export function CodexAssistantThread({ active, contextUsage, startedAt, findingAnchor = false, changeSource, aboveComposer, items, maxImageBytes = 5 * 1024 * 1024, running, loaded = true, approvals, requestCards, canSteer = true, slashCommands = CODEX_SLASH_COMMANDS, permissionOptions = CODEX_CHAT_PERMISSION_OPTIONS, cwd, draftKey, modelLabel, modelValue, modelOptions, modelMenuRequest, customModel, livePermissions, reasoningEffort, serviceTier, approvalPolicy, approvalLabel, activityLabel, activityDetail, noticeLabel, contextLabel, forkDisabled, turnOrder, forkPoints, toolDetail, onModelChange, onReasoningEffortChange, onServiceTierChange, onApprovalPolicyChange, onFork, onForkFrom, onSend, onSteer, onStop, onApproval, onOpenFile }: { active?: boolean; contextUsage?: { used: number; limit?: number } | null; startedAt?: number | null; findingAnchor?: boolean; changeSource?: ChangeSource; aboveComposer?: ReactNode; items: CodexConversationItem[]; /** Largest image file the composer attaches. */ maxImageBytes?: number; running: boolean; /** Whether `running` is known yet; queued messages wait until it is. */ loaded?: boolean; approvals?: CodexServerRequest[]; /** Rendered after the messages, like `approvals`. */ requestCards?: ReactNode; canSteer?: boolean; slashCommands?: SlashCommand[]; permissionOptions?: PermissionOption[]; cwd?: string; draftKey: string; modelLabel: string; modelValue: string; modelOptions: AgentModelOption[]; modelMenuRequest?: number; customModel?: boolean; livePermissions?: boolean; reasoningEffort: string; serviceTier: string; approvalPolicy: string; approvalLabel: string; /** What the running turn is doing; shortened until clicked. */ activityLabel?: string; /** Shown after it, never cut off (e.g. how long the turn has run). */ activityDetail?: ReactNode; noticeLabel?: string; contextLabel?: string; forkDisabled: boolean; /** The thread's turn ids in order; a user message that starts a later turn can be forked from. */ turnOrder?: string[]; /** Instead of `turnOrder`: the user messages that can be forked from, by item id, and their fork targets. */ forkPoints?: Map<string, string>; /** Shown under a tool call (Claude's sub-agent steps). */ toolDetail?: (item: CodexConversationItem) => ReactNode; onModelChange: (model: string) => void; onReasoningEffortChange: (effort: string) => void; onServiceTierChange: (tier: string) => void; onApprovalPolicyChange: (policy: string) => void; onFork?: () => void; /** Forks the turns through `lastTurnId` (or a `forkPoints` target); `text` is the message forked from. */ onForkFrom?: (lastTurnId: string, text: string) => void; onSend: (text: string, images?: ChatDraftImage[]) => Promise<boolean>; onSteer: (text: string, images: ChatDraftImage[]) => Promise<"steered" | "queue" | "failed">; onStop: () => Promise<void>; onApproval?: (requestId: string, answer: CodexRequestAnswer) => void; onOpenFile?: (path: string) => void }) {
  const scope = useWorkspaceScope();
  const { subscribeChatQueues, getChatQueue, moveChatQueue, pauseStaleChatQueue, claimChatQueueSend, finishChatQueueSend, updateChatQueue } = chatQueueStoreFor(scope);
  const { display } = useConversationDisplay(changeSource ? draftKey : undefined);
  const compact = display.mode === "compact";
  const expandDetails = display.mode === "detailed";
  const last = items.at(-1);
  const liveThinking = running && last?.kind === "reasoning" ? last.id : undefined;

  const [visibleCount, setVisibleCount] = useState(300);
  const host = useContext(HubStatusHost);
  const anchor = useMemo(() => readingAnchor(scope.workspaceTabStorage, draftKey), [scope, draftKey]);
  const anchorIndex = useMemo(() => anchor && loaded ? items.findIndex(item => item.id === anchor) : -1, [anchor, loaded, items]);
  const shown = Math.max(visibleCount, anchorIndex < 0 ? 0 : items.length - anchorIndex);
  const visibleItems = useMemo(() => items.slice(-shown), [items, shown]);
  const changeProvider = changeSource?.provider, changeSessionId = changeSource?.sessionId;
  const recordedTurns = useMemo(() => changeProvider && changeSessionId && cwd && loaded ? { provider: changeProvider, sessionId: changeSessionId, cwd, summaries: agentTurnSummaries(items, cwd, running) } : null, [changeProvider, changeSessionId, cwd, loaded, items, running]);
  const messageDates = useMemo(() => new Map<string, Date>(), []);
  const sourceMessages = useMemo(() => messagesFrom(messageDates, visibleItems, compact, recordedTurns?.summaries), [messageDates, visibleItems, compact, recordedTurns]);
  const [messages, setMessages] = useState<readonly ThreadMessage[]>(sourceMessages);
  const queue = useSyncExternalStore(subscribeChatQueues, () => getChatQueue(draftKey), () => EMPTY_CHAT_QUEUE);
  const followUps = useFollowUps(changeProvider, changeSessionId, cwd);
  const { enabled: shared, append } = followUps;
  const enqueue = useCallback(async (message: { text: string; images: ChatDraftImage[] }) => {
    if (shared) return append(message, changeProvider === "claude"
      ? { model: modelValue, permissionMode: approvalPolicy }
      : { model: modelValue, approvalPolicy, effort: reasoningEffort, serviceTier });
    updateChatQueue(draftKey, current => ({ ...current, items: [...current.items, message] }));
    return true;
  }, [shared, append, changeProvider, modelValue, approvalPolicy, reasoningEffort, serviceTier, updateChatQueue, draftKey]);
  useEffect(() => setMessages(sourceMessages), [sourceMessages]);
  const onNew = useCallback(async (message: AppendMessage) => { const text = message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n").trim(); if (text) await onSend(text); }, [onSend]);
  const runtime = useExternalStoreRuntime<ThreadMessage>({ messages, isRunning: running, onNew, setMessages });
  const viewportRef = useRef<HTMLDivElement>(null);
  useDisplayAnchor(viewportRef, changeSource ? draftKey : undefined);
  const followRef = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const newReplies = useNewReplies(viewportRef, draftKey, showJump && loaded, messages.at(-1)?.id);
  useReadingPosition(viewportRef, draftKey, !findingAnchor && loaded && messages.length > 0 && (!anchor || anchorIndex < 0 || messages.some(message => message.id === anchor)), followRef, setShowJump);
  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => { const viewport = viewportRef.current; if (!viewport) return; viewport.scrollTo({ top: viewport.scrollHeight, behavior }); followRef.current = true; setShowJump(false); }, []);
  useEffect(() => { if (!followRef.current) { setShowJump(true); return; } const frame = requestAnimationFrame(() => { if (followRef.current && !findingAnchor) scrollToBottom(items.length ? "smooth" : "auto"); }); return () => cancelAnimationFrame(frame); }, [approvals, findingAnchor, items, requestCards, running, scrollToBottom]);
  // A new chat's key changes when it gets its thread/session id; bring along
  // what was queued while the first message was in flight.
  const previousKeyRef = useRef(draftKey);
  useEffect(() => {
    const previous = previousKeyRef.current;
    previousKeyRef.current = draftKey;
    if (previous !== draftKey) moveChatQueue(previous, draftKey);
  }, [draftKey, moveChatQueue]);
  // A queue already there when the chat opens with no turn running waits for
  // Retry instead of sending stale messages. Checked once, when the chat has
  // loaded whether a turn runs (a chat that mounts again mid-turn is not
  // stale); declared before the send effect so that effect sees the pause in
  // the same commit.
  const staleCheckedRef = useRef(false);
  useEffect(() => {
    if (staleCheckedRef.current || !loaded) return;
    staleCheckedRef.current = true;
    if (!running) pauseStaleChatQueue(draftKey);
  }, [draftKey, loaded, pauseStaleChatQueue, running]);
  useEffect(() => {
    // Read the store, not the render snapshot: the effects above may have just changed it.
    const current = getChatQueue(draftKey);
    if (!loaded || running || !current.items.length || current.failed || current.paused || !claimChatQueueSend(draftKey)) return;
    const next = current.items[0];
    // finishChatQueueSend releases the lock before updating, so the re-render can send the next item.
    const settle = (sent: boolean) => finishChatQueueSend(draftKey, (latest) => {
      if (latest.items[0] !== next) return latest; // Cleared or changed meanwhile.
      return sent ? { items: latest.items.slice(1), failed: false } : { ...latest, failed: true };
    });
    onSend(next.text, next.images).then(settle, () => settle(false));
  }, [claimChatQueueSend, draftKey, finishChatQueueSend, getChatQueue, loaded, onSend, queue, running]);
  // The first user message of each turn after the first maps to the turn before it.
  const forkTargets = useMemo(() => {
    if (!onForkFrom || running || forkDisabled) return NO_FORK_TARGETS;
    if (forkPoints) return forkPoints;
    if (!turnOrder?.length) return NO_FORK_TARGETS;
    const targets = new Map<string, string>();
    const seen = new Set<string>();
    for (const item of items) {
      if (item.kind !== "message" || item.role !== "user" || !item.turnId || seen.has(item.turnId)) continue;
      seen.add(item.turnId);
      const index = turnOrder.indexOf(item.turnId);
      if (index > 0) targets.set(item.id, turnOrder[index - 1]);
    }
    return targets;
  }, [forkDisabled, forkPoints, items, onForkFrom, running, turnOrder]);
  // Stable, so memoized messages don't re-render on every streamed delta.
  const forkRef = useRef({ forkTargets, items, onForkFrom });
  useEffect(() => { forkRef.current = { forkTargets, items, onForkFrom }; });
  const onForkItem = useCallback((itemId: string) => {
    const { forkTargets: targets, items: current, onForkFrom: fork } = forkRef.current;
    const lastTurnId = targets.get(itemId);
    const item = current.find((candidate) => candidate.id === itemId);
    if (lastTurnId && item?.kind === "message") fork?.(lastTurnId, item.text);
  }, []);
  const activeThoughts = useMemo(() => {
    if (!running || !display.fold) return;
    const ids = new Set<string>();
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (item.kind === "message" && item.role === "user") break;
      if (item.kind === "reasoning") ids.add(item.id);
    }
    return ids;
  }, [running, display.fold, items]);
  const actions = useMemo(() => ({ cwd, expandDetails, liveThinking, activeThoughts, onRetry: (text: string) => { if (running) void enqueue({ text, images: [] }); else void onSend(text); }, onQuote: (text: string) => window.dispatchEvent(new CustomEvent("codex-draft-insert", { detail: { key: draftKey, text } })), onEdit: (text: string) => window.dispatchEvent(new CustomEvent("codex-draft-insert", { detail: { key: draftKey, text, replace: true } })), onOpenFile, forkTargets, onForkFrom: onForkItem, toolDetail }), [cwd, liveThinking, activeThoughts, draftKey, expandDetails, forkTargets, onForkItem, onOpenFile, onSend, running, toolDetail, enqueue]);
  const sentHistory = useMemo(() => items.flatMap((item) => item.kind === "message" && item.role === "user" && !item.pending ? [item.text] : []), [items]);
  const { machineName } = useHubEmbed();
  const composer = useRef<ComposerHandle>(null), { over, handlers } = useDragDrop(useCallback((files: File[]) => composer.current?.addFiles(files), []));
  const outline = () => items.flatMap((item, index) => {
    if (item.kind !== "message" || item.role !== "user" || !item.text) return [];
    return [{ text: item.text, jump: (done: (found: boolean) => void) => {
      followRef.current = false;
      setVisibleCount(count => Math.max(count, items.length - index));
      let frames = 0;
      const locate = () => {
        const el = viewportRef.current?.querySelector<HTMLElement>('[data-entry-id="' + CSS.escape(item.id) + '"]');
        if (el) done(revealPrompt(el));
        else if (viewportRef.current && ++frames < 30) requestAnimationFrame(locate);
        else done(false);
      };
      locate();
    }}];
  });
  return <DisplayContext.Provider value={display}><OutlineContext.Provider value={outline}><RecordedTurnsContext.Provider value={recordedTurns}><ChatActionsContext.Provider value={actions}><AssistantRuntimeProvider runtime={runtime}><ThreadPrimitive.Root className="codex-aui-thread" {...handlers}>{over && <DropOverlay />}<ThreadPrimitive.Viewport autoScroll={!anchor && !findingAnchor} scrollToBottomOnInitialize={!anchor} scrollToBottomOnThreadSwitch={!anchor} scrollToBottomOnRunStart={!showJump} ref={viewportRef} className="codex-aui-viewport" onScroll={() => { const viewport = viewportRef.current; if (!viewport) return; const nearBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 96; followRef.current = nearBottom; setShowJump(!nearBottom); }}>{items.length > shown && <button type="button" className="codex-aui-earlier" onClick={() => setVisibleCount((count) => Math.max(count, shown) + 300)}>Show {Math.min(300, items.length - shown)} earlier items</button>}<ThreadPrimitive.Messages>{() => <StyledMessage />}</ThreadPrimitive.Messages></ThreadPrimitive.Viewport>{showJump && <button type="button" className="codex-aui-jump" onClick={() => scrollToBottom()} aria-label="Latest">↓ {newReplies > 0 && (newReplies+" new · ")}{approvals?.length || Children.count(requestCards) ? "Waiting for input" : running ? "Running" : "Latest"}</button>}
    {active && loaded && changeSessionId && <ReadingMarker key={"reading:" + draftKey} viewport={viewportRef}
      conversation={draftKey} tail={JSON.stringify([messages.at(-1)?.id, running])} />}
    <FollowUps key={followUps.key} model={followUps} />
    <QueueControls key={draftKey} draftKey={draftKey} queue={queue} running={running} />
    {aboveComposer}
    {(!!approvals?.length || Children.toArray(requestCards).length > 0) && <aside className="approval-tray" aria-label="Pending requests">
      <div className="approval-origin">{[machineName, cwd].filter(Boolean).join(" · ")}</div>
      {approvals?.map((approval, index) => <CodexRequestCard key={approval.id} request={approval} position={index + 1} total={approvals.length} onAnswer={onApproval} />)}{requestCards}
    </aside>}
    <HubStatusHost.Provider value={active ? host : null}>
    <RunStatus running={running} queued={queue.items.length + (followUps.queue?.items.length ?? 0)} start={startedAt} context={contextLabel} usage={contextUsage} />
    <AgentComposer composer={composer} modelMenuRequest={modelMenuRequest} draftKey={draftKey} cwd={cwd} agent={draftKey.startsWith("claude:") ? "Claude" : "Codex"} maxImageBytes={maxImageBytes} running={running} canSteer={canSteer} slashCommands={slashCommands} permissionOptions={permissionOptions} sentHistory={sentHistory} modelLabel={modelLabel} modelValue={modelValue} modelOptions={modelOptions} customModel={customModel} livePermissions={livePermissions} reasoningEffort={reasoningEffort} serviceTier={serviceTier} approvalPolicy={approvalPolicy} approvalLabel={approvalLabel} activityLabel={activityLabel} activityDetail={activityDetail} noticeLabel={noticeLabel} contextLabel={active && host && contextUsage ? undefined : contextLabel} forkDisabled={forkDisabled} onModelChange={onModelChange} onReasoningEffortChange={onReasoningEffortChange} onServiceTierChange={onServiceTierChange} onApprovalPolicyChange={onApprovalPolicyChange} onFork={onFork} onSend={onSend} onSteer={onSteer} onQueue={enqueue} onStop={onStop} /><ChatDestination /></HubStatusHost.Provider></ThreadPrimitive.Root></AssistantRuntimeProvider></ChatActionsContext.Provider></RecordedTurnsContext.Provider></OutlineContext.Provider></DisplayContext.Provider>;
}
