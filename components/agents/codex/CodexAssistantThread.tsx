"use client";

import { Ellipsis, Shield, ShieldAlert } from "lucide-react";
import { ChatDestination } from "@/components/ChatDestination";
import { BotMention, useBotMention } from "@/components/bots/BotStrip";
import { useNewReplies } from "@/hooks/useNewReplies";
import { ActiveTurn, DisplayContext, InlineThinking, useDisplayAnchor, useConversationDisplay } from "@/components/ConversationDisplay";
import { useHubEmbed } from "@/hooks/useHubEmbed";
import { RunStatus } from "@/components/hub/HubStatus";
import { HubStatusHost } from "@/components/ChatSync";
import { Children } from "react";
import { OutlineContext, revealPrompt } from "@/components/composer/ConversationTools";
import { RunningSend } from "@/components/composer/RunningSend";
import { ReadingMarker } from "@/components/ReadingMarker";
import { WorkSummary } from "@/components/WorkSummary";
import { finishedStep, type Step } from "@/lib/work-summary";
import { readingAnchor, useReadingPosition } from "@/hooks/useReadingPosition";
import { DraftSync } from "@/components/composer/DraftSync";
import { draftStoreFor } from "@/lib/draft-store";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { FollowUps, useFollowUps } from "@/components/composer/FollowUps";
import { chatQueueStoreFor, type ChatQueue } from "@/lib/chat-queue-store";
/* eslint-disable @next/next/no-img-element -- local data-URL attachment previews do not benefit from Next Image */

import { AssistantRuntimeProvider, MessagePrimitive, ThreadPrimitive, useAuiState, useExternalStoreRuntime, useMessagePartText, type AppendMessage, type ThreadMessage } from "@assistant-ui/react";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ComposerActions, insertComposerText, btwQuestion, type BtwHandle } from "@/components/ComposerActions";
import { createPortal } from "react-dom";
import { TurnChanges } from "../../TurnChanges";
import { agentTurnSummaries } from "@/lib/agents/turn-changes";
import type { TurnFileChange } from "@/lib/turn-changes";
import { agentsCallTitle, type CodexConversationItem } from "@/lib/agents/codex-conversation";
import { EMPTY_CHAT_QUEUE } from "@/lib/chat-queue-store";
import { type ChatDraftImage } from "@/lib/draft-store";
import type { AgentMessage, AssistantMessage, BashExecutionMessage, ToolResultMessage, UserMessage } from "@/lib/types";
import { CODEX_CHAT_PERMISSION_OPTIONS, type PermissionOption } from "@/lib/chat-permissions";
import { MessageView } from "../../MessageView";
import { useCoarsePointer, useIsMobile } from "@/hooks/useIsMobile";
import { ConfirmDialog } from "../ConfirmDialog";
import { CodexAgentsCard } from "./CodexAgentsCard";
import { CodexRequestCard, type CodexRequestAnswer, type CodexServerRequest } from "./CodexRequestCard";

