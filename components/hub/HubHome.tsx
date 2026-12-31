"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Ellipsis, Plus, Search, Star, WifiOff, X } from "lucide-react";
import { MachineMark } from "@/components/ChatSync";
import { EngineIcon } from "@/components/EngineIcon";
import { ProductStatusDot } from "@/components/ProductStatus";
import { BotAvatar } from "@/components/bots/BotAvatar";
import { useProjectPress } from "@/hooks/useProjectPress";
import { useUiLanguage } from "@/hooks/useUiLanguage";
import { hubRequest } from "@/lib/hub-client";
import { hubHome, waitingCount, type HomeChat, type HomeProject, type HomeResults, type HomeRow } from "@/lib/hub-home";
import { isHubRow } from "@/lib/hub-reader";
import { chatKey } from "@/lib/hub-saved";
import { hubBots, projectKey, type HubBarEntry, type HubRecent, type HubState } from "@/lib/hub-shell";
import { watchTasks } from "@/lib/hub-task-store";
import { relativeTime } from "@/lib/relative-time";
import "@/app/hub-home.css";

const WAITING = 4;
const DOTS = { approval: "approval", working: "running", failed: "failed", completed: "completed" } as const;
const WORDS = { approval: "Needs you", working: "Running", failed: "Failed", completed: "Done" };

/** What the machines answered, kept by the shell so that the page is filled at once when it opens again. */
export type HomeCache = { current: HomeResults };

/** The latest chats of each machine once, and what goes on there while the page is open. */
function useHomeResults(machineIds: string, cache: HomeCache): HomeResults {
  const [results, setResults] = useState<HomeResults>(() => cache.current);
  useEffect(() => {
    let gone = false;
    const receive = (id: string, part: HomeResults[string]) => {
      if (gone) return;
      cache.current = { ...cache.current, [id]: { ...cache.current[id], ...part } };
      setResults(cache.current);
    };
    const ids = JSON.parse(machineIds) as string[];
    // One that does not answer keeps what it said last.
    const read = () => { if (!document.hidden) for (const id of ids) hubRequest<{ sessions: HomeRow[] }>("GET", `machines/${encodeURIComponent(id)}/recent`)
      .then(({ sessions }) => receive(id, { recent: sessions.filter(isHubRow) }), () => {}); };
    const stops = ids.map((id) => watchTasks(id, (tasks) => { if (tasks) receive(id, { tasks: tasks.rows }); }));
    read();
    document.addEventListener("visibilitychange", read);
    return () => { gone = true; for (const stop of stops) stop(); document.removeEventListener("visibilitychange", read); };
  }, [cache, machineIds]);
  return results;
}

interface Props {
  hub: HubState;
  live: boolean;
  /** Of the project or Bot on screen. */
  activeKey: string | null;
  cache: HomeCache;
  /** The project whose actions are shown; kept by the shell, whose Back closes them first. */
  menu: string | null;
  setMenu(key: string | null): void;
  onOpen(entry: HubBarEntry): void;
  onChat(chat: HubRecent): void;
  onSearch(): void;
  onInbox(): void;
  onTasks(key: string): void;
  onMore(): void;
  onManage(): void;
  onNewBot?(): void;
  /** Without the navigation below, which would lead back. */
  onClose?(): void;
}

