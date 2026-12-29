"use client";

import { ChatDestination } from "@/components/ChatDestination";
import { useNewReplies } from "@/hooks/useNewReplies";
import { DisplayContext, useDisplayAnchor, useConversationDisplay } from "@/components/ConversationDisplay";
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

import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { TurnChanges } from "../TurnChanges";
import { agentTurnSummaries } from "@/lib/agents/turn-changes";
import type { TurnFileChange } from "@/lib/turn-changes";
import type { CodexConversationItem } from "@/lib/agents/codex-conversation";
import { EMPTY_CHAT_QUEUE } from "@/lib/chat-queue-store";
import { draftStoreFor, type ChatDraftImage } from "@/lib/draft-store";
import { CODEX_CHAT_PERMISSION_OPTIONS, type PermissionOption } from "@/lib/chat-permissions";
import { sameFields } from "@/lib/same-fields";
import { AgentItem } from "../messages/AgentItem";
import { useCoarsePointer } from "@/hooks/useIsMobile";
import type { ComposerHandle } from "@/components/composer/Composer";
import { DropOverlay } from "@/components/composer/DropOverlay";
import { useDragDrop } from "@/hooks/useDragDrop";
import { AgentComposer, type AgentModelOption, type SlashCommand } from "./AgentComposer";
import { CodexRequestCard, type CodexRequestAnswer, type CodexServerRequest } from "./codex/CodexRequestCard";

type ChangeSource = { provider: "codex" | "claude"; sessionId: string };
/** What one row shows: an item, or finished steps under one line. */
type Row = { item: CodexConversationItem; steps?: { items: CodexConversationItem[]; steps: Step[] }; /** The reply that ends its turn. */ timed: boolean };

function rowsOf(items: CodexConversationItem[], compact: boolean, running: boolean, summaries?: Map<string, TurnFileChange[]>): Row[] {
  const seen = new Set<string>();
  const visible = [...items].reverse().filter((item) => {
    // Text is not an identity. Two valid replies can differ only in code
    // indentation. Only coalesce replay of the same message id.
    if (item.kind === "message") {
      if ((item.role === "assistant" && !item.text.trim()) || seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    }
    return item.kind !== "reasoning" || !!(item.summary || item.content).trim();
  }).reverse().filter((item, index, all) => {
    const previous = all[index - 1];
    return item.kind !== "plan" || previous?.kind !== "plan" || item.text.trim() !== previous.text.trim();
  });
  // From the end, so that the first reply met is the last of its turn.
  const last = new Set<string>();
  for (let index = visible.length - 1, open = !running; index >= 0; index--) {
    const item = visible[index];
    if (item.kind !== "message") continue;
    if (item.role === "user") open = true;
    else if (open) { last.add(item.id); open = false; }
  }
  const rows: Row[] = [];
  let group: NonNullable<Row["steps"]> | undefined;
  for (const item of visible) {
    const step = !compact || summaries?.has(item.id) ? null : finishedStep(item);
    if (!step) { group = undefined; rows.push({ item, timed: last.has(item.id) }); continue; }
    if (!group) { group = { items: [], steps: [] }; rows.push({ item, steps: group, timed: false }); }
    group.items.push(item);
    group.steps.push(step);
  }
  return rows;
}

const RowView = memo(function RowView({ item, steps, timed, live, activeTurn, cwd, source, files, onOpenFile, onFork, detail }: Row & { /** The thinking in it that is being written. */ live?: string; activeTurn: boolean; cwd?: string; source?: ChangeSource; files?: TurnFileChange[]; onOpenFile?: (path: string) => void; onFork?: (itemId: string) => void; detail?: (item: CodexConversationItem) => ReactNode }) {
  const show = (shown: CodexConversationItem) => <AgentItem key={shown.id} item={shown} timed={timed} live={live === shown.id} activeTurn={activeTurn} cwd={cwd} onOpenFile={onOpenFile} onFork={onFork} detail={detail} />;
  return <div className="agent-row" data-prompt={item.kind === "message" && item.role === "user" ? "" : undefined} data-entry-id={item.id} data-readable={item.kind === "message" && !item.pending && !item.streaming ? "" : undefined}>
    {steps ? <WorkSummary memoryKey={source && JSON.stringify([source.provider, source.sessionId, item.id])} steps={steps.steps}>{steps.items.map(show)}</WorkSummary> : show(item)}
    {files && source && cwd && <TurnChanges files={files} provider={source.provider} sessionId={source.sessionId} replyEntryId={item.id} cwd={cwd} />}
  </div>;
}, (before, after) => {
  // Both are made anew for every update, mostly of what was there already.
  const { steps: steps1, files: files1, ...rest1 } = before, { steps: steps2, files: files2, ...rest2 } = after;
  return sameFields(rest1, rest2) && sameFields(steps1?.items, steps2?.items) && files1?.length === files2?.length && !!files1?.every((file, index) => file.path === files2![index].path && file.additions === files2![index].additions && file.deletions === files2![index].deletions && file.edits.length === files2![index].edits.length) === !!files1;
});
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
  return <div className="agent-queue" role={queue.failed ? "alert" : undefined}>
    <div className="agent-queue-head">
      <span>{queue.items.length ? queue.items.length + " queued" + (sending ? " · sending…" : queue.failed ? " · sending failed" : queue.paused ? " · paused" : " · sends after this reply") : "Queue cleared"}</span>
      {canUndo && <button type="button" onClick={() => { undo.restore(running); setUndo(undefined); }}>Undo</button>}
      {(queue.failed || queue.paused) && <button type="button" onClick={() => updateChatQueue(draftKey, current => ({ ...current, failed: false, paused: false }))}>Retry</button>}
      {queue.items.length > (sending ? 1 : 0) && <button type="button" onClick={() => setUndo(removeQueued(draftKey, queue))}>{sending ? "Clear pending" : "Clear"}</button>}
    </div>
    {queue.items.length > 0 && <ol className="agent-queue-list" aria-label="Queued messages">
      {queue.items.map((item, index) => <li key={index} title={item.text}>
        <span>{item.text || "Image"}{item.images.length > 0 && item.text ? " · " + item.images.length + " image" + (item.images.length === 1 ? "" : "s") : ""}</span>
        {sending && index === 0 ? <small role="status">Sending…</small> : <button type="button" aria-label={"Remove queued message " + (index + 1)} title="Remove" onClick={() => setUndo(removeQueued(draftKey, queue, index))}>×</button>}
      </li>)}
    </ol>}
  </div>;
}

