"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Check, Copy, CornerDownRight, GitFork } from "lucide-react";
import { copyText } from "@/lib/clipboard";
import { botMessage } from "@/lib/bot-types";
import { BotMessage } from "../bots/BotMessage";
import { QuoteButton } from "../composer/MessageQuote";
import { MarkdownBody } from "../MarkdownBody";

/** The two sides of every conversation, whichever agent it is with. What is said is passed in; how it looks and what can be done with it is decided here. */

export function messageTime(at?: number): string | null {
  if (!at) return null;
  const date = new Date(at), now = new Date(), time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (date.toDateString() === now.toDateString()) return time;
  return `${date.toLocaleDateString([], { month: "short", day: "numeric", year: date.getFullYear() !== now.getFullYear() ? "numeric" : undefined })} ${time}`;
}

function CopyMessage({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return <button type="button" title="Copy message" data-done={copied || undefined} onClick={() => void copyText(text).then(() => setCopied(true), () => undefined)}>{copied ? <Check size={12} /> : <Copy size={12} />}{copied ? "Copied" : "Copy"}</button>;
}

const Time = ({ at }: { at?: number }) => { const time = messageTime(at); return time && <time>{time}</time>; };

export function UserMessage({ text, images = [], at, cwd, onOpenFile, onEdit, onFork, forking }: { text: string; /** Addresses of attached images. */ images?: string[]; at?: number; cwd?: string; onOpenFile?: (path: string) => void; onEdit?: () => void; onFork?: () => void; forking?: boolean }) {
  const sent = botMessage(text);
  if (sent) return <BotMessage {...sent} text={text} time={messageTime(at)} cwd={cwd} onOpenFile={onOpenFile} />;
  return <div className="message is-user" data-chat-message>
    <div className="message-bubble">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {images.length > 0 && <div className="message-images">{images.map((source, index) => <img key={index} src={source} alt="" />)}</div>}
      {text && <MarkdownBody className="markdown-user-message" cwd={cwd} onOpenFile={onOpenFile}>{text}</MarkdownBody>}
    </div>
    <div className="message-actions">
      <div className="message-buttons" data-busy={forking || undefined}>
        {text && <><QuoteButton text={text} /><CopyMessage text={text} /></>}
        {onEdit && <button type="button" title="Edit from here — branches within this session" onClick={onEdit}><CornerDownRight size={12} />Edit from here</button>}
        {onFork && <button type="button" title={forking ? "Creating new session…" : "New session — creates an independent copy from here"} disabled={forking} onClick={onFork}><GitFork size={12} />{forking ? "Creating…" : "New session"}</button>}
      </div>
      <Time at={at} />
    </div>
  </div>;
}

/** `text` is what can be quoted and copied; without it, a time or a usage there is nothing below the reply. */
export function Reply({ children, label, text, usage, at }: { children: ReactNode; label?: ReactNode; text?: string; usage?: string; at?: number }) {
  return <div className="message is-reply" data-chat-message>
    {label && <div className="message-label">{label}</div>}
    <div className="message-parts">{children}</div>
    {(text || usage || !!at) && <div className="message-actions">
      {usage && <span className="message-usage">{usage}</span>}
      {text && <QuoteButton text={text} />}
      {text && <div className="message-buttons"><CopyMessage text={text} /></div>}
      <Time at={at} />
    </div>}
  </div>;
}

export function ReplyText({ children, streaming, cwd, onOpenFile }: { children: string; streaming?: boolean; cwd?: string; onOpenFile?: (path: string) => void }) {
  return <MarkdownBody className="message-quote-source" isStreaming={streaming} cwd={cwd} onOpenFile={onOpenFile}>{children}</MarkdownBody>;
}
