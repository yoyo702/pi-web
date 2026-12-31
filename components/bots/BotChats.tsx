"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy, FilePenLine, GitBranchPlus, MessageSquare, Settings } from "lucide-react";
import { formatMessage } from "@/lib/ui-messages";
import { useUiLanguage } from "@/hooks/useUiLanguage";
import { botChatLabels } from "@/lib/bot-chat-labels";
import { useBotChats } from "@/hooks/useBots";
import { BOT_WORK_ENDED, botStatus, type BotChat, type BotView } from "@/lib/bot-types";
import { useWorkspaceActions } from "../workspace/WorkspaceActions";
import { ChatListTools, useChatListFilter } from "../chat-list/ChatListTools";
import { MenuButton } from "../ActionMenu";
import { ChatRow } from "../chat-list/ChatRow";
import { EngineIcon } from "../EngineIcon";
import { BotAvatar } from "./BotAvatar";
import { BotTopics, type TopicAction } from "./BotTopics";

/** The second column in a Bot: who it is and its chats, whichever agent they run on. */
export function BotChats({ bot, filesOnly, copied, copyFolder, initializeGit, refreshKey, activeId, reveal, onRevealed }: {
  bot: BotView;
  filesOnly: boolean;
  copied: boolean;
  copyFolder(): void;
  initializeGit?: () => void;
  refreshKey: number;
  activeId: string | null;
  reveal?: { id: string; key: number } | null;
  onRevealed?(): void;
}) {
  const { language, messages } = useUiLanguage(), labels = botChatLabels(messages.chat);
  const { workspace } = bot;
  const { openSession, manageBots, chatChanged } = useWorkspaceActions();
  const [action, setAction] = useState<TopicAction>();
  const drafts = bot.topics?.filter(t => !t.chat) ?? [];
  const filter = useChatListFilter();
  const { query, archived, reset } = filter;
  const [search, setSearch] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 220);
    return () => clearTimeout(timer);
  }, [query]);
  const { sessions: chats, error, loaded, reload, nextCursor, loadMore, loadingMore, loadMoreError } =
    useBotChats(bot, archived, activeId, refreshKey, search, reveal?.id);

  const [found, setFound] = useState<{ id: string; key: number } | null>(null);
  const triedOther = useRef<number | null>(null);
  useEffect(() => {
    if (!reveal || !loaded) return;
    if (chats.some((chat) => chat.id === reveal.id)) {
      reset(archived);
      setFound(reveal);
    } else if (triedOther.current !== reveal.key) {
      // The two catalogs are fetched separately, so try the other one once.
      triedOther.current = reveal.key;
      reset(!archived);
      return;
    }
    onRevealed?.();
  }, [archived, chats, loaded, onRevealed, reset, reveal]);

  // Its results are still to come back into the chat.
  const waits = (chat: BotChat) => chat.state !== "idle" || bot.works.some((work) => work.chatId === chat.id && !BOT_WORK_ENDED.has(work.status));
  const needle = query.trim().toLowerCase(), shown = chats.filter((chat) => !needle || chat.title.toLowerCase().includes(needle) || chat.id.toLowerCase().includes(needle));
  return <div className="bot-chats" lang={language}>
    <div className="bot-chats-header">
      <button type="button" className="bot-chats-who" title={bot.name + " · @" + bot.handle} onClick={() => manageBots(bot.id)}>
        <BotAvatar bot={bot} size={34} state={botStatus(bot).state} />
        <span><strong>{bot.name}</strong><small>@{bot.handle}</small></span>
      </button>
      <button type="button" className="bot-icon-button" onClick={copyFolder} aria-label={copied ? labels.copied : labels.folder + ": " + workspace} title={copied ? labels.copied : labels.copy + ": " + workspace}>
        {copied ? <Check size={16} color="var(--status-completed)" /> : <Copy size={16} />}
      </button>
      {initializeGit && <button type="button" className="bot-icon-button" onClick={initializeGit} title={labels.git} aria-label={labels.git}><GitBranchPlus size={16} /></button>}
      <button type="button" className="bot-icon-button" title={labels.settings} aria-label={labels.settings} onClick={() => manageBots(bot.id)}><Settings size={16} /></button>
    </div>
    {!filesOnly && <>
    <ChatListTools kind="Bot" labels={labels} {...filter} onArchived={(next) => { if (next !== archived) reset(next); }} />
    {!archived && drafts.length > 0 && <button className="bot-topic-drafts" type="button" onClick={() => setAction({ kind: "drafts" })}><FilePenLine size={14} /> {labels.drafts} · {drafts.length}</button>}
    {action && <BotTopics bot={bot} action={action} onClose={() => setAction(undefined)} />}
    {error && <p role="alert" className="bot-error">{error}</p>}
    <nav aria-label={formatMessage(archived ? messages.botDesk.archived : messages.botDesk.chats, {name:bot.name})}>
      {shown.map((chat) => <ChatRow labels={labels} key={`${chat.engine}:${chat.id}`} chat={{ ...chat, cwd: workspace }} archived={archived} selected={chat.id === activeId} at={chat.updatedAt}
        status={chat.state === "waiting" ? "approval" : chat.state === "running" ? "running" : null} leading={<EngineIcon engine={chat.engine} size={14} />}
        menu={!archived && <>
          <MenuButton hint={labels.splitHint} onClick={() => setAction({ kind: "split", source: chat })}>{labels.split}</MenuButton>
          {!bot.paused && !bot.disabledTools?.includes("bot_delegate") && <MenuButton hint={labels.delegateHint} onClick={() => setAction({ kind: "delegate", source: chat })}>{labels.delegate}</MenuButton>}
          {bot.topics?.filter(t => t.chat?.id === chat.id).map(({ id, from }) => <MenuButton key={id} title={from.title} onClick={() => openSession({ ...from, kind: from.engine, projectRoot: workspace })}>{labels.source}</MenuButton>)}
        </>}
        keep={waits(chat) ? labels.keep : undefined} deleteNote={labels.deleteNote}
        revealKey={found?.id === chat.id ? found.key : undefined} onRevealed={() => setFound(null)} onOpen={() => openSession({ kind: chat.engine, sessionId: chat.id, title: chat.title, cwd: workspace, projectRoot: workspace })}
        onChanged={(action, name) => { chatChanged(chat, action, name); void reload(true); }} />)}
      {loaded && !shown.length && <p className="bot-empty">{needle ? labels.noMatch : archived ? labels.noArchive : <><MessageSquare size={15} /> {labels.empty}</>}</p>}
      {nextCursor && <button className="bot-button" disabled={loadingMore} onClick={() => void loadMore()}>
        {loadingMore ? labels.loading : loadMoreError ? labels.retry : labels.more}
      </button>}
      {!loaded && !error && <p className="bot-empty">{labels.loading}</p>}
    </nav>
    </>}
  </div>;
}
