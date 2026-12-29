"use client";

import { memo, type ReactNode } from "react";
import type { CodexConversationItem } from "@/lib/agents/codex-conversation";
import { CodexAgentsCard } from "../agents/codex/CodexAgentsCard";
import { ActiveTurn, InlineThinking } from "../ConversationDisplay";
import { Reply, ReplyText, UserMessage } from "./Message";
import { ToolCard } from "./ToolCard";

/** One item of a Claude or Codex conversation, in the parts Pi's messages are made of too. */
export const AgentItem = memo(function AgentItem({ item, timed, live, activeTurn = false, cwd, onOpenFile, onFork, detail }: {
  item: CodexConversationItem;
  /** The reply that ends its turn. */
  timed?: boolean;
  /** Thinking that is being written. */
  live?: boolean;
  activeTurn?: boolean;
  cwd?: string;
  onOpenFile?: (path: string) => void;
  onFork?: (itemId: string) => void;
  /** Shown under a tool call (Claude's sub-agent steps). */
  detail?: (item: CodexConversationItem) => ReactNode;
}) {
  switch (item.kind) {
    case "message":
      if (!item.text.trim()) return null;
      if (item.role === "user") return <UserMessage text={item.text} at={item.at} cwd={cwd} onOpenFile={onOpenFile} onFork={onFork && (() => onFork(item.id))} />;
      return <Reply text={item.streaming ? undefined : item.text} at={timed ? item.at : undefined}><ReplyText streaming={item.streaming} cwd={cwd} onOpenFile={onOpenFile}>{item.text}</ReplyText></Reply>;
    case "plan": case "review":
      return <Reply text={item.kind === "plan" && item.streaming ? undefined : item.text}><ReplyText streaming={item.kind === "plan" && item.streaming} cwd={cwd} onOpenFile={onOpenFile}>{item.text}</ReplyText></Reply>;
    case "reasoning": {
      const text = item.summary || item.content;
      return text.trim() ? <ActiveTurn.Provider value={activeTurn}><InlineThinking text={text} live={live} /></ActiveTurn.Provider> : null;
    }
    case "command": {
      const failed = item.status === "cancelled" || (item.exitCode != null && item.exitCode !== 0);
      const seconds = item.durationMs ? Math.round(item.durationMs / 1000) : 0;
      // A running command already shows what it has printed.
      return <ToolCard name="bash" input={{ command: item.command }} result={item.done || item.output ? { text: item.output ?? "", isError: failed } : undefined} running={!item.done} seconds={seconds || undefined} />;
    }
    case "tool": return <ToolCard name={item.title || "tool"} result={item.done || item.output ? { text: item.output ?? "" } : undefined} running={!item.done} />;
    case "fileChange": return <ToolCard name="edit" files={item.files} result={item.done ? { text: item.files.join("\n") || "(no files reported)", isError: item.isError, diff: item.diff } : undefined} cwd={cwd} onOpenFile={onOpenFile} />;
    case "toolCall": return <><ToolCard name={item.toolName} input={item.input} result={item.done ? { text: item.output ?? "", isError: item.isError, diff: item.diff } : undefined} cwd={cwd} onOpenFile={onOpenFile} />{detail?.(item)}</>;
    case "todo": return <TodoList item={item} />;
    case "agents": return <CodexAgentsCard item={item} />;
    case "notice": return <div className="message-notice" data-tone={item.tone} role={item.tone === "error" ? "alert" : undefined}>{item.text}</div>;
  }
});

const TODO_MARKS = { pending: "○", inProgress: "◐", completed: "●" } as const;
const TODO_LABELS = { pending: "pending", inProgress: "in progress", completed: "done" } as const;
function TodoList({ item }: { item: Extract<CodexConversationItem, { kind: "todo" }> }) {
  const done = item.steps.filter((step) => step.status === "completed").length;
  return <section className="agent-todo" aria-label="Tasks">
    <header><strong>Tasks</strong><span>{done}/{item.steps.length} done</span></header>
    {item.explanation && <p>{item.explanation}</p>}
    <ol>{item.steps.map((step, index) => <li key={index} className={`is-${step.status}`} aria-label={`${step.text} (${TODO_LABELS[step.status]})`}><span aria-hidden="true">{TODO_MARKS[step.status]}</span><span>{step.text}</span></li>)}</ol>
  </section>;
}
