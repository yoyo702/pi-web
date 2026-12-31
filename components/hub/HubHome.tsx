"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Ellipsis, MessageSquare, Plus, Search, WifiOff, X } from "lucide-react";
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

const WAITING = 4, TASKS = 5, CHATS = 5;
/** Two taps within this are one double tap. */
const DOUBLE_MS = 350;
const DOTS = { approval: "approval", working: "running", failed: "failed", completed: "completed" } as const;
const WORDS = { approval: "Needs you", working: "Running", failed: "Failed", completed: "Done", idle: "" };

const STATES = { approval: "waiting", failed: "failed", working: "running" };

/** What the machines answered, kept by the shell so that the page is filled at once when it opens again. */
export type HomeCache = { current: HomeResults };

/** The latest chats of each machine once, and what goes on there while the page is open. */
function useHomeResults(machineIds: string, cache: HomeCache): [HomeResults, (machineId: string) => void] {
  const [results, setResults] = useState<HomeResults>(() => cache.current), again = useRef<(machineId: string) => void>(() => {});
  useEffect(() => {
    let gone = false;
    const receive = (id: string, part: HomeResults[string]) => {
      if (gone) return;
      cache.current = { ...cache.current, [id]: { ...cache.current[id], ...part } };
      setResults(cache.current);
    };
    const ids = JSON.parse(machineIds) as string[];
    // One that does not answer keeps what it said last.
    const readOf = (id: string) => { hubRequest<{ sessions: HomeRow[] }>("GET", `machines/${encodeURIComponent(id)}/recent`)
      .then(({ sessions }) => receive(id, { recent: sessions.filter(isHubRow) }), () => {}); };
    const read = () => { if (!document.hidden) ids.forEach(readOf); };
    again.current = readOf;
    const stops = ids.map((id) => watchTasks(id, (tasks) => { if (tasks) receive(id, { tasks: tasks.rows }); }));
    read();
    document.addEventListener("visibilitychange", read);
    return () => { gone = true; for (const stop of stops) stop(); document.removeEventListener("visibilitychange", read); };
  }, [cache, machineIds]);
  return [results, useCallback((machineId) => again.current(machineId), [])];
}

const OPEN_KEY = "pi-web-hub:home-open:v1";
/** What is unfolded. Little is by default, and this browser remembers what the user opened. */
function useOpen() {
  const [open, setOpen] = useState<Record<string, boolean>>(() => {
    try { return JSON.parse(localStorage.getItem(OPEN_KEY) ?? "{}") ?? {}; } catch { return {}; }
  });
  return {
    isOpen: (id: string, byDefault = false) => open[id] ?? byDefault,
    toggle: (id: string, value: boolean) => {
      const next = { ...open, [id]: value };
      setOpen(next);
      try { localStorage.setItem(OPEN_KEY, JSON.stringify(next)); } catch { /* for this visit only */ }
    },
  };
}

