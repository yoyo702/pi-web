"use client";

import { InlineThinking } from "@/components/ConversationDisplay";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { workspaceService } from "@/lib/workspace-scope";
import { useCallback, memo, useState, useRef, useEffect, useMemo } from "react";
import { ArrowDown, ChevronRight } from "lucide-react";
import { MarkdownBody } from "./MarkdownBody";
import { CopyTextButton } from "./CopyTextButton";
import { messageTime, Reply, ReplyText, UserMessage } from "./messages/Message";
import { ToolCard } from "./messages/ToolCard";
import { SubAgentModels } from "./SubAgentModel";
import { piSubAgentModels } from "@/lib/sub-agent-model";
import { FailedRequestButton } from "./FailedRequestButton";
import { parseCompactionSummary } from "@/lib/compaction-summary";
import { isEmptyThinkingBlock } from "@/lib/message-display";
import type {
  AgentMessage,
  UserMessage as PiUserMessage,
  AssistantMessage,
  CustomMessage,
  ToolResultMessage,
  BashExecutionMessage,
  AssistantContentBlock,
  TextContent,
  ImageContent,
  ToolCallContent,
  ThinkingContent,
} from "@/lib/types";

// Pi's messages in the parts that every agent's conversation is made of (components/messages).
const MAX_THINKING_CACHE_ENTRIES = 100;

interface Props {
  message: AgentMessage;
  isStreaming?: boolean;
  toolResults?: Map<string, ToolResultMessage>;
  modelNames?: Record<string, string>;
  cwd?: string;
  onOpenFile?: (filePath: string) => void;
  entryId?: string;
  onFork?: (entryId: string) => void;
  forking?: boolean;
  onNavigate?: (entryId: string) => void;
  prevAssistantEntryId?: string;
  onEditContent?: (content: string) => void;
  showTimestamp?: boolean;
  prevTimestamp?: number;
  sessionId?: string;
}

// Provider/API failures are stored on the assistant message as `errorMessage`
// (with stopReason === "error" and usually empty content). Try to surface a
// readable message, falling back to the raw string.
function formatErrorMessage(raw: string): string {
  if (!raw) return "Unknown error";
  // Provider errors often look like: `400 {"type":"error","error":{...}}`
  const braceIdx = raw.indexOf("{");
  if (braceIdx !== -1) {
    const prefix = raw.slice(0, braceIdx).trim();
    try {
      const parsed = JSON.parse(raw.slice(braceIdx)) as {
        error?: { message?: string; type?: string };
        message?: string;
      };
      const inner = parsed.error?.message ?? parsed.message;
      if (inner) return prefix ? `${prefix} ${inner}` : inner;
    } catch {
      // fall through to raw
    }
  }
  return raw;
}

function haveSameRelevantToolResults(
  message: AgentMessage,
  previous: Map<string, ToolResultMessage> | undefined,
  next: Map<string, ToolResultMessage> | undefined,
): boolean {
  if (previous === next || message.role !== "assistant") return true;
  for (const block of (message as AssistantMessage).content ?? []) {
    if (block.type === "toolCall" && previous?.get(block.toolCallId) !== next?.get(block.toolCallId)) {
      return false;
    }
  }
  return true;
}