export function AgentThread({ active, contextUsage, startedAt, findingAnchor = false, changeSource, aboveComposer, items, maxImageBytes = 5 * 1024 * 1024, running, loaded = true, approvals, requestCards, canSteer = true, slashCommands = CODEX_SLASH_COMMANDS, permissionOptions = CODEX_CHAT_PERMISSION_OPTIONS, cwd, draftKey, modelLabel, modelValue, modelOptions, modelMenuRequest, customModel, livePermissions, reasoningEffort, serviceTier, approvalPolicy, approvalLabel, activityLabel, activityDetail, noticeLabel, contextLabel, forkDisabled, turnOrder, forkPoints, toolDetail, onModelChange, onReasoningEffortChange, onServiceTierChange, onApprovalPolicyChange, onFork, onForkFrom, onSend, onSteer, onStop, onApproval, onOpenFile }: { active?: boolean; contextUsage?: { used: number; limit?: number } | null; startedAt?: number | null; findingAnchor?: boolean; changeSource?: ChangeSource; aboveComposer?: ReactNode; items: CodexConversationItem[]; /** Largest image file the composer attaches. */ maxImageBytes?: number; running: boolean; /** Whether `running` is known yet; queued messages wait until it is. */ loaded?: boolean; approvals?: CodexServerRequest[]; /** Rendered after the messages, like `approvals`. */ requestCards?: ReactNode; canSteer?: boolean; slashCommands?: SlashCommand[]; permissionOptions?: PermissionOption[]; cwd?: string; draftKey: string; modelLabel: string; modelValue: string; modelOptions: AgentModelOption[]; modelMenuRequest?: number; customModel?: boolean; livePermissions?: boolean; reasoningEffort: string; serviceTier: string; approvalPolicy: string; approvalLabel: string; /** What the running turn is doing; shortened until clicked. */ activityLabel?: string; /** Shown after it, never cut off (e.g. how long the turn has run). */ activityDetail?: ReactNode; noticeLabel?: string; contextLabel?: string; forkDisabled: boolean; /** The thread's turn ids in order; a user message that starts a later turn can be forked from. */ turnOrder?: string[]; /** Instead of `turnOrder`: the user messages that can be forked from, by item id, and their fork targets. */ forkPoints?: Map<string, string>; /** Shown under a tool call (Claude's sub-agent steps). */ toolDetail?: (item: CodexConversationItem) => ReactNode; onModelChange: (model: string) => void; onReasoningEffortChange: (effort: string) => void; onServiceTierChange: (tier: string) => void; onApprovalPolicyChange: (policy: string) => void; onFork?: () => void; /** Forks the turns through `lastTurnId` (or a `forkPoints` target); `text` is the message forked from. */ onForkFrom?: (lastTurnId: string, text: string) => void; onSend: (text: string, images?: ChatDraftImage[]) => Promise<boolean>; onSteer: (text: string, images: ChatDraftImage[]) => Promise<"steered" | "queue" | "failed">; onStop: () => Promise<void>; onApproval?: (requestId: string, answer: CodexRequestAnswer) => void; onOpenFile?: (path: string) => void }) {
  const scope = useWorkspaceScope();
  const { subscribeChatQueues, getChatQueue, moveChatQueue, pauseStaleChatQueue, claimChatQueueSend, finishChatQueueSend, updateChatQueue } = chatQueueStoreFor(scope);
  const { moveDraft } = draftStoreFor(scope);
  const { display } = useConversationDisplay(changeSource ? draftKey : undefined);
  const compact = display.mode === "compact";
  const last = items.at(-1);
  const liveThinking = running && last?.kind === "reasoning" ? last.id : undefined;

  const [visibleCount, setVisibleCount] = useState(300);
  const host = useContext(HubStatusHost);
  const anchor = useMemo(() => readingAnchor(scope.workspaceTabStorage, draftKey), [scope, draftKey]);
  const anchorIndex = useMemo(() => anchor && loaded ? items.findIndex(item => item.id === anchor) : -1, [anchor, loaded, items]);
  const shown = Math.max(visibleCount, anchorIndex < 0 ? 0 : items.length - anchorIndex);
  const visibleItems = useMemo(() => items.slice(-shown), [items, shown]);
  const changeProvider = changeSource?.provider, changeSessionId = changeSource?.sessionId;
  const source = useMemo(() => changeProvider && changeSessionId ? { provider: changeProvider, sessionId: changeSessionId } : undefined, [changeProvider, changeSessionId]);
  const summaries = useMemo(() => source && cwd && loaded ? agentTurnSummaries(items, cwd, running) : undefined, [source, cwd, loaded, items, running]);
  const rows = useMemo(() => rowsOf(visibleItems, compact, running, summaries), [visibleItems, compact, running, summaries]);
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
  const viewportRef = useRef<HTMLDivElement>(null);
  useDisplayAnchor(viewportRef, changeSource ? draftKey : undefined);
  const followRef = useRef(true);
  const [showJump, setShowJump] = useState(false);
  // Only going up ends the following: what grows meanwhile also leaves the end further away.
  const lastTop = useRef(0);
  const onScroll = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const top = viewport.scrollTop, up = top < lastTop.current - 1;
    lastTop.current = top;
    if (viewport.scrollHeight - top - viewport.clientHeight < 96) followRef.current = true;
    else if (up) followRef.current = false;
    setShowJump(!followRef.current);
  }, []);
  const newReplies = useNewReplies(viewportRef, draftKey, showJump && loaded, rows.at(-1)?.item.id);
  useReadingPosition(viewportRef, draftKey, !findingAnchor && loaded && rows.length > 0 && (!anchor || anchorIndex < 0 || rows.some(({ item, steps }) => item.id === anchor || steps?.items.some(({ id }) => id === anchor))), followRef, setShowJump);
  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => { const viewport = viewportRef.current; if (!viewport) return; viewport.scrollTo({ top: viewport.scrollHeight, behavior }); followRef.current = true; setShowJump(false); }, []);
  useEffect(() => { if (!followRef.current) { setShowJump(true); return; } const frame = requestAnimationFrame(() => { if (followRef.current && !findingAnchor) scrollToBottom(items.length ? "smooth" : "auto"); }); return () => cancelAnimationFrame(frame); }, [approvals, findingAnchor, items, requestCards, running, scrollToBottom]);
  // What grows without a new item: Markdown and images that arrive, a wider or lower window.
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const viewport = viewportRef.current, list = listRef.current;
    if (!viewport || !list || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => { if (followRef.current && !findingAnchor && viewport.clientHeight) viewport.scrollTo({ top: viewport.scrollHeight, behavior: "instant" }); });
    observer.observe(list); observer.observe(viewport);
    return () => observer.disconnect();
  }, [findingAnchor]);
  // A new chat's key changes when it gets its thread/session id; bring along
  // what was queued while the first message was in flight.
  const previousKeyRef = useRef(draftKey);
  useEffect(() => {
    const previous = previousKeyRef.current;
    previousKeyRef.current = draftKey;
    if (previous !== draftKey) { moveChatQueue(previous, draftKey); moveDraft(previous, draftKey); }
  }, [draftKey, moveChatQueue, moveDraft]);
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
  const sentHistory = useMemo(() => items.flatMap((item) => item.kind === "message" && item.role === "user" && !item.pending ? [item.text] : []), [items]);
  const { machineName } = useHubEmbed(), touch = useCoarsePointer();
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
  return <DisplayContext.Provider value={display}><OutlineContext.Provider value={outline}><div className="agent-chat" data-touch={touch || undefined} {...handlers}>{over && <DropOverlay />}
    <div className="agent-viewport-frame"><div ref={viewportRef} className="agent-viewport" onScroll={onScroll}><div ref={listRef}>
      {items.length > shown && <button type="button" className="agent-earlier" onClick={() => setVisibleCount((count) => Math.max(count, shown) + 300)}>Show {Math.min(300, items.length - shown)} earlier items</button>}
      {rows.map((row) => <RowView key={row.item.id} {...row} live={liveThinking && (row.item.id === liveThinking || row.steps?.items.some(({ id }) => id === liveThinking)) ? liveThinking : undefined} activeTurn={!!activeThoughts?.has(row.item.id)} cwd={cwd} source={source} files={summaries?.get(row.item.id)} onOpenFile={onOpenFile} onFork={forkTargets.has(row.item.id) ? onForkItem : undefined} detail={toolDetail} />)}
    </div></div>
    {showJump && <button type="button" className="agent-jump" onClick={() => scrollToBottom()} aria-label="Latest">↓ {newReplies > 0 && (newReplies+" new · ")}{approvals?.length || Children.count(requestCards) ? "Waiting for input" : running ? "Running" : "Latest"}</button>}</div>
    {active && loaded && changeSessionId && <ReadingMarker key={"reading:" + draftKey} viewport={viewportRef}
      conversation={draftKey} tail={JSON.stringify([rows.at(-1)?.item.id, running])} />}
    <FollowUps key={followUps.key} model={followUps} />
    <QueueControls key={draftKey} draftKey={draftKey} queue={queue} running={running} />
    {aboveComposer}
    {(!!approvals?.length || Children.toArray(requestCards).length > 0) && <aside className="approval-tray" aria-label="Pending requests">
      <div className="approval-origin">{[machineName, cwd].filter(Boolean).join(" · ")}</div>
      {approvals?.map((approval, index) => <CodexRequestCard key={approval.id} request={approval} position={index + 1} total={approvals.length} onAnswer={onApproval} />)}{requestCards}
    </aside>}
    <HubStatusHost.Provider value={active ? host : null}>
    <RunStatus running={running} queued={queue.items.length + (followUps.queue?.items.length ?? 0)} start={startedAt} context={contextLabel} usage={contextUsage} />
    <AgentComposer composer={composer} modelMenuRequest={modelMenuRequest} draftKey={draftKey} cwd={cwd} agent={draftKey.startsWith("claude:") ? "Claude" : "Codex"} maxImageBytes={maxImageBytes} running={running} canSteer={canSteer} slashCommands={slashCommands} permissionOptions={permissionOptions} sentHistory={sentHistory} modelLabel={modelLabel} modelValue={modelValue} modelOptions={modelOptions} customModel={customModel} livePermissions={livePermissions} reasoningEffort={reasoningEffort} serviceTier={serviceTier} approvalPolicy={approvalPolicy} approvalLabel={approvalLabel} activityLabel={activityLabel} activityDetail={activityDetail} noticeLabel={noticeLabel} contextLabel={active && host && contextUsage ? undefined : contextLabel} forkDisabled={forkDisabled} onModelChange={onModelChange} onReasoningEffortChange={onReasoningEffortChange} onServiceTierChange={onServiceTierChange} onApprovalPolicyChange={onApprovalPolicyChange} onFork={onFork} onSend={onSend} onSteer={onSteer} onQueue={enqueue} onStop={onStop} /><ChatDestination /></HubStatusHost.Provider></div></OutlineContext.Provider></DisplayContext.Provider>;
}
