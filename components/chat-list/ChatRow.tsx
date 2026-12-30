"use client";

import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Star } from "lucide-react";
import { favoriteConversationsFor, isFavoriteConversation, useFavoriteConversations } from "@/hooks/useFavoriteConversations";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import type { BotEngine } from "@/lib/bot-types";
import { changeChat, type ChatAction } from "@/lib/chat-actions";
import { confirmAction } from "@/lib/confirm-action";
import { isComposingKeyEvent } from "@/lib/keyboard";
import { locateRow } from "@/lib/locate-row";
import type { ProductStatusId } from "@/lib/product-status";
import { relativeTime } from "@/lib/relative-time";
import { ActionMenu, MenuButton, MenuDivider } from "../ActionMenu";
import { FAVORITE_COLOR } from "../FavoriteButton";
import { ProductStatusDot } from "../ProductStatus";

export interface ChatRowProps {
  labels?: { menu: string; manage: string; add: string; remove: string; rename: string; archive: string; restore: string; delete: string; cancel: string; deleteChat(title: string): string };
  chat: { engine: BotEngine; id: string; cwd: string; projectRoot?: string; title: string };
  archived: boolean;
  selected: boolean;
  /** When it last said something. */
  at: string;
  status?: ProductStatusId | null;
  /** Under the title. */
  detail?: ReactNode;
  tooltip?: string;
  /** Before the title: which agent, or that it is a fork. */
  leading?: ReactNode;
  /** Always there, after the menu. */
  trailing?: ReactNode;
  depth?: number;
  /** What only this list or agent offers, above what every chat has. */
  menu?: ReactNode;
  /** The name it was given, where an empty one goes back to its first message. */
  givenName?: string;
  /** Why it cannot be put away now. */
  keep?: string;
  /** What else to know before it is deleted. */
  deleteNote?: string;
  /** A new value brings the row into view and marks it. */
  revealKey?: number;
  onRevealed?(): void;
  /** Left out where it cannot be opened, such as an archived chat of Codex. */
  onOpen?(): void;
  /** Its agent has done it. */
  onChanged(action: ChatAction, name?: string): void;
}

/** The longest name each agent takes. */
const NAME_LIMIT: Record<BotEngine, number> = { pi: 200, claude: 120, codex: 120 };
const NAMES: Record<ChatAction, string> = { rename: "Rename", archive: "Archive", unarchive: "Restore", delete: "Delete" };

