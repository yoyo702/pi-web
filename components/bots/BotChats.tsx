"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { MessageSquare, Plus, Settings } from "lucide-react";
import { useBots } from "@/hooks/useBots";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useWorkspaceStatusSelector } from "@/hooks/useWorkspaceStatus";
import { BOT_WORK_ENDED, botStatus, type BotChat } from "@/lib/bot-types";
import { fetchJsonFor } from "@/lib/fetch-json";
import { useWorkspaceActions } from "../workspace/WorkspaceActions";
import { ChatListTools } from "../chat-list/ChatListTools";
import { ChatRow } from "../chat-list/ChatRow";
import { EngineIcon } from "../EngineIcon";
import { BotAvatar } from "./BotAvatar";

/** The second column in a Bot: who it is and its chats, whichever agent they run on. */
export function BotChats({ workspace, activeId, reveal, onRevealed }: { workspace: string; activeId: string | null; /** A chat to find in the list; a new key asks again. */ reveal?: { id: string; key: number } | null; /** It was found, or is in neither list. */ onRevealed?(): void }) {
  const bot = useBots().find((item) => item.workspace === workspace);
  const scope = useWorkspaceScope(), { fetchJsonWithTimeout } = fetchJsonFor(scope);
  const { openBotChat, newBotChat, manageBots, chatChanged } = useWorkspaceActions();
  const [chats, setChats] = useState<BotChat[] | null>(null), [archived, setArchived] = useState(false);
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

  const [found, setFound] = useState<{ id: string; key: number } | null>(null), other = useRef(false);
  const show = useCallback((next: boolean) => { latest.current++; setArchived(next); setChats(null); setQuery(""); setError(null); }, []);
  useEffect(() => {
    if (!reveal || !chats) return;
    if (!chats.some((chat) => chat.id === reveal.id)) {
      // It can be among those put away.
      if (other.current) { other.current = false; onRevealed?.(); } else { other.current = true; show(!archived); }
      return;
    }
    other.current = false;
    setQuery("");
    setFound(reveal);
    onRevealed?.();
  }, [archived, chats, onRevealed, reveal, show]);

  if (!bot) return <div className="bot-chats"><p className="bot-empty">Loading…</p></div>;
  // Its results are still to come back into the chat.
  const waits = (chat: BotChat) => chat.state !== "idle" || bot.works.some((work) => work.chatId === chat.id && !BOT_WORK_ENDED.has(work.status));
  const needle = query.trim().toLowerCase(), shown = chats?.filter((chat) => !needle || chat.title.toLowerCase().includes(needle));
  return <div className="bot-chats">
    <button type="button" className="bot-chats-who" title="Bot settings" onClick={() => manageBots(bot.id)}><BotAvatar bot={bot} size={36} state={botStatus(bot).state} /><span><strong>{bot.name}</strong><small>@{bot.handle}</small></span><Settings size={15} /></button>
    <button type="button" className="bot-chats-new" onClick={() => newBotChat(bot)}><Plus size={15} />New chat</button>
    <ChatListTools kind="Bot" query={query} archived={archived} onQuery={setQuery} onArchived={(next) => { if (next !== archived) show(next); }} />
    {error && <p role="alert" className="bot-error">{error}</p>}
    <nav aria-label={`${archived ? "Archived chats" : "Chats"} of ${bot.name}`}>
      {shown?.map((chat) => <ChatRow key={`${chat.engine}:${chat.id}`} chat={{ ...chat, cwd: workspace }} archived={archived} selected={chat.id === activeId} at={chat.updatedAt}
        status={chat.state === "waiting" ? "approval" : chat.state === "running" ? "running" : null} leading={<EngineIcon engine={chat.engine} size={14} />}
        keep={waits(chat) ? "Its work has not ended" : undefined} deleteNote="Work it handed out stays"
        revealKey={found?.id === chat.id ? found.key : undefined} onRevealed={() => setFound(null)} onOpen={() => openBotChat(bot, chat)}
        onChanged={(action, name) => { chatChanged(chat, action, name); setChats((current) => current?.flatMap((item) => item.id !== chat.id ? [item] : name ? [{ ...item, title: name }] : []) ?? null); void load(); }} />)}
      {chats && !shown?.length && <p className="bot-empty">{needle ? "No chat with this name." : archived ? "Nothing archived." : <><MessageSquare size={15} /> No chats yet. They share its memory, projects and work.</>}</p>}
      {!chats && !error && <p className="bot-empty">Loading…</p>}
    </nav>
  </div>;
}
