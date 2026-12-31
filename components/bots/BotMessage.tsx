"use client";

import { Bot as BotIcon } from "lucide-react";
import { useUiLanguage } from "@/hooks/useUiLanguage";
import { botMessage } from "@/lib/bot-types";
import { MarkdownBody } from "../MarkdownBody";

/** What the server sent for a Bot: one line per piece of work, the whole text on request. */
export function BotMessage({ text, time, cwd, onOpenFile }: { text: string; time: string | null; cwd?: string; onOpenFile?: (path: string) => void }) {
  const sent = botMessage(text, useUiLanguage().messages.tasks);
  if (!sent) return null;
  const { label, lines } = sent;
  return <details className="bot-message" data-chat-message>
    <summary><BotIcon size={13} aria-hidden="true" /><strong>{label}</strong><span>{lines.map((line, index) => <span key={index}>{line}</span>)}</span>{time && <time>{time}</time>}</summary>
    <div className="bot-message-text"><MarkdownBody cwd={cwd} onOpenFile={onOpenFile}>{text}</MarkdownBody></div>
  </details>;
}