export const MessageView = memo(function MessageView({ message, isStreaming, toolResults, modelNames, cwd, onOpenFile, entryId, onFork, forking, onNavigate, prevAssistantEntryId, onEditContent, showTimestamp, prevTimestamp, sessionId }: Props) {
  if (message.role === "user") {
    return <PiUserMessageView message={message as PiUserMessage} cwd={cwd} onOpenFile={onOpenFile} entryId={entryId} onFork={onFork} forking={forking} onNavigate={onNavigate} prevAssistantEntryId={prevAssistantEntryId} onEditContent={onEditContent} />;
  }
  if (message.role === "assistant") {
    return <AssistantMessageView message={message as AssistantMessage} isStreaming={isStreaming} toolResults={toolResults} modelNames={modelNames} cwd={cwd} onOpenFile={onOpenFile} showTimestamp={showTimestamp} prevTimestamp={prevTimestamp} sessionId={sessionId} entryId={entryId} />;
  }
  if (message.role === "toolResult") {
    // Rendered inline under its toolCall — skip standalone rendering if paired
    return null;
  }
  if (message.role === "custom") {
    if ((message as CustomMessage).customType === "compaction") {
      return <CompactionMessageView message={message as CustomMessage} />;
    }
    return <CustomMessageView message={message as CustomMessage} cwd={cwd} onOpenFile={onOpenFile} />;
  }
  if (message.role === "bashExecution") {
    return <BashExecutionView message={message as BashExecutionMessage} sessionId={sessionId} />;
  }
  return null;
}, (prev, next) => {
  return prev.message === next.message
    && prev.isStreaming === next.isStreaming
    && haveSameRelevantToolResults(prev.message, prev.toolResults, next.toolResults)
    && prev.modelNames === next.modelNames
    && prev.cwd === next.cwd
    && prev.onOpenFile === next.onOpenFile
    && prev.entryId === next.entryId
    && prev.onFork === next.onFork
    && prev.forking === next.forking
    && prev.onNavigate === next.onNavigate
    && prev.prevAssistantEntryId === next.prevAssistantEntryId
    && prev.onEditContent === next.onEditContent
    && prev.showTimestamp === next.showTimestamp
    && prev.prevTimestamp === next.prevTimestamp
    && prev.sessionId === next.sessionId;
});

const imagesIn = (content: PiUserMessage["content"] | CustomMessage["content"]): string[] => typeof content === "string" ? [] : content.filter((block): block is ImageContent => block.type === "image").map(imageSource).filter(Boolean);

function PiUserMessageView({ message, cwd, onOpenFile, entryId, onFork, forking, onNavigate, prevAssistantEntryId, onEditContent }: Omit<Props, "message"> & { message: PiUserMessage }) {
  const text = getMessageText(message.content), images = useMemo(() => imagesIn(message.content), [message.content]);
  return <UserMessage text={text} images={images} at={message.timestamp} cwd={cwd} onOpenFile={onOpenFile} forking={forking}
    onEdit={prevAssistantEntryId && onNavigate ? () => { onNavigate(prevAssistantEntryId); onEditContent?.(text); } : undefined}
    onFork={entryId && onFork ? () => onFork(entryId) : undefined} />;
}

/** About four characters each. */
const estimatedTokens = (blocks: AssistantContentBlock[]) => blocks.reduce((sum, block) => sum + (block.type === "text" ? block.text?.length ?? 0 : block.type === "thinking" ? block.thinking?.length ?? 0 : block.type === "toolCall" ? JSON.stringify(block.input ?? {}).length : 0), 0) / 4;