/** One chat in any list of chats, on any agent: the same row, menu, renaming and deleting everywhere. */
export function ChatRow({ chat, labels, archived, selected, at, status, detail, tooltip, leading, trailing, depth = 0, menu, givenName, keep, deleteNote, revealKey, onRevealed, onOpen, onChanged }: ChatRowProps) {
  const scope = useWorkspaceScope(), { toggleFavoriteConversation } = favoriteConversationsFor(scope);
  const starred = isFavoriteConversation(useFavoriteConversations(), { kind: chat.engine, id: chat.id });
  const [mode, setMode] = useState<"row" | "rename" | "delete">("row"), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const row = useRef<HTMLDivElement>(null), done = useRef(false), revealed = useRef(onRevealed);
  useEffect(() => { revealed.current = onRevealed; });
  useEffect(() => {
    if (revealKey === undefined) return;
    const frame = requestAnimationFrame(() => { if (row.current) locateRow(row.current); revealed.current?.(); });
    return () => cancelAnimationFrame(frame);
  }, [revealKey]);
  useEffect(() => { if (!error) return; const timer = setTimeout(() => setError(null), 6000); return () => clearTimeout(timer); }, [error]);

  const act = async (action: ChatAction, name?: string): Promise<boolean> => {
    setBusy(true); setError(null);
    try {
      const warning = await changeChat(scope, chat, action, name);
      onChanged(action, name);
      if (warning) void confirmAction(warning);
      return true;
    } catch (cause) { setError(`${NAMES[action]} failed: ${cause instanceof Error ? cause.message : String(cause)}`); return false; }
    finally { setBusy(false); }
  };
  const current = givenName ?? chat.title;
  const rename = async (value: string) => {
    const name = value.trim();
    if (done.current) return;
    done.current = true;
    if (name === current || (!name && givenName === undefined)) return setMode("row");
    // Stays open when it was refused, so nothing has to be typed again.
    if (await act("rename", name)) setMode("row"); else done.current = false;
  };
  /** Escape keeps the chat. An Enter still held down from the menu is no answer. */
  const answering = (event: KeyboardEvent) => {
    if (event.key === "Enter" && event.repeat) event.preventDefault();
    if (event.key !== "Escape") return;
    event.preventDefault(); event.stopPropagation();
    if (!busy) { setMode("row"); row.current?.focus(); }
  };
  return <div ref={row} className="chat-row" data-chat={chat.id} data-mode={mode} data-owns-escape={mode === "delete" || undefined} onKeyDown={mode === "delete" ? answering : undefined} aria-current={selected ? "true" : undefined} aria-busy={busy || undefined} tabIndex={-1} style={depth ? { paddingLeft: depth * 12 } : undefined}>
    {mode === "rename" ? <span className="chat-row-edit">
      <input aria-label={`New name of ${chat.title}`} autoFocus defaultValue={current} maxLength={NAME_LIMIT[chat.engine]} readOnly={busy} onFocus={(event) => event.currentTarget.select()} onBlur={(event) => void rename(event.currentTarget.value)}
        onKeyDown={(event) => { if (isComposingKeyEvent(event)) return; if (event.key === "Enter") void rename(event.currentTarget.value); if (event.key === "Escape") { event.stopPropagation(); done.current = true; setError(null); setMode("row"); } }} />
      {error && <small role="alert" title={error}>{error}</small>}
    </span> : mode === "delete" ? <>
      <span className="chat-row-text"><strong>{labels?.deleteChat(chat.title) ?? `Delete “${chat.title}”?`}</strong><small title={deleteNote}>{deleteNote ?? "With its saved copies in this browser"}</small></span>
      <button type="button" className="chat-row-button is-danger" autoFocus disabled={busy} onClick={async () => { if (!await act("delete")) setMode("row"); }}>{labels?.delete ?? "Delete"}</button>
      <button type="button" className="chat-row-button" disabled={busy} onClick={() => setMode("row")}>{labels?.cancel ?? "Cancel"}</button>
    </> : <>
      <button type="button" className="chat-row-main" disabled={busy} aria-disabled={!onOpen || undefined} title={tooltip ?? chat.title} onClick={onOpen}>
        {leading}
        <span className="chat-row-text">
          <strong>{starred && <Star size={10} aria-label="Favorite" fill="currentColor" color={FAVORITE_COLOR} />}<span>{chat.title}</span></strong>
          {error ? <small role="alert" title={error}>{error}</small> : detail && <small>{detail}</small>}
        </span>
        <span className="chat-row-when">{status && status !== "idle" && <ProductStatusDot status={status} size={7} />}{relativeTime(at)}</span>
      </button>
      <ActionMenu title={labels?.menu} label={`${labels?.manage ?? "Manage"} ${chat.title}`}>
        {menu && <>{menu}<MenuDivider /></>}
        <MenuButton onClick={() => void toggleFavoriteConversation({ kind: chat.engine, id: chat.id, title: chat.title, cwd: chat.cwd, projectRoot: chat.projectRoot })}>{starred ? labels?.remove ?? "Remove from favorites" : labels?.add ?? "Add to favorites"}</MenuButton>
        <MenuButton onClick={() => { done.current = false; setMode("rename"); }}>{labels?.rename ?? "Rename"}</MenuButton>
        {archived ? <MenuButton onClick={() => void act("unarchive")}>{labels?.restore ?? "Restore"}</MenuButton> : <MenuButton disabled={!!keep} title={keep} onClick={() => void act("archive")}>{labels?.archive ?? "Archive"}</MenuButton>}
        <MenuButton danger onClick={() => setMode("delete")}>{labels?.delete ?? "Delete"}…</MenuButton>
      </ActionMenu>
      {trailing}
    </>}
  </div>;
}
