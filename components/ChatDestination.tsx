"use client";

import { useContext, type ReactNode } from "react";
import { useIsMobile } from "@/hooks/useIsMobile";
import type { BotEngine } from "@/lib/bot-types";
import { ChatSource } from "./bots/BotStrip";
import { useWorkspaceActions } from "./workspace/WorkspaceActions";

const NAMES: Record<BotEngine, string> = { pi: "Pi", claude: "Claude", codex: "Codex" };

/** The chat around it, as a button that finds it in the list beside. */
function LocateChat({ children }: { children: ReactNode }) {
  const chat = useContext(ChatSource), { revealChat } = useWorkspaceActions();
  if (!chat) return null;
  return <div role="group" aria-label="Message destination" className="chat-destination">
    <button type="button" disabled={!chat.sessionId} aria-label="Locate current session in list" onClick={() => revealChat({ engine: chat.engine, id: chat.sessionId, cwd: chat.cwd })}
      title={chat.sessionId ? `Locate in session list: ${chat.title} · ${chat.sessionId}\n${chat.cwd}` : `New ${NAMES[chat.engine]} session`}>{children}</button>
  </div>;
}

/** Under every message box: which chat the message goes to. On phones the title above the chat says it. */
export function ChatDestination() {
  const chat = useContext(ChatSource), mobile = useIsMobile();
  if (!chat || mobile) return null;
  return <LocateChat>{chat.sessionId ? `${chat.title || `${NAMES[chat.engine]} chat`} · #${chat.sessionId.slice(0, 8)}` : `New ${NAMES[chat.engine]} session`}</LocateChat>;
}

/** The title above a Claude or Codex chat; on phones it locates the chat, as Pi's title does. */
export function ChatHeading({ label, title, cwd, isNew }: { label: string; title: string; cwd: string; isNew: boolean }) {
  const mobile = useIsMobile();
  const text = <><strong>{label}{title ? ` · ${title}` : isNew ? " · New chat" : ""}</strong><span title={cwd}> · {cwd}</span></>;
  return <span className="chat-heading">{mobile ? <LocateChat>{text}</LocateChat> : text}</span>;
}