function AssistantMessageView({
  message,
  isStreaming,
  toolResults,
  modelNames,
  cwd,
  onOpenFile,
  showTimestamp,
  prevTimestamp,
  sessionId,
  entryId,
}: {
  message: AssistantMessage;
  isStreaming?: boolean;
  toolResults?: Map<string, ToolResultMessage>;
  modelNames?: Record<string, string>;
  cwd?: string;
  onOpenFile?: (filePath: string) => void;
  showTimestamp?: boolean;
  prevTimestamp?: number;
  sessionId?: string;
  entryId?: string;
}) {
  const blockItems = (message.content ?? [])
    .map((block, originalIndex) => ({ block, originalIndex }))
    .filter(({ block }) => !isEmptyThinkingBlock(block, { isStreaming }));
  const blocks = blockItems.map(({ block }) => block);
  const streamStartRef = useRef<number | null>(null);
  const [tps, setTps] = useState<number | null>(null);
  const blockItemsRef = useRef(blockItems);
  blockItemsRef.current = blockItems;

  // Streaming-based timing for thinking blocks
  const blockStartTimesRef = useRef<Map<number, number>>(new Map());
  const [streamingDurations, setStreamingDurations] = useState<Map<number, number>>(new Map());

  // Thinking duration derived from file timestamps: time from prev message end to this message end
  // This is the total generation time (thinking + any text before first tool call)
  const thinkingDurationFromFile = useMemo<number | undefined>(() => {
    if (!message.timestamp || !prevTimestamp) return undefined;
    const secs = Math.round((message.timestamp - prevTimestamp) / 1000);
    return secs > 0 ? secs : undefined;
  }, [message.timestamp, prevTimestamp]);

  // Tool call durations derived from session file timestamps (accurate for completed messages)
  // assistant message timestamp = when generation ended = when tools started running
  // toolResult timestamp = when tool execution finished
  const toolCallDurations = useMemo<Map<string, number>>(() => {
    const map = new Map<string, number>();
    if (!toolResults || !message.timestamp) return map;
    for (const [callId, result] of toolResults) {
      if (result.timestamp && message.timestamp) {
        const secs = Math.round((result.timestamp - message.timestamp) / 1000);
        if (secs > 0) map.set(callId, secs);
      }
    }
    return map;
  }, [toolResults, message.timestamp]);

  const textContent = blocks
    .filter((b): b is TextContent => b.type === "text")
    .map((b) => b.text)
    .join("\n");

  useEffect(() => {
    if (!isStreaming) {
      // Finalise any un-finished thinking block durations on stream end
      const now = new Date().getTime();
      setStreamingDurations((prev: Map<number, number>) => {
        const next = new Map(prev);
        for (const [idx, start] of blockStartTimesRef.current) {
          if (!next.has(idx)) next.set(idx, Math.round((now - start) / 1000));
        }
        return next;
      });
      streamStartRef.current = null;
      setTps(null);
      return;
    }
    const tick = () => {
      const items = blockItemsRef.current;
      const now = Date.now();

      // Record start time for each block the first time we see it
      items.forEach(({ originalIndex }) => {
        if (!blockStartTimesRef.current.has(originalIndex)) blockStartTimesRef.current.set(originalIndex, now);
      });

      // When a non-last block has a successor already started, finalise its duration
      setStreamingDurations((prev: Map<number, number>) => {
        let changed = false;
        const next = new Map(prev);
        for (let i = 0; i < items.length - 1; i++) {
          const originalIndex = items[i].originalIndex;
          const nextOriginalIndex = items[i + 1].originalIndex;
          if (!next.has(originalIndex) && blockStartTimesRef.current.has(originalIndex)) {
            const start = blockStartTimesRef.current.get(originalIndex)!;
            const nextStart = blockStartTimesRef.current.get(nextOriginalIndex) ?? now;
            next.set(originalIndex, Math.round((nextStart - start) / 1000));
            changed = true;
          }
        }
        return changed ? next : prev;
      });

      const tokens = estimatedTokens(items.map(({ block }) => block));
      if (tokens === 0) return;
      if (streamStartRef.current === null) streamStartRef.current = now;
      const elapsed = (now - streamStartRef.current) / 1000;
      if (elapsed > 0.5) setTps(tokens / elapsed);
    };
    const id = setInterval(tick, 300);
    return () => clearInterval(id);
  }, [isStreaming]);

  if (blocks.length === 0 && !isStreaming && !message.errorMessage) return null;

  const model = message.provider ? modelNames?.[`${message.provider}:${message.model}`] ?? modelNames?.[message.model] ?? message.model : "";
  const tokens = isStreaming ? Math.round(estimatedTokens(blocks)) : 0;
  return <Reply at={showTimestamp && !isStreaming ? message.timestamp : undefined} text={isStreaming ? undefined : textContent} usage={message.usage && !isStreaming ? formatUsage(message.usage) : undefined}
    label={(model || tokens > 0) && <>
      {model && <span>{model}</span>}
      {tokens > 0 && <span className="message-tokens" title="Estimated token count while streaming"><ArrowDown size={11} aria-hidden="true" />{tokens}</span>}
      {tokens > 0 && tps !== null && <span className="message-speed" data-speed={tps >= 50 ? "high" : tps >= 30 ? "good" : tps >= 15 ? "fair" : "low"}>{tps.toFixed(1)} t/s</span>}
    </>}>
    {blockItems.map(({ block, originalIndex }) => (
      <BlockView key={`${entryId ?? "stream"}-${originalIndex}`} block={block} toolResults={toolResults} isStreaming={isStreaming} streamingDuration={streamingDurations.get(originalIndex) ?? (block.type === "thinking" ? thinkingDurationFromFile : undefined)} toolCallDurations={toolCallDurations} cwd={cwd} onOpenFile={onOpenFile} sessionId={sessionId} entryId={entryId} blockIndex={originalIndex} />
    ))}
    {message.errorMessage && <div role="alert" className="message-error">
      <header><strong>Request failed</strong><FailedRequestButton sessionId={sessionId} message={message} /><CopyTextButton text={message.errorMessage} label="Copy error" /></header>
      {formatErrorMessage(message.errorMessage)}
    </div>}
  </Reply>;
}

