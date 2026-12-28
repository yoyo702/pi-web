"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Archive, ArrowLeft, MessageSquare, Plus, Search, Settings } from "lucide-react";
import { useBots } from "@/hooks/useBots";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useWorkspaceStatusSelector } from "@/hooks/useWorkspaceStatus";
import { BOT_WORK_ENDED, botStatus, type BotChat } from "@/lib/bot-types";
import { changeChat, type ChatAction } from "@/lib/chat-actions";
import { confirmAction } from "@/lib/confirm-action";
import { fetchJsonFor } from "@/lib/fetch-json";
import { locateRow } from "@/lib/locate-row";
import { relativeTime } from "@/lib/relative-time";
import { ActionMenu, MenuButton } from "../ActionMenu";
import { ProductStatusDot } from "../ProductStatus";
import { useWorkspaceActions } from "../workspace/WorkspaceActions";
import { BotAvatar, EngineIcon } from "./BotAvatar";

/** The second column in a Bot: who it is and its chats, whichever agent they run on. */
export function BotChats({ workspace, activeId, reveal }: { workspace: string; activeId: string | null; /** A chat to find in the list; a new key asks again. */ reveal?: { id: string; key: number } | null }) {
  const bot = useBots().find((item) => item.workspace === workspace);
  const scope = useWorkspaceScope(), { fetchJsonWithTimeout } = fetchJsonFor(scope);
  const { openBotChat, newBotChat, manageBots, chatChanged } = useWorkspaceActions();
  const [chats, setChats] = useState<BotChat[] | null>(null), [archived, setArchived] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [query, setQuery] = useState(""), [error, setError] = useState<string | null>(null);
  const id = bot?.id;
  // Its chats change with runs of any agent; each change asks once.
  const signal = useWorkspaceStatusSelector((snapshot) => [snapshot.botsRevision, snapshot.runningSessionIds?.join(), snapshot.claudeRuntimes?.filter((item) => item.cwd === workspace).map((item) => item.sessionId + item.state).join(), snapshot.codexRuntimes?.filter((item) => item.cwd === workspace).map((item) => item.threadId + item.state).join()].join("|"));
  const latest = useRef(0);
  const load = useCallback(async () => {
    if (!id) return;
    const request = ++latest.current;
    try {
      const { response, body } = await fetchJsonWithTimeout<{ chats?: BotChat[]; error?: string }>(`/api/bots/chats?id=${encodeURIComponent(id)}${archived ? "&archived=1" : ""}`, { cache: "no-store" }, 30_000);
      if (request !== latest.current) return;
      if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
      setChats(body.chats ?? []); setError(null);
    } catch (cause) { if (request === latest.current) setError(cause instanceof Error ? cause.message : "Could not load the chats"); }
  }, [archived, fetchJsonWithTimeout, id]);
  useEffect(() => { const timer = setTimeout(() => void load(), 250); return () => clearTimeout(timer); }, [load, signal, activeId]);
  useEffect(() => { const focus = () => { if (document.visibilityState === "visible") void load(); }; document.addEventListener("visibilitychange", focus); return () => document.removeEventListener("visibilitychange", focus); }, [load]);

  const list = useRef<HTMLElement>(null), handled = useRef(reveal?.key), other = useRef(false);
  const show = useCallback((next: boolean) => { latest.current++; setArchived(next); setChats(null); setQuery(""); setError(null); }, []);
  useEffect(() => {
    if (!reveal || !chats || handled.current === reveal.key) return;
    if (!chats.some((chat) => chat.id === reveal.id)) {
      // It can be among those put away.
      if (other.current) { handled.current = reveal.key; other.current = false; } else { other.current = true; show(!archived); }
      return;
    }
    handled.current = reveal.key; other.current = false;
    setQuery("");
    const frame = requestAnimationFrame(() => { const row = list.current?.querySelector<HTMLElement>(`[data-chat="${CSS.escape(reveal.id)}"]`); if (row) locateRow(row); });
    return () => cancelAnimationFrame(frame);
  }, [archived, chats, reveal, show]);

  if (!bot) return <div className="bot-chats"><p className="bot-empty">Loading…</p></div>;
  const act = async (chat: BotChat, action: ChatAction, name?: string) => {
    setError(null);
    try {
      const warning = await changeChat(scope, { ...chat, cwd: workspace }, action, name);
      if (warning) setError(warning);
      chatChanged(chat, action, name);
      setChats((current) => current?.flatMap((item) => item.id !== chat.id ? [item] : name ? [{ ...item, title: name }] : []) ?? null); void load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : `Could not ${action} the chat`); }
  };
  const remove = async (chat: BotChat) => { if (await confirmAction(`Delete the chat “${chat.title}”? Work it handed out stays.`)) await act(chat, "delete"); };
  const rename = (chat: BotChat, value: string) => { setRenaming(null); if (value.trim() && value.trim() !== chat.title) void act(chat, "rename", value.trim()); };
  // Its results are still to come back into the chat.
  const waits = (chat: BotChat) => chat.state !== "idle" || bot.works.some((work) => work.chatId === chat.id && !BOT_WORK_ENDED.has(work.status));
  const needle = query.trim().toLowerCase(), shown = chats?.filter((chat) => !needle || chat.title.toLowerCase().includes(needle));
  return <div className="bot-chats">
    <button type="button" className="bot-chats-who" title="Bot settings" onClick={() => manageBots(bot.id)}><BotAvatar bot={bot} size={36} state={botStatus(bot).state} /><span><strong>{bot.name}</strong><small>@{bot.handle}</small></span><Settings size={15} /></button>
    {archived ? <button type="button" className="bot-page-back" onClick={() => show(false)}><ArrowLeft size={14} />Archived chats</button>
      : <button type="button" className="bot-chats-new" onClick={() => newBotChat(bot)}><Plus size={15} />New chat</button>}
    {(chats?.length ?? 0) > 6 && <label className="bot-chats-search"><Search size={13} aria-hidden="true" /><input type="search" aria-label="Search chats" placeholder="Search chats" value={query} onChange={(event) => setQuery(event.target.value)} /></label>}
    {error && <p role="alert" className="bot-error">{error}</p>}
    <nav ref={list} aria-label={`${archived ? "Archived chats" : "Chats"} of ${bot.name}`}>
      {shown?.map((chat) => <div key={`${chat.engine}:${chat.id}`} className={`bot-chat${chat.id === activeId ? " is-active" : ""}`}>
        {renaming === chat.id ? <input aria-label={`New name of ${chat.title}`} autoFocus defaultValue={chat.title} maxLength={200} onFocus={(event) => event.currentTarget.select()} onBlur={(event) => rename(chat, event.currentTarget.value)}
          onKeyDown={(event) => { if (event.nativeEvent.isComposing) return; if (event.key === "Enter") rename(chat, event.currentTarget.value); if (event.key === "Escape") { event.stopPropagation(); setRenaming(null); } }} /> : <>
          <button type="button" data-chat={chat.id} aria-current={chat.id === activeId ? "page" : undefined} onClick={() => openBotChat(bot, chat)}><EngineIcon engine={chat.engine} size={14} /><span>{chat.title}</span>{chat.state !== "idle" ? <ProductStatusDot status={chat.state === "waiting" ? "approval" : "running"} size={7} /> : <small>{relativeTime(chat.updatedAt)}</small>}</button>
          <ActionMenu label={`Manage ${chat.title}`}>
            <MenuButton onClick={() => setRenaming(chat.id)}>Rename</MenuButton>
            {archived ? <MenuButton onClick={() => void act(chat, "unarchive")}>Restore</MenuButton>
              : <MenuButton disabled={waits(chat)} title={waits(chat) ? "Its work has not ended" : undefined} onClick={() => void act(chat, "archive")}>Archive</MenuButton>}
            <MenuButton danger onClick={() => void remove(chat)}>Delete…</MenuButton>
          </ActionMenu>
        </>}
      </div>)}
      {chats && !chats.length && <p className="bot-empty">{archived ? "Nothing archived." : <><MessageSquare size={15} /> No chats yet. They share its memory, projects and work.</>}</p>}
      {!chats && !error && <p className="bot-empty">Loading…</p>}
    </nav>
    {!archived && <button type="button" className="bot-more" onClick={() => show(true)}><Archive size={13} />Archived</button>}
  </div>;
}