/** At the end of a row: what goes on, or when something did. */
function Mark({ state = "idle", time }: { state?: HomeProject["state"]; time: number }) {
  if (state !== "idle" && state !== "completed") return <small className="hub-home-mark" data-state={state}><ProductStatusDot status={DOTS[state]} size={7} />{WORDS[state]}</small>;
  return time ? <time className="hub-home-mark">{relativeTime(new Date(time).toISOString())}</time> : null;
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

/** The phone's home page in the Hub: what waits for the user, what the Bots do, the latest chats, and the projects. */
export function HubHome({ hub, live, activeKey, cache, menu, setMenu, onOpen, onChat, onSearch, onInbox, onTasks, onMore, onManage, onNewBot, onClose }: Props) {
  const { messages } = useUiLanguage(), press = useProjectPress();
  const [results, readAgain] = useHomeResults(JSON.stringify(hub.machines.filter(({ connection }) => live && connection === "online").map(({ id }) => id)), cache);
  const [now] = useState(() => Date.now()), { isOpen, toggle } = useOpen();
  const { waiting, botTasks, botChats, recent, sections, idle, unknown } = useMemo(() => hubHome(hub, live, results, now, activeKey), [hub, live, results, now, activeKey]);
  // Once for each: one that stays unknown is not asked for again and again.
  const asked = useRef(new Set<string>()), unknownKeys = JSON.stringify(unknown);
  useEffect(() => {
    const fresh = (JSON.parse(unknownKeys) as string[]).filter((key) => !asked.current.has(key));
    for (const key of fresh) asked.current.add(key);
    for (const id of new Set(fresh.map((key) => (JSON.parse(key) as string[])[0]))) readAgain(id);
  }, [readAgain, unknownKeys]);
  const [shown, setShown] = useState(CHATS), tapped = useRef({ key: "", at: 0, wasOpen: false });
  /** The first tap unfolds, a second one right after it leads to where the user was with the Bot. */
  const tapBot = (bot: HubBarEntry, id: string, now: number) => {
    const { key, at, wasOpen } = tapped.current, isDouble = key === bot.key && now - at < DOUBLE_MS;
    tapped.current = { key: isDouble ? "" : bot.key, at: now, wasOpen: isOpen(id) };
    toggle(id, isDouble ? wasOpen : !isOpen(id));
    if (isDouble) onOpen(bot);
  };
  const projects = [...sections.flatMap((section) => section.projects), ...idle];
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

  const projectRow = ({ key, entry, machine, online: isUp, state, updatedAt }: HomeProject) => <li key={key}>
    <button type="button" className="hub-home-project" data-offline={!isUp || undefined} aria-current={key === activeKey ? "page" : undefined} aria-label={`${several ? `${machine.name} · ` : ""}${entry.label}${isUp ? "" : ". Offline"}`}
      {...press(() => { touched.current = false; setMenu(key); })} onClick={() => onOpen(entry)}>
      <strong>{entry.label}</strong>
      {several && <small><MachineMark id={machine.id} name={machine.name} />{machine.name}</small>}
      {isUp ? <Mark state={state} time={updatedAt} /> : <WifiOff size={14} aria-hidden="true" />}
    </button>
  </li>;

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

      {(bots.length > 0 || onNewBot) && <section className="hub-home-card" aria-label="Bots">
        <header><h2>Bots</h2>{onNewBot && <button type="button" aria-label={messages.botSettings.newBot} onClick={onNewBot}><Plus size={17} aria-hidden="true" /></button>}</header>
        <ul>{bots.map((bot) => {
          const tasks = botTasks.get(bot.key) ?? [], chats = botChats.get(bot.key) ?? [], more = tasks.length - TASKS, id = `bot:${bot.key}`, open = isOpen(id);
          return <li key={bot.key}>
            <button type="button" className="hub-home-bot" aria-expanded={open} aria-current={bot.key === activeKey ? "page" : undefined} aria-label={`${several ? `${bot.machine} · ` : ""}${bot.label}. ${bot.text}`} onClick={(event) => tapBot(bot, id, event.timeStamp)}>
              <BotAvatar bot={{ ...bot, name: bot.label }} size={30} state={bot.state} />
              <span className="hub-home-title"><strong>{bot.label}</strong><small>{[several && bot.machine, bot.text].filter(Boolean).join(" · ")}</small></span>
              <ChevronDown size={15} aria-hidden="true" />
            </button>
            {open && <div className="hub-home-of-bot">
              {tasks.slice(0, TASKS).map((task) => <button key={`task:${chatKey(task)}`} type="button" data-state={task.state} onClick={() => onChat(task)}>
                <i><ProductStatusDot status={DOTS[task.state!]} size={7} /></i>
                <span className="hub-home-title">{task.title}</span>
                <small>{task.state === "completed" ? "To review" : WORDS[task.state!]}</small>
              </button>)}
              {more > 0 && <button type="button" onClick={() => onTasks(bot.key)}><i aria-hidden="true" /><span className="hub-home-title">{more} more tasks</span></button>}
              {chats.map((chat) => <button key={chatKey(chat)} type="button" data-state={chat.state} onClick={() => onChat(chat)}>
                <MessageSquare size={13} aria-hidden="true" />
                <span className="hub-home-title">{chat.title}</span>
                <Mark state={chat.state} time={chat.updatedAt} />
              </button>)}
              <button type="button" className="is-more" onClick={() => onOpen(bot)}><i aria-hidden="true" /><span className="hub-home-title">Open {bot.label}</span><ChevronRight size={14} aria-hidden="true" /></button>
            </div>}
          </li>;
        })}</ul>
      </section>}

      {recent.length > 0 && <section className="hub-home-card" aria-label="Recent chats">
        <header><h2>Recent chats</h2></header>
        <ul>{recent.slice(0, shown).map((chat) => <li key={chatKey(chat)}><button type="button" className="hub-home-chat" data-state={chat.state} disabled={!online.some(({ id }) => id === chat.machineId)} onClick={() => onChat(chat)}>
          {chat.kind !== "terminal" && <EngineIcon engine={chat.kind} size={14} />}
          <span className="hub-home-title"><span>{chat.title}</span><small>{placeOf(chat)}</small></span>
          <Mark state={chat.state} time={chat.updatedAt} />
        </button></li>)}</ul>
        <button type="button" className="hub-home-more" onClick={() => { if (recent.length > shown) setShown(shown + CHATS); else onSearch(); }}>{recent.length > shown ? "More" : "All sessions"}</button>
      </section>}

      {projects.length > 0 && <section className="hub-home-card" aria-label="Projects">
        <header><h2>Projects</h2></header>
        {[...sections, ...(idle.length ? [{ id: "idle", name: "Not used for a week", projects: idle }] : [])].map((section, _, all) => {
          // Favourites are there to be at hand, and a single list has nothing to be told apart from.
          const id = `group:${section.id}`, open = isOpen(id, section.id === "favorites" || all.length === 1), count = (state: HomeProject["state"]) => section.projects.filter((project) => project.state === state).length;
          return <div key={section.id} role="group" aria-label={section.name} className="hub-home-group">
            {all.length > 1 && <button type="button" className="hub-home-fold" aria-expanded={open} onClick={() => toggle(id, !open)}>
              <ChevronRight size={15} aria-hidden="true" /><strong>{section.name}</strong><small>{section.projects.length}</small>
              {!open && (["approval", "failed", "working"] as const).map((state) => count(state) > 0 && <small key={state} className="hub-home-mark" data-state={state}><ProductStatusDot status={DOTS[state]} size={7} />{count(state)} {STATES[state]}</small>)}
            </button>}
            {open && <ul>{section.projects.map(projectRow)}</ul>}
          </div>;
        })}
      </section>}
      {!projects.length && <p>No projects yet. Open one from “Machines and more”.</p>}
    </div>
    {chosen && <div className="hub-home-sheet" role="dialog" aria-modal="true" aria-label={`${chosen.entry.label} actions`} 
      // The finger that held the project is lifted over this, also over its buttons, which is not a press of them.
      onPointerDown={() => { touched.current = true; }} onClickCapture={(event) => { if (!touched.current && event.detail) event.stopPropagation(); }}
      onClick={(event) => { if (event.target === event.currentTarget) setMenu(null); }}>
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