function BlockView({ block, toolResults, isStreaming, streamingDuration, toolCallDurations, cwd, onOpenFile, sessionId, entryId, blockIndex }: { block: AssistantContentBlock; toolResults?: Map<string, ToolResultMessage>; isStreaming?: boolean; streamingDuration?: number; toolCallDurations?: Map<string, number>; cwd?: string; onOpenFile?: (filePath: string) => void; sessionId?: string; entryId?: string; blockIndex: number }) {
  if (block.type === "text") {
    return <ReplyText streaming={isStreaming} cwd={cwd} onOpenFile={onOpenFile}>{block.text}</ReplyText>;
  }
  if (block.type === "image") {
    const src = imageSource(block);
    if (/^data:image\/(png|jpeg|webp|gif);base64,/i.test(src)) {
      // eslint-disable-next-line @next/next/no-img-element
      return <img alt="Assistant attachment" loading="lazy" src={src} style={{ maxWidth: "100%", maxHeight: "55dvh", objectFit: "contain" }} />;
    }
    return /^https?:\/\//i.test(src) ? <a href={src} target="_blank" rel="noreferrer">Open attached image</a> : <span>Image unavailable</span>;
  }
  if (block.type === "thinking") {
    return <ThinkingBlock live={isStreaming} block={block as ThinkingContent} duration={streamingDuration} sessionId={sessionId} entryId={entryId} blockIndex={blockIndex} />;
  }
  if (block.type === "toolCall") {
    const { toolCallId, toolName, input } = block as ToolCallContent, result = toolResults?.get(toolCallId);
    return <ToolCard name={toolName} input={input} result={result && { text: getMessageText(result.content), isError: result.isError, diff: recordedDiff(result) }} seconds={toolCallDurations?.get(toolCallId)} cwd={cwd} onOpenFile={onOpenFile}>
      <SubAgentModels rows={piSubAgentModels(toolName, input, result?.details)} />
    </ToolCard>;
  }
  return null;
}

/** The diff that Pi's edit tools keep with their result. */
function recordedDiff(result: ToolResultMessage): string | undefined {
  const { patch, diff } = (result.details ?? {}) as { patch?: unknown; diff?: unknown };
  return [patch, diff].find((text): text is string => typeof text === "string" && !!text);
}

function ThinkingBlock({ block, duration, sessionId, entryId, blockIndex, live }: {
  live?: boolean;
  block: ThinkingContent;
  duration?: number;
  sessionId?: string;
  entryId?: string;
  blockIndex: number;
}) {
  const scope = useWorkspaceScope();
  const { loadThinkingContent } = messageViewFor(scope);

  const index = block.sourceBlockIndex ?? blockIndex;
  const load = useCallback(async () => {
    if (!sessionId || !entryId) throw new Error("Thinking content unavailable");
    return loadThinkingContent(sessionId, entryId, index);
  }, [sessionId, entryId, index, loadThinkingContent]);
  return <InlineThinking text={block.thinking} duration={duration} live={live} load={block.deferred ? load : undefined} />;
}