type ModelOption = { id: string; label: string; provider?: string; defaultReasoningEffort?: string; reasoningEfforts?: { id: string; description?: string }[]; defaultServiceTier?: string; serviceTiers?: { id: string; label: string; description?: string }[] };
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
/** A command as typed (`"/model"`), or one described by the agent (name without the slash). */
export type SlashCommand = string | { name: string; description?: string; argumentHint?: string; aliases?: string[] };
type SlashEntry = { key: string; label: string; insert: string; hint?: string; description?: string; names: string[] };
function slashEntries(commands: SlashCommand[]): SlashEntry[] {
  return commands.map((command) => {
    if (typeof command === "string") return { key: command, label: command, insert: command, names: [command.slice(1)] };
    // `plugin:skill` also matches as `skill`.
    const names = [command.name, ...(command.aliases ?? []), ...(command.name.includes(":") ? [command.name.slice(command.name.indexOf(":") + 1)] : [])];
    return { key: command.name, label: `/${command.name}`, insert: `/${command.name}${command.argumentHint ? " " : ""}`, hint: command.argumentHint || undefined, description: command.description || undefined, names };
  });
}
const NO_FORK_TARGETS = new Map<string, string>();
const INPUT_HISTORY_LIMIT = 50;
export type { PermissionOption };
function DraftComposer({ draftKey, maxImageBytes, running, canSteer, slashCommands, permissionOptions, sentHistory, modelLabel, modelValue, modelOptions, modelMenuRequest, customModel, livePermissions, reasoningEffort, serviceTier, approvalPolicy, approvalLabel, statusLabel, activityLabel, activityDetail, noticeLabel, contextLabel, forkDisabled, onModelToggle, onModelChange, onReasoningEffortChange, onServiceTierChange, onApprovalPolicyChange, onFork, onSend, onSteer, onQueue, onStop }: { draftKey: string; maxImageBytes: number; running: boolean; canSteer: boolean; slashCommands: SlashCommand[]; permissionOptions: PermissionOption[]; sentHistory: string[]; modelLabel: string; modelValue: string; modelOptions: ModelOption[]; modelMenuRequest: number; /** Adds a field for typing any model ID. */ customModel?: boolean; /** The permission mode can change during a turn. */ livePermissions?: boolean; reasoningEffort: string; serviceTier: string; approvalPolicy: string; approvalLabel: string; statusLabel: string; activityLabel?: string; activityDetail?: ReactNode; noticeLabel?: string; contextLabel?: string; forkDisabled: boolean; onModelToggle: () => void; onModelChange: (model: string) => void; onReasoningEffortChange: (effort: string) => void; onServiceTierChange: (tier: string) => void; onApprovalPolicyChange: (policy: string) => void; onFork?: () => void; onSend: (text: string, images?: ChatDraftImage[]) => Promise<boolean>; onSteer: (text: string, images: ChatDraftImage[]) => Promise<"steered" | "queue" | "failed">; onQueue: (message: { text: string; images: ChatDraftImage[] }) => Promise<boolean>; onStop: () => Promise<void> }) {
  const scope = useWorkspaceScope();
  const { getDraft, setDraft, clearDraft, beginSend } = draftStoreFor(scope);

  const { cwd } = useContext(ChatActionsContext);
  const mobile = useIsMobile();
  const btwRef = useRef<BtwHandle>(null);
  const initialDraft = getDraft(draftKey);
  const [value, setValue] = useState(() => initialDraft?.value ?? "");
  const [images, setImages] = useState<ChatDraftImage[]>(() => initialDraft?.images ?? []);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [historyMenuOpen, setHistoryMenuOpen] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [slashMenuOpen, setSlashMenuOpen] = useState(false);
  const [slashActiveIndex, setSlashActiveIndex] = useState(0);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [configMenuOpen, setConfigMenuOpen] = useState(false);
  // A dangerous permission waits here until confirmed; the select stays on the current value.
  const [pendingPermission, setPendingPermission] = useState<PermissionOption | null>(null);
  const choosePermission = (value: string) => {
    const option = permissionOptions.find((candidate) => candidate.value === value);
    if (!option?.danger) { onApprovalPolicyChange(value); return; }
    setConfigMenuOpen(false);
    setPendingPermission(option);
  };
  const modelMenuRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const historyMenuRef = useRef<HTMLDivElement>(null);
  const historyButtonRef = useRef<HTMLButtonElement>(null);
  const configMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => { const draft = getDraft(draftKey); setValue(draft?.value ?? ""); setImages(draft?.images ?? []); }, [draftKey, getDraft]);
  useEffect(() => { const receive = (event: Event) => { const detail = (event as CustomEvent<{ key: string; text: string; replace?: boolean }>).detail; if (detail?.key !== draftKey) return; setValue((current) => { const next = detail.replace ? detail.text : current ? `${current}\n\n> ${detail.text.replaceAll("\n", "\n> ")}\n` : `> ${detail.text.replaceAll("\n", "\n> ")}\n`; setDraft(draftKey, { value: next, images: getDraft(draftKey)?.images ?? [] }); return next; }); }; window.addEventListener("codex-draft-insert", receive); return () => window.removeEventListener("codex-draft-insert", receive); }, [draftKey, getDraft, setDraft]);
  useEffect(() => { if (!modelMenuOpen) return; const close = (event: MouseEvent) => { if (!modelMenuRef.current?.contains(event.target as Node)) setModelMenuOpen(false); }; const closeOnEscape = (event: KeyboardEvent) => { if (event.key === "Escape") setModelMenuOpen(false); }; document.addEventListener("mousedown", close); document.addEventListener("keydown", closeOnEscape); return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", closeOnEscape); }; }, [modelMenuOpen]);
  useEffect(() => { if (modelMenuRequest > 0) setModelMenuOpen(true); }, [modelMenuRequest]);
  useEffect(() => { if (!historyMenuOpen) return; const close = (event: MouseEvent) => { const target = event.target as Node; if (!historyMenuRef.current?.contains(target) && !historyButtonRef.current?.contains(target)) setHistoryMenuOpen(false); }; const closeOnEscape = (event: KeyboardEvent) => { if (event.key === "Escape") setHistoryMenuOpen(false); }; document.addEventListener("mousedown", close); document.addEventListener("keydown", closeOnEscape); return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", closeOnEscape); }; }, [historyMenuOpen]);
  useEffect(() => { if (!configMenuOpen) return; const close = (event: MouseEvent) => { if (!configMenuRef.current?.contains(event.target as Node)) setConfigMenuOpen(false); }; const closeOnEscape = (event: KeyboardEvent) => { if (event.key === "Escape") setConfigMenuOpen(false); }; document.addEventListener("mousedown", close); document.addEventListener("keydown", closeOnEscape); return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", closeOnEscape); }; }, [configMenuOpen]);
  const updateDraft = useCallback((nextValue: string, nextImages: ChatDraftImage[]) => { setValue(nextValue); setImages(nextImages); setDraft(draftKey, { value: nextValue, images: nextImages }); }, [draftKey, setDraft]);
  const updateValue = useCallback((next: string) => updateDraft(next, images), [images, updateDraft]);
  // While Codex runs, Send adds the message to the current turn (steer); "queue" (or a
  // slash command, or a turn that can no longer take input) waits for the next turn.
  // Without `canSteer` (Claude) every message sent during a turn is queued.
  const mention = useBotMention({ value, images: images.length, onSent: (text) => { if (textareaRef.current?.value === text) updateDraft("", []); } });
  const toBot = useRef(mention.send);
  toBot.current = mention.send;
  const pickBot = useCallback((text: string) => { updateValue(text); textareaRef.current?.focus(); }, [updateValue]);
  const submit = useCallback(async (mode: "send" | "queue" = "send") => {
    const text = value.trim();
    const question = btwQuestion(text);
    if (question !== null) {
      btwRef.current?.ask(question, images.length > 0);
      updateDraft("", images);
      return;
    }
    if (toBot.current()) return;
    if (!text && !images.length) return;
    const pending = beginSend(draftKey, { value, images });
    setValue(""); setImages([]); clearDraft(draftKey); setHistoryIndex(-1);
    let accepted = false;
    try {
      await pending.committed;
      if (running) {
        const result = mode === "queue" || !canSteer || text.startsWith("/") ? "queue" : await onSteer(text, images);
        accepted = result === "queue" ? await onQueue({ text, images }) : result !== "failed";
      } else accepted = await onSend(text, images);
    } finally {
      pending.finish(accepted);
    }
  }, [beginSend, canSteer, clearDraft, draftKey, images, onQueue, onSend, onSteer, running, updateDraft, value]);
  const commandEntries = useMemo(() => [
    ...slashEntries(slashCommands).filter(entry => entry.label !== "/btw"),
    ...slashEntries([{ name: "btw", description: "Ask a separate question" }]),
  ], [slashCommands]);
  const commandQuery = value.slice(1).toLowerCase();
  const matchingCommands = value.startsWith("/") && !value.includes(" ") ? commandEntries.filter((entry) => entry.names.some((name) => name.toLowerCase().startsWith(commandQuery))) : [];
  const commandsRef = useRef<HTMLDivElement>(null);
  useEffect(() => { commandsRef.current?.querySelector(".is-active")?.scrollIntoView({ block: "nearest" }); }, [slashActiveIndex]);
  const updateComposerValue = useCallback((next: string) => {
    updateValue(next);
    setSlashMenuOpen(next.startsWith("/") && !next.includes(" "));
    setSlashActiveIndex(0);
  }, [updateValue]);
  const applySlashCommand = useCallback((command: string) => {
    if (command === "/btw") { btwRef.current?.ask(""); updateValue(""); }
    else updateValue(command);
    setSlashMenuOpen(false);
  }, [updateValue]);
  // Sent messages for the history menu (the touch way to ↑): newest first, each once.
  const historyEntries = useMemo(() => {
    const seen = new Set<string>();
    const entries: { text: string; index: number }[] = [];
    for (let index = 0; index < sentHistory.length && entries.length < INPUT_HISTORY_LIMIT; index++) {
      const text = sentHistory[sentHistory.length - 1 - index];
      if (!text.trim() || seen.has(text)) continue;
      seen.add(text);
      entries.push({ text, index });
    }
    return entries;
  }, [sentHistory]);
  // Replaces the draft (text only); ↑/↓ then keep stepping from the picked message.
  const applyHistory = useCallback((entry: { text: string; index: number }) => {
    updateValue(entry.text);
    setHistoryIndex(entry.index);
    setHistoryMenuOpen(false);
    setSlashMenuOpen(false);
    requestAnimationFrame(() => { const textarea = textareaRef.current; if (!textarea) return; textarea.focus(); textarea.setSelectionRange(entry.text.length, entry.text.length); });
  }, [updateValue]);
  const attachFiles = useCallback(async (files: FileList | File[] | null) => { if (!files) return; const blocks: string[] = []; const nextImages = [...images]; for (const file of Array.from(files)) { if (file.type.startsWith("image/")) { if (nextImages.length >= 5 || file.size > maxImageBytes) { blocks.push(`[Skipped ${file.name}: image limit exceeded]`); continue; } const url = await new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(reader.error); reader.readAsDataURL(file); }); nextImages.push({ mimeType: file.type, data: url.split(",", 2)[1] ?? "" }); continue; } if (file.size > 1024 * 1024) { blocks.push(`[Skipped ${file.name}: larger than 1 MiB]`); continue; } try { blocks.push(`<file name="${file.name}">\n${await file.text()}\n</file>`); } catch { blocks.push(`[Unable to read ${file.name}]`); } } updateDraft([value, ...blocks].filter(Boolean).join("\n\n"), nextImages); }, [images, maxImageBytes, updateDraft, value]);
  return <form className="codex-aui-composer" onSubmit={(event) => { event.preventDefault(); void submit(); }} onDragOver={(event) => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }} onDrop={(event) => { if (!event.dataTransfer.files.length) return; event.preventDefault(); void attachFiles(event.dataTransfer.files); }}>
      <DraftSync key={draftKey} draftKey={draftKey} onValue={setValue} onRestore={draft => { setValue(draft.value); setImages(draft.images); }} />
    {activityLabel && <button type="button" className="codex-aui-activity" aria-expanded={activityOpen} title={activityOpen ? "Collapse" : activityLabel} onClick={() => { if (!window.getSelection()?.toString()) setActivityOpen((open) => !open); }}><span className="codex-aui-activity-pulse" /><span className="codex-aui-activity-text">{activityLabel}</span>{activityDetail && <span className="codex-aui-activity-detail">· {activityDetail}</span>}</button>}
    {noticeLabel && <div className="codex-aui-notice" role="status">{noticeLabel}</div>}
    {historyMenuOpen && historyEntries.length > 0 && <div className="codex-aui-commands codex-aui-history" ref={historyMenuRef} role="listbox" aria-label="Input history">{historyEntries.map((entry) => <button type="button" role="option" aria-selected={false} key={entry.index} title={entry.text} onClick={() => applyHistory(entry)}>{entry.text}</button>)}</div>}
    {slashMenuOpen && matchingCommands.length > 0 && <div className="codex-aui-commands" ref={commandsRef} role="listbox" aria-label="Commands">{matchingCommands.map((command, index) => <button type="button" role="option" aria-selected={index === slashActiveIndex} className={index === slashActiveIndex ? "is-active" : ""} key={command.key} onMouseEnter={() => setSlashActiveIndex(index)} onClick={() => applySlashCommand(command.insert)}><span className="codex-aui-command-name">{command.label}{command.hint && <span className="codex-aui-command-hint"> {command.hint}</span>}</span>{command.description && <small>{command.description}</small>}</button>)}</div>}
    <BotMention mention={mention} input={textareaRef} onPick={pickBot} />
    <div className="codex-aui-compose-box">
      {images.length > 0 && <div className="codex-aui-images">{images.map((image, index) => <span key={`${image.mimeType}-${index}`}><img src={`data:${image.mimeType};base64,${image.data}`} alt={`Attachment ${index + 1}`} /><button type="button" title="Remove image" onClick={() => updateDraft(value, images.filter((_, imageIndex) => imageIndex !== index))}>×</button></span>)}</div>}
      <div className="codex-aui-compose-row">
        <textarea ref={textareaRef} value={value} placeholder={running ? canSteer ? "Add to this turn, or queue for the next…" : "Queue a message for the next turn…" : slashCommands.length ? "Message… Type / for commands" : "Message…"} rows={1} onChange={(event) => { updateComposerValue(event.target.value); setHistoryMenuOpen(false); }} onPaste={(event) => { if (event.clipboardData.files.length) { event.preventDefault(); void attachFiles(event.clipboardData.files); } }} onKeyDown={(event) => { if (historyMenuOpen) { setHistoryMenuOpen(false); if (event.key === "Escape") { event.preventDefault(); return; } } if (slashMenuOpen && matchingCommands.length > 0 && !event.nativeEvent.isComposing) { if (event.key === "Escape") { event.preventDefault(); setSlashMenuOpen(false); return; } if (event.key === "ArrowDown") { event.preventDefault(); setSlashActiveIndex((index) => (index + 1) % matchingCommands.length); return; } if (event.key === "ArrowUp") { event.preventDefault(); setSlashActiveIndex((index) => (index - 1 + matchingCommands.length) % matchingCommands.length); return; } if ((event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) && matchingCommands[slashActiveIndex]) { event.preventDefault(); applySlashCommand(matchingCommands[slashActiveIndex].insert); return; } } if (event.key === "Escape" && running && !event.nativeEvent.isComposing && !event.repeat) { event.preventDefault(); void onStop(); return; } if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void submit(); return; } /* Keeps stepping while the box still shows the recalled message; once edited, the arrows move the caret. */ const browsing = historyIndex >= 0 && value === sentHistory[sentHistory.length - 1 - historyIndex]; if (event.key === "ArrowUp" && (!value || browsing) && sentHistory.length) { event.preventDefault(); const nextIndex = Math.min((browsing ? historyIndex : -1) + 1, sentHistory.length - 1); setHistoryIndex(nextIndex); updateValue(sentHistory[sentHistory.length - 1 - nextIndex]); } else if (event.key === "ArrowDown" && browsing) { event.preventDefault(); const nextIndex = historyIndex - 1; setHistoryIndex(nextIndex); updateValue(nextIndex < 0 ? "" : sentHistory[sentHistory.length - 1 - nextIndex]); } }} />
        {running ? <RunningSend disabled={!value.trim() && !images.length}
          steer={canSteer && !value.trimStart().startsWith("/") ? () => void submit() : undefined}
          queue={() => void submit("queue")} /> :
          <button type="submit" className="codex-aui-send" data-mode="send" aria-label="Send" disabled={!value.trim() && !images.length}>
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M2 7h10M7 3l5 4-5 4" /></svg>Send
          </button>}
      </div>
    </div>
    <div className="codex-aui-compose-toolbar">
      <ComposerActions draftText={value} replaceText={text => updateDraft(text, images)} key={draftKey} draftKey={draftKey} cwd={cwd} btwRef={btwRef}
        onOpen={() => { setSlashMenuOpen(false); setHistoryMenuOpen(false); setConfigMenuOpen(false); setModelMenuOpen(false); }}
        onImages={async files => {
          if (images.length + files.length > 5 || files.some(file => file.size > maxImageBytes)) {
            throw new Error(`Attach up to 5 images, each no larger than ${maxImageBytes / 1024 / 1024} MiB.`);
          }
          await attachFiles(files);
        }}
        commands={commandEntries.map(entry => ({ name: entry.label.slice(1), description: entry.description }))}
        onInsert={(text, prepend) => updateDraft(insertComposerText(textareaRef.current, text, prepend), getDraft(draftKey)?.images ?? images)}
        history={sentHistory}
      />
      {historyEntries.length > 0 && <button type="button" ref={historyButtonRef} className="codex-aui-attach" title="Input history" aria-label="Input history" aria-haspopup="listbox" aria-expanded={historyMenuOpen} onClick={() => { setSlashMenuOpen(false); setHistoryMenuOpen((open) => !open); }}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7" /><path d="M3 4v5h5" /><path d="M12 7v5l3 2" /></svg></button>}
      <div className="codex-aui-model-control" ref={modelMenuRef}>
        <button type="button" className={mobile ? "codex-aui-toolbar-button portrait-model" : "codex-aui-toolbar-button"} title={`Model: ${modelLabel}`} aria-haspopup="listbox" aria-expanded={modelMenuOpen} onClick={() => { onModelToggle(); setModelMenuOpen((open) => !open); }}><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="2" /><rect x="9" y="9" width="6" height="6" /><line x1="9" y1="1" x2="9" y2="4" /><line x1="15" y1="1" x2="15" y2="4" /><line x1="9" y1="20" x2="9" y2="23" /><line x1="15" y1="20" x2="15" y2="23" /><line x1="20" y1="9" x2="23" y2="9" /><line x1="20" y1="14" x2="23" y2="14" /><line x1="1" y1="9" x2="4" y2="9" /><line x1="1" y1="14" x2="4" y2="14" /></svg><span>{modelLabel}</span></button>
        {modelMenuOpen && <div className="codex-aui-model-menu" role="listbox"><button type="button" role="option" aria-selected={!modelValue} className={!modelValue ? "is-active" : ""} onClick={() => { onModelChange(""); setModelMenuOpen(false); }}><span className="codex-aui-model-check">{!modelValue ? "✓" : ""}</span><span>Continue with current/default</span></button>{modelOptions.map((model, index) => <div className="codex-aui-model-option" key={model.id}>{model.provider && (index === 0 || modelOptions[index - 1]?.provider !== model.provider) && <small>{model.provider}</small>}<button type="button" role="option" aria-selected={model.id === modelValue} className={model.id === modelValue ? "is-active" : ""} onClick={() => { onModelChange(model.id); setModelMenuOpen(false); }}><span className="codex-aui-model-check">{model.id === modelValue ? "✓" : ""}</span><span>{model.label}</span></button></div>)}{customModel && <form className="codex-aui-model-custom" onSubmit={(event) => { event.preventDefault(); const value = new FormData(event.currentTarget).get("model"); if (typeof value === "string" && value.trim()) { onModelChange(value.trim()); setModelMenuOpen(false); } }}><input name="model" aria-label="Model ID" placeholder="Model ID, e.g. claude-opus-5" defaultValue={modelOptions.some((option) => option.id === modelValue && option.label !== option.id) ? "" : modelValue} pattern="[A-Za-z0-9._:\/\-]+(\[[A-Za-z0-9]+\])?" maxLength={120} autoComplete="off" spellCheck={false} /><button type="submit">Use</button></form>}</div>}
      </div>
      {!mobile && <span className={`codex-aui-compose-state ${running ? "is-running" : ""}`}><i />{statusLabel}</span>}
      <div className="codex-aui-config-control" ref={configMenuRef}>
        <button type="button" className="codex-aui-compose-status" title="Chat configuration" aria-haspopup="dialog" aria-expanded={configMenuOpen} onClick={() => setConfigMenuOpen((open) => !open)} data-hint={"Chat configuration · " + approvalLabel}>
          {mobile && (permissionOptions.some(option => option.value === approvalPolicy && option.danger)
            ? <ShieldAlert size={18} color="var(--status-failed)" aria-hidden="true" />
            : <Shield size={18} aria-hidden="true" />)}
          <span className={mobile ? "sr-only" : undefined}>{approvalLabel}</span>
        </button>
        {configMenuOpen && <div className="codex-aui-config-menu">
          <strong>Next turn settings</strong>
          <label>Permissions<select value={approvalPolicy} disabled={running && !livePermissions} onChange={(event) => choosePermission(event.target.value)}>{permissionOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>
          {(modelOptions.find((option) => option.id === modelValue)?.reasoningEfforts?.length ?? 0) > 0 && <label>Reasoning<select value={reasoningEffort} disabled={running} onChange={(event) => onReasoningEffortChange(event.target.value)}>{modelOptions.find((option) => option.id === modelValue)?.reasoningEfforts?.map((option) => <option key={option.id} value={option.id}>{option.id}</option>)}</select></label>}
          {(modelOptions.find((option) => option.id === modelValue)?.serviceTiers?.length ?? 0) > 0 && <label>Service tier<select value={serviceTier} disabled={running} onChange={(event) => onServiceTierChange(event.target.value)}><option value="">Standard</option>{modelOptions.find((option) => option.id === modelValue)?.serviceTiers?.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}</select></label>}
          {running && <small>Settings can be changed when the current turn finishes.</small>}
        </div>}
      </div>
      {!mobile && contextLabel && <span className="codex-aui-compose-state" title="Current context usage">{contextLabel}</span>}
      {(mobile || onFork) && <details className="codex-aui-more"><summary title="More">{mobile && <Ellipsis size={19} aria-hidden="true" />}<span className={mobile ? "sr-only" : undefined}>More</span></summary><div>
        {mobile && <span className="codex-aui-compose-state">{[statusLabel, contextLabel].filter(Boolean).join(" · ")}</span>}
        {onFork && <button type="button" className="codex-aui-view-toggle" disabled={forkDisabled} onClick={() => onFork()}>Fork chat</button>}
      </div></details>}
      {running && <button type="button" className="codex-aui-stop" title="Stop" onClick={() => void onStop()}><span aria-hidden="true">■</span><span className={mobile ? "sr-only" : undefined}>Stop</span></button>}
    </div>
    {pendingPermission && createPortal(<ConfirmDialog
      title={`Switch to ${pendingPermission.label}?`}
      description={pendingPermission.danger ?? ""}
      confirmLabel="Switch anyway"
      destructive
      onCancel={() => setPendingPermission(null)}
      onConfirm={() => { onApprovalPolicyChange(pendingPermission.value); setPendingPermission(null); }}
    />, document.body)}
  </form>;
}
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

export function CodexAssistantThread({ active, contextUsage, startedAt, findingAnchor = false, changeSource, aboveComposer, items, maxImageBytes = 5 * 1024 * 1024, running, loaded = true, approvals, requestCards, canSteer = true, slashCommands = CODEX_SLASH_COMMANDS, permissionOptions = CODEX_CHAT_PERMISSION_OPTIONS, cwd, draftKey, modelLabel, modelValue, modelOptions, modelMenuRequest, customModel, livePermissions, reasoningEffort, serviceTier, approvalPolicy, approvalLabel, statusLabel, activityLabel, activityDetail, noticeLabel, contextLabel, forkDisabled, turnOrder, forkPoints, toolDetail, onModelToggle, onModelChange, onReasoningEffortChange, onServiceTierChange, onApprovalPolicyChange, onFork, onForkFrom, onSend, onSteer, onStop, onApproval, onOpenFile }: { active?: boolean; contextUsage?: { used: number; limit?: number } | null; startedAt?: number | null; findingAnchor?: boolean; changeSource?: ChangeSource; aboveComposer?: ReactNode; items: CodexConversationItem[]; /** Largest image file the composer attaches. */ maxImageBytes?: number; running: boolean; /** Whether `running` is known yet; queued messages wait until it is. */ loaded?: boolean; approvals?: CodexServerRequest[]; /** Rendered after the messages, like `approvals`. */ requestCards?: ReactNode; canSteer?: boolean; slashCommands?: SlashCommand[]; permissionOptions?: PermissionOption[]; cwd?: string; draftKey: string; modelLabel: string; modelValue: string; modelOptions: ModelOption[]; modelMenuRequest: number; customModel?: boolean; livePermissions?: boolean; reasoningEffort: string; serviceTier: string; approvalPolicy: string; approvalLabel: string; statusLabel: string; /** What the running turn is doing; shortened until clicked. */ activityLabel?: string; /** Shown after it, never cut off (e.g. how long the turn has run). */ activityDetail?: ReactNode; noticeLabel?: string; contextLabel?: string; forkDisabled: boolean; /** The thread's turn ids in order; a user message that starts a later turn can be forked from. */ turnOrder?: string[]; /** Instead of `turnOrder`: the user messages that can be forked from, by item id, and their fork targets. */ forkPoints?: Map<string, string>; /** Shown under a tool call (Claude's sub-agent steps). */ toolDetail?: (item: CodexConversationItem) => ReactNode; onModelToggle: () => void; onModelChange: (model: string) => void; onReasoningEffortChange: (effort: string) => void; onServiceTierChange: (tier: string) => void; onApprovalPolicyChange: (policy: string) => void; onFork?: () => void; /** Forks the turns through `lastTurnId` (or a `forkPoints` target); `text` is the message forked from. */ onForkFrom?: (lastTurnId: string, text: string) => void; onSend: (text: string, images?: ChatDraftImage[]) => Promise<boolean>; onSteer: (text: string, images: ChatDraftImage[]) => Promise<"steered" | "queue" | "failed">; onStop: () => Promise<void>; onApproval?: (requestId: string, answer: CodexRequestAnswer) => void; onOpenFile?: (path: string) => void }) {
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
  return <DisplayContext.Provider value={display}><OutlineContext.Provider value={outline}><RecordedTurnsContext.Provider value={recordedTurns}><ChatActionsContext.Provider value={actions}><AssistantRuntimeProvider runtime={runtime}><ThreadPrimitive.Root className="codex-aui-thread"><ThreadPrimitive.Viewport autoScroll={!anchor && !findingAnchor} scrollToBottomOnInitialize={!anchor} scrollToBottomOnThreadSwitch={!anchor} scrollToBottomOnRunStart={!showJump} ref={viewportRef} className="codex-aui-viewport" onScroll={() => { const viewport = viewportRef.current; if (!viewport) return; const nearBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 96; followRef.current = nearBottom; setShowJump(!nearBottom); }}>{items.length > shown && <button type="button" className="codex-aui-earlier" onClick={() => setVisibleCount((count) => Math.max(count, shown) + 300)}>Show {Math.min(300, items.length - shown)} earlier items</button>}<ThreadPrimitive.Messages>{() => <StyledMessage />}</ThreadPrimitive.Messages></ThreadPrimitive.Viewport>{showJump && <button type="button" className="codex-aui-jump" onClick={() => scrollToBottom()} aria-label="Latest">↓ {newReplies > 0 && (newReplies+" new · ")}{approvals?.length || Children.count(requestCards) ? "Waiting for input" : running ? "Running" : "Latest"}</button>}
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
    <DraftComposer draftKey={draftKey} maxImageBytes={maxImageBytes} running={running} canSteer={canSteer} slashCommands={slashCommands} permissionOptions={permissionOptions} sentHistory={sentHistory} modelLabel={modelLabel} modelValue={modelValue} modelOptions={modelOptions} modelMenuRequest={modelMenuRequest} customModel={customModel} livePermissions={livePermissions} reasoningEffort={reasoningEffort} serviceTier={serviceTier} approvalPolicy={approvalPolicy} approvalLabel={approvalLabel} statusLabel={statusLabel} activityLabel={activityLabel} activityDetail={activityDetail} noticeLabel={noticeLabel} contextLabel={active && host && contextUsage ? undefined : contextLabel} forkDisabled={forkDisabled} onModelToggle={onModelToggle} onModelChange={onModelChange} onReasoningEffortChange={onReasoningEffortChange} onServiceTierChange={onServiceTierChange} onApprovalPolicyChange={onApprovalPolicyChange} onFork={onFork} onSend={onSend} onSteer={onSteer} onQueue={enqueue} onStop={onStop} /><ChatDestination /></HubStatusHost.Provider></ThreadPrimitive.Root></AssistantRuntimeProvider></ChatActionsContext.Provider></RecordedTurnsContext.Provider></OutlineContext.Provider></DisplayContext.Provider>;
}