/** The phone's home page in the Hub: what waits for the user, the Bots, and every project with its latest chats. */
export function HubHome({ hub, live, activeKey, cache, menu, setMenu, onOpen, onChat, onSearch, onInbox, onTasks, onMore, onManage, onNewBot, onClose }: Props) {
  const { messages } = useUiLanguage(), press = useProjectPress();
  const results = useHomeResults(JSON.stringify(hub.machines.filter(({ connection }) => live && connection === "online").map(({ id }) => id)), cache);
  const { waiting, projects } = useMemo(() => hubHome(hub, live, results), [hub, live, results]);
  const bots = hubBots(hub, messages), several = hub.machines.length > 1;
  // One whose chat waits is there with that chat.
  const waitingBots = bots.filter((bot) => bot.state === "approval" && !waiting.some((chat) => projectKey(chat.machineId, chat.projectRoot) === bot.key));
  const shownChats = waiting.slice(0, Math.max(0, WAITING - waitingBots.length)), more = waiting.length - shownChats.length;
  const chosen = projects.find(({ key }) => key === menu), touched = useRef(false);
  useEffect(() => () => setMenu(null), [setMenu]);
  const [problem, setProblem] = useState<string | null>(null);
  const online = hub.machines.filter(({ connection }) => live && connection === "online");
  // The machines count at once; which chats it is comes a moment later.
  const needed = Math.max(waiting.length + waitingBots.length, waitingCount(hub, live)), running = online.reduce((sum, { working }) => sum + working, 0);
  const placeOf = (chat: HomeChat) => {
    const key = projectKey(chat.machineId, chat.projectRoot);
    return bots.find((bot) => bot.key === key)?.label ?? projects.find((project) => project.key === key)?.entry.label ?? chat.projectRoot.split(/[\\/]/).at(-1);
  };
  const favorite = async ({ key, favorite }: HomeProject) => {
    setMenu(null); setProblem(null);
    try { await hubRequest("POST", "catalog", { action: "favorite", projectRoot: key, value: !favorite, base: hub.catalog?.revision }); }
    catch (error) { setProblem((error as Error).message); }
  };

  return <section className="hub-home" aria-label="Home">
    <header>
      <h1>{needed || running ? [needed && `${needed} need${needed === 1 ? "s" : ""} you`, running && `${running} running`].filter(Boolean).join(" · ") : "Nothing running"}</h1>
      <button type="button" aria-label="Search sessions" onClick={onSearch}><Search size={19} aria-hidden="true" /></button>
      <button type="button" aria-label="Machines and more" onClick={onMore}><Ellipsis size={19} aria-hidden="true" /></button>
      {onClose && <button type="button" aria-label="Close home" onClick={onClose}><X size={19} aria-hidden="true" /></button>}
    </header>
    <div className="hub-home-body">
      {problem && <p role="alert">{problem}</p>}
      {waiting.length + waitingBots.length > 0 && <ul className="hub-home-waiting" aria-label="Waiting for you">
        {waitingBots.map((bot) => <li key={bot.key}><button type="button" onClick={() => onOpen(bot)}>
          <ProductStatusDot status="approval" size={8} />
          <span className="hub-home-title"><strong>{bot.label}</strong><small>{[several && bot.machine, bot.text].filter(Boolean).join(" · ")}</small></span>
          <ChevronRight size={16} aria-hidden="true" />
        </button></li>)}
        {shownChats.map((chat) => <li key={chatKey(chat)}><button type="button" onClick={() => onChat(chat)}>
          <ProductStatusDot status="approval" size={8} />
          <span className="hub-home-title"><strong>{chat.title}</strong><small>{[placeOf(chat), chat.snippet].filter(Boolean).join(" · ")}</small></span>
          <ChevronRight size={16} aria-hidden="true" />
        </button></li>)}
        {more > 0 && <li><button type="button" className="is-more" onClick={onInbox}>{more} more in the inbox</button></li>}
      </ul>}

      {(bots.length > 0 || onNewBot) && <ul className="hub-home-bots" aria-label="Bots">
        {bots.map((bot) => <li key={bot.key}><button type="button" aria-current={bot.key === activeKey ? "page" : undefined} aria-label={`${several ? `${bot.machine} · ` : ""}${bot.label}. ${bot.text}`} onClick={() => onOpen(bot)}>
          <BotAvatar bot={{ ...bot, name: bot.label }} size={44} state={bot.state} />
          <span>{bot.label}</span>{several && <small>{bot.machine}</small>}
        </button></li>)}
        {onNewBot && <li><button type="button" aria-label={messages.botSettings.newBot} onClick={onNewBot}><i><Plus size={18} aria-hidden="true" /></i><span>{messages.botSettings.newBot}</span></button></li>}
      </ul>}

      <ul className="hub-home-projects" aria-label="Projects">{projects.map((project) => {
        const { key, entry, machine, online, updatedAt, chats } = project;
        const age = updatedAt === Number.MAX_SAFE_INTEGER ? "now" : updatedAt ? relativeTime(new Date(updatedAt).toISOString()) : "";
        return <li key={key} data-offline={!online || undefined}>
          <button type="button" className="hub-home-project" aria-current={key === activeKey ? "page" : undefined} aria-label={`${several ? `${machine.name} · ` : ""}${entry.label}${online ? "" : ". Offline"}`}
            {...press(() => { touched.current = false; setMenu(key); })} onClick={() => onOpen(entry)}>
            <strong>{entry.label}</strong>
            {project.favorite && <Star size={12} fill="currentColor" aria-label="Favorite" />}
            {several && <small><MachineMark id={machine.id} name={machine.name} />{machine.name}</small>}
            {online ? <time>{age}</time> : <WifiOff size={14} aria-hidden="true" />}
          </button>
          {chats.map((chat) => <button key={chatKey(chat)} type="button" className="hub-home-chat" data-state={chat.state} disabled={!online} onClick={() => onChat(chat)}>
            {chat.state ? <ProductStatusDot status={DOTS[chat.state]} size={7} /> : <i aria-hidden="true" />}
            {chat.kind === "terminal" ? null : <EngineIcon engine={chat.kind} size={12} />}
            <span className="hub-home-title">{chat.title}</span>
            {chat.state && <small>{WORDS[chat.state]}</small>}
          </button>)}
        </li>;
      })}</ul>
      {!projects.length && <p>No projects yet. Open one from “Machines and more”.</p>}
    </div>
    {chosen && <div className="hub-home-sheet" role="dialog" aria-modal="true" aria-label={`${chosen.entry.label} actions`} 
      // The finger that held the project is lifted over this, which is not a press beside the sheet.
      onPointerDown={() => { touched.current = true; }} onClick={(event) => { if (touched.current && event.target === event.currentTarget) setMenu(null); }}>
      <div>
        <strong>{chosen.entry.label}</strong>
        {hub.catalog && <button type="button" onClick={() => void favorite(chosen)}>{chosen.favorite ? "Remove from favorites" : "Add to favorites"}</button>}
        <button type="button" onClick={() => { setMenu(null); onTasks(chosen.key); }}>View tasks</button>
        <button type="button" onClick={() => { setMenu(null); onManage(); }}>Manage projects…</button>
        <button type="button" onClick={() => setMenu(null)}>Cancel</button>
      </div>
    </div>}
  </section>;
}