function CompactionMessageView({ message }: { message: CustomMessage }) {
  const summary = getMessageText(message.content);
  const parsedSummary = useMemo(() => parseCompactionSummary(summary), [summary]), time = messageTime(message.timestamp);
  return <section className="message-card">
    <header><strong>compaction</strong>{time && <time>{time}</time>}</header>
    <div className="message-card-body">
      <h3>Conversation compacted</h3>
      <p>The conversation history before this point was compacted into the following summary:</p>
      {parsedSummary.body ? <MarkdownBody className="markdown-compaction-message">{parsedSummary.body}</MarkdownBody> : <small>(no summary)</small>}
      <CompactionFileMetadata readFiles={parsedSummary.readFiles} modifiedFiles={parsedSummary.modifiedFiles} />
    </div>
  </section>;
}

function CompactionFileMetadata({ readFiles, modifiedFiles }: { readFiles: string[]; modifiedFiles: string[] }) {
  const total = readFiles.length + modifiedFiles.length;
  if (total === 0) return null;

  const parts = [];
  if (readFiles.length > 0) parts.push(`${readFiles.length} read`);
  if (modifiedFiles.length > 0) parts.push(`${modifiedFiles.length} modified`);

  return (
    <details className="compaction-file-details">
      <summary>File context: {parts.join(", ")}</summary>
      {modifiedFiles.length > 0 && <CompactionFileList title="Modified files" files={modifiedFiles} />}
      {readFiles.length > 0 && <CompactionFileList title="Read files" files={readFiles} />}
    </details>
  );
}

function CompactionFileList({ title, files }: { title: string; files: string[] }) {
  return (
    <div className="compaction-file-section">
      <div className="compaction-file-title">{title}</div>
      <ul className="compaction-file-list">
        {files.map((file) => (
          <li key={file}>{file}</li>
        ))}
      </ul>
    </div>
  );
}

/** What an extension says. A note for the model only, such as the state a Bot gets with each turn, is one line to look at when needed. */
function CustomMessageView({ message, cwd, onOpenFile }: { message: CustomMessage; cwd?: string; onOpenFile?: (filePath: string) => void }) {
  const hidden = message.display === false, [open, setOpen] = useState(false);
  const text = getMessageText(message.content), images = imagesIn(message.content), time = messageTime(message.timestamp), title = message.customType || "extension";
  const details = message.details === undefined ? "" : safeJson(message.details);
  if (hidden && !open) return <button type="button" className="hidden-note" aria-expanded={false} onClick={() => setOpen(true)}><ChevronRight size={13} aria-hidden="true" />{title}</button>;
  return <section className="message-card">
    <header><strong>{title}</strong>{hidden && <span>hidden extension message</span>}{time && <time>{time}</time>}</header>
    <div className="message-card-body">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {images.length > 0 && <div className="message-images">{images.map((source, index) => <img key={index} src={source} alt="" />)}</div>}
      {text ? <MarkdownBody className="markdown-custom-message" cwd={cwd} onOpenFile={onOpenFile}>{text}</MarkdownBody> : <small>(no message)</small>}
    </div>
    <footer>
      {(text || details) && <CopyTextButton text={text || details} />}
      {hidden ? <button type="button" onClick={() => setOpen(false)}>Collapse</button> : details && <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Hide details" : "Show details"}</button>}
    </footer>
    {details && open && <pre>{details}</pre>}
  </section>;
}

function getMessageText(content: string | readonly { type: string }[]): string {
  return typeof content === "string" ? content : content.filter((block): block is TextContent => block.type === "text").map((block) => block.text).join("\n");
}

function imageSource(img: ImageContent): string {
  const flat = img as unknown as { data?: string; mimeType?: string };
  if (img.source) {
    return img.source.type === "base64"
      ? `data:${img.source.media_type};base64,${img.source.data}`
      : img.source.url ?? "";
  }
  return flat.data ? `data:${flat.mimeType};base64,${flat.data}` : "";
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function formatUsage(usage: {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: { total: number };
}): string {
  const parts = [];
  if (usage.input) parts.push(`${usage.input.toLocaleString()} in`);
  if (usage.output) parts.push(`${usage.output.toLocaleString()} out`);
  if (usage.cacheRead) parts.push(`${usage.cacheRead.toLocaleString()} cache R`);
  if (usage.cacheWrite) parts.push(`${usage.cacheWrite.toLocaleString()} cache W`);
  if (usage.cost?.total) parts.push(`$${usage.cost.total.toFixed(4)}`);
  return parts.join(" · ");
}

function BashExecutionView({ message, sessionId }: { message: BashExecutionMessage; sessionId?: string }) {
  const scope = useWorkspaceScope();
  const { fetch } = scope;

  const [fullOutput, setFullOutput] = useState<string | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);
  const [fullError, setFullError] = useState<string | null>(null);

  const isPending = !message.output && message.exitCode === undefined && !message.cancelled;
  const isError = message.cancelled || (message.exitCode !== undefined && message.exitCode !== 0);
  const fullOutputUrl = sessionId && message.fullOutputPath
    ? `/api/agent/${encodeURIComponent(sessionId)}/bash-output?path=${encodeURIComponent(message.fullOutputPath)}`
    : null;
  const showFullButton = message.truncated && fullOutputUrl && fullOutput === null;
  const displayOutput = fullOutput ?? message.output;

  async function loadFullOutput() {
    if (!fullOutputUrl) return;
    setLoadingFull(true);
    setFullError(null);
    try {
      const res = await fetch(fullOutputUrl);
      const d = await res.json() as { success?: boolean; data?: { output?: string }; error?: string };
      if (d.success) {
        setFullOutput(d.data?.output ?? "");
      } else {
        setFullError(d.error ?? "failed");
      }
    } catch (e) {
      setFullError(String(e));
    } finally {
      setLoadingFull(false);
    }
  }

  // A command of the user's looks like one the agent ran.
  return <div className="message">
    <ToolCard name={message.excludeFromContext ? "bash (local)" : "bash"} input={{ command: message.command }} result={isPending ? undefined : { text: displayOutput ?? "", isError }} />
    {message.truncated && fullOutputUrl && <div className="message-more">
      {showFullButton && <button type="button" onClick={loadFullOutput} disabled={loadingFull}>{loadingFull ? "loading…" : "view full output"}</button>}
      <a href={`${fullOutputUrl}&download=1`}>download full output</a>
      {fullError && <span>({fullError})</span>}
    </div>}
  </div>;
}

const messageViewFor = workspaceService(scope => {
  const thinkingContentCache = new Map<string, Promise<string>>();
  const { fetch } = scope;
  function loadThinkingContent(sessionId: string, entryId: string, blockIndex: number): Promise<string> {
    const key = `${sessionId}:${entryId}:${blockIndex}`;
    const cached = thinkingContentCache.get(key);
    if (cached) {
      thinkingContentCache.delete(key);
      thinkingContentCache.set(key, cached);
      return cached;
    }

    const request = fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/entries/${encodeURIComponent(entryId)}/thinking?blockIndex=${blockIndex}`,
    ).then(async (response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json() as { thinking?: unknown };
      if (typeof data.thinking !== "string") throw new Error("Invalid thinking response");
      return data.thinking;
    }).catch((error) => {
      thinkingContentCache.delete(key);
      throw error;
    });

    thinkingContentCache.set(key, request);
    if (thinkingContentCache.size > MAX_THINKING_CACHE_ENTRIES) {
      const oldestKey = thinkingContentCache.keys().next().value;
      if (oldestKey) thinkingContentCache.delete(oldestKey);
    }
    return request;
  }

  return { loadThinkingContent };
});
