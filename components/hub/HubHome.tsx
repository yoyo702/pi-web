"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Archive, ChevronDown, ChevronRight, Ellipsis, House, LayoutGrid, MessageSquare, Play, Plus, Search, WifiOff, X } from "lucide-react";
import { EngineIcon } from "@/components/EngineIcon";
import { ProductStatusDot } from "@/components/ProductStatus";
import { BotAvatar } from "@/components/bots/BotAvatar";
import { useProjectPress } from "@/hooks/useProjectPress";
import { useUiLanguage } from "@/hooks/useUiLanguage";
import { hubRequest } from "@/lib/hub-client";
import { hubHome, projectChats, railCounts, waitingCount, type HomeChat, type HomeProject, type HomeResults, type HomeRow } from "@/lib/hub-home";
import { isHubRow } from "@/lib/hub-reader";
import { botIdOfWorkspace } from "@/lib/bot-types";
import { nodeApi } from "@/lib/workspace-scope";
import { chatKey } from "@/lib/hub-saved";
import { hubBots, projectKey, type HubBarEntry, type HubRecent, type HubState } from "@/lib/hub-shell";
import { watchTasks } from "@/lib/hub-task-store";
import { relativeTime } from "@/lib/relative-time";
import "@/app/hub-home.css";

const WAITING = 4, TASKS = 5, CHATS = 5, BOT_PAGE_TASKS = 10;
/** How long the user's own choice of where a Bot goes stands against what its machine reports. */
const PLACE_MS = 30_000;
/** Two taps within this are one double tap. */
const DOUBLE_MS = 350;
const DOTS = { approval: "approval", working: "running", failed: "failed", completed: "completed" } as const;
const WORDS = { approval: "Needs you", working: "Running", failed: "Failed", completed: "Done", idle: "" };

const STATES = { approval: "waiting", failed: "failed", working: "running" };

/** What the machines answered, kept by the shell so that the page is filled at once when it opens again. */
export type HomeCache = { current: HomeResults; projects?: Record<string, HomeRow[]> };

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

const OPEN_KEY = "pi-web-hub:home-open:v1", TAB_KEY = "pi-web-hub:home-tab:v1";
/** A Bot outside is chosen by its key, after `bot:`. */
type Tab = "home" | "projects" | "archive" | `bot:${string}`;
/** The icon chosen last, in this browser. */
function useTab(): [Tab, (tab: Tab) => void] {
  const [tab, setTab] = useState<Tab>(() => {
    try { const saved = localStorage.getItem(TAB_KEY) ?? ""; return saved === "projects" || saved === "archive" || saved.startsWith("bot:") ? saved as Tab : "home"; } catch { return "home"; }
  });
  return [tab, (next) => { setTab(next); try { localStorage.setItem(TAB_KEY, next); } catch { /* for this visit only */ } }];
}

/** A project's own chats, read when it is unfolded. */
function useProjectChats(cache: HomeCache) {
  const [rows, setRows] = useState(() => cache.projects ?? {}), asked = useRef(new Set<string>());
  const read = useCallback((project: HomeProject) => {
    if (asked.current.has(project.key)) return;
    asked.current.add(project.key);
    hubRequest<{ sessions: HomeRow[] }>("GET", `machines/${encodeURIComponent(project.machine.id)}/recent?project=${encodeURIComponent(project.entry.projectRoot)}`)
      .then(({ sessions }) => { cache.projects = { ...cache.projects, [project.key]: sessions.filter(isHubRow) }; setRows(cache.projects); },
        () => { asked.current.delete(project.key); });
  }, [cache]);
  return [rows, read] as const;
}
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
function Mark({ state = "idle", time, note }: { state?: HomeProject["state"]; time: number; note?: string }) {
  if (state !== "idle" && state !== "completed") return <small className="hub-home-mark" data-state={state}>{note ?? WORDS[state]}</small>;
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
  onNewChat(entry: HubBarEntry): void;
  onSearch(): void;
  onInbox(): void;
  onTasks(key: string): void;
  onMore(): void;
  onManage(): void;
  onAddProject?(): void;
  onNewBot?(): void;
  /** Without the navigation below, which would lead back. */
  onClose?(): void;
}

/**
 * The phone's home page in the Hub, laid out like Discord: three icons on the left (home, Bots, projects), and
 * on the right what belongs to the one chosen. A row unfolds on a tap and opens on two.
 */
export function HubHome({ hub, live, activeKey, cache, menu, setMenu, onOpen, onChat, onNewChat, onSearch, onInbox, onTasks, onMore, onManage, onAddProject, onNewBot, onClose }: Props) {
  const { messages } = useUiLanguage(), press = useProjectPress();
  const [results, readAgain] = useHomeResults(JSON.stringify(hub.machines.filter(({ connection }) => live && connection === "online").map(({ id }) => id)), cache);
  const [now] = useState(() => Date.now()), { isOpen, toggle } = useOpen(), [tab, setTab] = useTab(), [ofProject, readProject] = useProjectChats(cache);
  const { waiting, botTasks, botChats, recent, sections, idle, unknown } = useMemo(() => hubHome(hub, live, results, now, activeKey), [hub, live, results, now, activeKey]);
  const counts = railCounts(hub, live);
  // Once for each: one that stays unknown is not asked for again and again.
  const asked = useRef(new Set<string>()), unknownKeys = JSON.stringify(unknown);
  useEffect(() => {
    const fresh = (JSON.parse(unknownKeys) as string[]).filter((key) => !asked.current.has(key));
    for (const key of fresh) asked.current.add(key);
    for (const id of new Set(fresh.map((key) => (JSON.parse(key) as string[])[0]))) readAgain(id);
  }, [readAgain, unknownKeys]);
  const [shown, setShown] = useState(CHATS), [query, setQuery] = useState(""), tapped = useRef({ key: "", at: 0, wasOpen: false });
  /** The first tap unfolds, a second one right after it leads to where the user was there. */
  const tap = (entry: HubBarEntry, id: string, time: number) => {
    const { key, at, wasOpen } = tapped.current, isDouble = key === entry.key && time - at < DOUBLE_MS;
    tapped.current = { key: isDouble ? "" : entry.key, at: time, wasOpen: isOpen(id) };
    toggle(id, isDouble ? wasOpen : !isOpen(id));
    if (isDouble) onOpen(entry);
  };
  const projects = [...sections.flatMap((section) => section.projects), ...idle];
  // A project that is unfolded reads its own chats once.
  const unfolded = projects.filter((project) => project.online && isOpen(`project:${project.key}`)), unfoldedKey = unfolded.map(({ key }) => key).join("\n");
  const unfoldedRef = useRef(unfolded);
  unfoldedRef.current = unfolded;
  useEffect(() => { for (const project of unfoldedRef.current) readProject(project); }, [readProject, unfoldedKey]);
  // What the user just chose shows at once; the machine says so a moment later.
  const [chosenPlace, setChosenPlace] = useState<Record<string, { pinned: boolean; archived: boolean; at: number }>>({});
  const reported = hubBots(hub, messages), reportedKey = JSON.stringify(reported.map(({ key, pinned, archived }) => [key, !!pinned, !!archived]));
  // Until the machine says so itself, and never longer: it may change again elsewhere, or by a message to the Bot.
  useEffect(() => setChosenPlace((current) => {
    const places = new Map((JSON.parse(reportedKey) as [string, boolean, boolean][]).map(([key, pinned, archived]) => [key, { pinned, archived }]));
    const kept = Object.entries(current).filter(([key, place]) => {
      const now = places.get(key);
      return now && (now.pinned !== place.pinned || now.archived !== place.archived) && Date.now() - place.at < PLACE_MS;
    });
    return kept.length === Object.keys(current).length ? current : Object.fromEntries(kept);
  }), [reportedKey]);
  const bots = reported.map((bot) => ({ ...bot, ...chosenPlace[bot.key] })), several = hub.machines.length > 1;
  const outside = [...bots.filter((bot) => bot.pinned && !bot.archived), ...bots.filter((bot) => !bot.pinned && !bot.archived)], archived = bots.filter((bot) => bot.archived);
  const botOfTab = tab.startsWith("bot:") ? bots.find((bot) => `bot:${bot.key}` === tab) : undefined;
  const shownTab: Tab = tab.startsWith("bot:") && !botOfTab ? "home" : tab;
  const waitsOf = (bot: (typeof bots)[number]) => bot.parts?.find(([part]) => part === "needsYou" || part === "needYou")?.[1] ?? (bot.state === "approval" ? 1 : 0);
  /** Pinned on top, or archived away like a chat: the same switch as in the Bot's settings. */
  const placeBot = async (bot: (typeof bots)[number], change: { pinned: boolean } | { archived: boolean }) => {
    setMenu(null); setProblem(null);
    const next = "pinned" in change ? { pinned: change.pinned, archived: change.pinned ? false : !!bot.archived } : { archived: change.archived, pinned: change.archived ? false : !!bot.pinned };
    const at = Date.now();
    setChosenPlace((current) => ({ ...current, [bot.key]: { ...next, at } }));
    // Also when the machine never says anything new.
    setTimeout(() => setChosenPlace((current) => {
      if (current[bot.key]?.at !== at) return current;
      const rest = { ...current };
      delete rest[bot.key];
      return rest;
    }), PLACE_MS);
    if (next.archived && tab === `bot:${bot.key}`) choose("home");
    try {
      const response = await fetch(nodeApi(bot.machineId, "/api/bots"), { method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "update", id: botIdOfWorkspace(bot.projectRoot), bot: change }) });
      if (!response.ok) throw new Error(((await response.json().catch(() => ({}))) as { error?: string }).error ?? "The Bot could not be moved");
    } catch (error) {
      setChosenPlace((current) => { const rest = { ...current }; delete rest[bot.key]; return rest; });
      setProblem((error as Error).message);
    }
  };
  // One whose chat waits is there with that chat.
  const waitingBots = bots.filter((bot) => bot.state === "approval" && !waiting.some((chat) => projectKey(chat.machineId, chat.projectRoot) === bot.key));
  const shownWaiting = waiting.slice(0, Math.max(0, WAITING - waitingBots.length)), moreWaiting = waiting.length - shownWaiting.length;
  const chosen = projects.find(({ key }) => key === menu), chosenBot = bots.find(({ key }) => `bot:${key}` === menu), touched = useRef(false);
  useEffect(() => () => setMenu(null), [setMenu]);
  const [problem, setProblem] = useState<string | null>(null);
  const online = hub.machines.filter(({ connection }) => live && connection === "online");
  // The machines count at once; which chats it is comes a moment later.
  const needed = Math.max(waiting.length + waitingBots.length, waitingCount(hub, live)), running = online.reduce((sum, { working }) => sum + working, 0);
  const placeOf = (chat: HomeChat) => {
    const key = projectKey(chat.machineId, chat.projectRoot);
    return bots.find((bot) => bot.key === key)?.label ?? projects.find((project) => project.key === key)?.entry.label ?? chat.projectRoot.split(/[\\/]/).at(-1);
  };
  const isUp = (chat: HomeChat) => online.some(({ id }) => id === chat.machineId);
  const favorite = async ({ key, favorite }: HomeProject) => {
    setMenu(null); setProblem(null);
    try { await hubRequest("POST", "catalog", { action: "favorite", projectRoot: key, value: !favorite, base: hub.catalog?.revision }); }
    catch (error) { setProblem((error as Error).message); }
  };
  const choose = (next: Tab) => { setTab(next); setQuery(""); };

  const chatRow = (chat: HomeChat, place = false) => <button key={chatKey(chat)} type="button" className="hub-home-chat" data-state={chat.state} disabled={!isUp(chat)} onClick={() => onChat(chat)}>
    {chat.kind === "terminal" ? <MessageSquare size={14} aria-hidden="true" /> : <EngineIcon engine={chat.kind} size={14} />}
    <span className="hub-home-title"><span>{chat.title}</span>{place && <small>{[placeOf(chat), chat.state === "approval" && chat.snippet].filter(Boolean).join(" · ")}</small>}</span>
    <Mark state={chat.state} time={chat.updatedAt} />
  </button>;

  const projectRow = (project: HomeProject) => {
    const { key, entry, machine, online: up, state, updatedAt, chat } = project, id = `project:${key}`, open = up && isOpen(id);
    const chats = projectChats(ofProject[key] ?? (chat ? [chat] : []), results[machine.id]?.tasks ?? [], machine.id);
    return <li key={key} className="hub-home-item" data-open={open || undefined}>
      <button type="button" className="hub-home-row" data-offline={!up || undefined} aria-expanded={up ? open : undefined} aria-current={key === activeKey ? "page" : undefined}
        aria-label={`${several ? `${machine.name} · ` : ""}${entry.label}${up ? "" : ". Offline"}`}
        {...press(() => { touched.current = false; setMenu(key); })} onClick={(event) => { if (up) tap(entry, id, event.timeStamp); else onOpen(entry); }}>
        <i className="hub-home-state">{state !== "idle" && state !== "completed" && <ProductStatusDot status={DOTS[state]} size={8} />}</i>
        <span className="hub-home-title"><strong>{entry.label}</strong>{chat && <small>{chat.title}</small>}</span>
        {up ? <Mark state={state} time={updatedAt} note={chat?.state === "approval" ? chat.snippet : undefined} /> : <WifiOff size={14} aria-hidden="true" />}
        {up && <ChevronRight className="hub-home-chevron" size={15} aria-hidden="true" />}
      </button>
      {open && <div className="hub-home-inside">
        <button type="button" className="hub-home-chat" onClick={() => onOpen(entry)}><Play size={13} aria-hidden="true" /><span className="hub-home-title"><span>Back to where you were</span></span>{several && <small>{machine.name}</small>}</button>
        {chats.map((item) => chatRow(item))}
        <button type="button" className="hub-home-chat" onClick={() => onNewChat(entry)}><Plus size={14} aria-hidden="true" /><span className="hub-home-title"><span>New chat</span></span></button>
      </div>}
    </li>;
  };

  const botRow = (bot: (typeof bots)[number]) => {
    const tasks = botTasks.get(bot.key) ?? [], chats = botChats.get(bot.key) ?? [], more = tasks.length - TASKS, id = `bot:${bot.key}`, open = isOpen(id);
    return <li key={bot.key} className="hub-home-item" data-open={open || undefined}>
      <button type="button" className="hub-home-row" aria-expanded={open} aria-current={bot.key === activeKey ? "page" : undefined} aria-label={`${several ? `${bot.machine} · ` : ""}${bot.label}. ${bot.text}`}
        {...press(() => { touched.current = false; setMenu(`bot:${bot.key}`); })} onClick={(event) => tap(bot, id, event.timeStamp)}>
        <BotAvatar bot={{ ...bot, name: bot.label }} size={30} state={bot.state} />
        <span className="hub-home-title"><strong>{bot.label}</strong><small>{[several && bot.machine, bot.text].filter(Boolean).join(" · ")}</small></span>
        <ChevronRight className="hub-home-chevron" size={15} aria-hidden="true" />
      </button>
      {open && <div className="hub-home-inside">
        <button type="button" className="hub-home-chat" onClick={() => onOpen(bot)}><Play size={13} aria-hidden="true" /><span className="hub-home-title"><span>Back to the last chat with {bot.label}</span></span></button>
        {tasks.slice(0, TASKS).map((task) => <button key={`task:${chatKey(task)}`} type="button" className="hub-home-chat" data-state={task.state} onClick={() => onChat(task)}>
          <i className="hub-home-state"><ProductStatusDot status={DOTS[task.state!]} size={7} /></i>
          <span className="hub-home-title"><span>{task.title}</span></span>
          <small className="hub-home-mark" data-state={task.state}>{task.state === "completed" ? "To review" : WORDS[task.state!]}</small>
        </button>)}
        {more > 0 && <button type="button" className="hub-home-chat is-more" onClick={() => onTasks(bot.key)}><i className="hub-home-state" /><span className="hub-home-title"><span>{more} more tasks</span></span></button>}
        {chats.map((item) => chatRow(item))}
      </div>}
    </li>;
  };

  /** A Bot outside: what it does and the chats with it, on a page of its own. */
  const botPage = (bot: (typeof bots)[number]) => {
    const tasks = botTasks.get(bot.key) ?? [], chats = botChats.get(bot.key) ?? [];
    return <>
      <button type="button" className="hub-home-chat" onClick={() => onOpen(bot)}><Play size={13} aria-hidden="true" /><span className="hub-home-title"><span>Back to the last chat with {bot.label}</span></span></button>
      {tasks.length > 0 && <section aria-label="Tasks"><h2>Tasks · {tasks.length}</h2>
        {tasks.slice(0, BOT_PAGE_TASKS).map((task) => <button key={`task:${chatKey(task)}`} type="button" className="hub-home-chat" data-state={task.state} onClick={() => onChat(task)}>
          <i className="hub-home-state"><ProductStatusDot status={DOTS[task.state!]} size={7} /></i>
          <span className="hub-home-title"><span>{task.title}</span></span>
          <small className="hub-home-mark" data-state={task.state}>{task.state === "completed" ? "To review" : WORDS[task.state!]}</small>
        </button>)}
        {tasks.length > BOT_PAGE_TASKS && <button type="button" className="hub-home-more" onClick={() => onTasks(bot.key)}>{tasks.length - BOT_PAGE_TASKS} more tasks</button>}
      </section>}
      {chats.length > 0 && <section aria-label="Chats"><h2>Chats</h2>{chats.map((chat) => chatRow(chat))}</section>}
    </>;
  };
  const groups = [...sections, ...(idle.length ? [{ id: "idle", name: "Not used for a week", projects: idle }] : [])];
  const found = query.trim().toLowerCase(), matches = (text: string) => text.toLowerCase().includes(found);
  const panel = found ? <>
    {[...bots].filter((bot) => matches(bot.label)).length > 0 && <section aria-label="Bots"><h2>Bots</h2><ul>{bots.filter((bot) => matches(bot.label)).map(botRow)}</ul></section>}
    {projects.some((project) => matches(project.entry.label)) && <section aria-label="Projects"><h2>Projects</h2><ul>{projects.filter((project) => matches(project.entry.label)).map(projectRow)}</ul></section>}
    {[...waiting, ...recent].some((chat) => matches(chat.title)) && <section aria-label="Chats"><h2>Chats</h2>{[...waiting, ...recent].filter((chat) => matches(chat.title)).map((chat) => chatRow(chat, true))}</section>}
    <button type="button" className="hub-home-more" onClick={onSearch}>Search message text…</button>
  </> : shownTab === "home" ? <>
    {waiting.length + waitingBots.length > 0 && <section className="hub-home-waiting" aria-label="Waiting for you">
      <h2>Needs you · {waiting.length + waitingBots.length}</h2>
      {waitingBots.map((bot) => <button key={bot.key} type="button" className="hub-home-chat" data-state="approval" onClick={() => onOpen(bot)}>
        <BotAvatar bot={{ ...bot, name: bot.label }} size={18} />
        <span className="hub-home-title"><span>{bot.label}</span><small>{[several && bot.machine, bot.text].filter(Boolean).join(" · ")}</small></span>
        <Mark state="approval" time={0} />
      </button>)}
      {shownWaiting.map((chat) => chatRow(chat, true))}
      {moreWaiting > 0 && <button type="button" className="hub-home-more" onClick={onInbox}>{moreWaiting} more in the inbox</button>}
    </section>}
    {recent.length > 0 && <section aria-label="Recent chats">
      <h2>Recent chats</h2>
      {recent.slice(0, shown).map((chat) => chatRow(chat, true))}
      <button type="button" className="hub-home-more" onClick={() => { if (recent.length > shown) setShown(shown + CHATS); else onSearch(); }}>{recent.length > shown ? "More" : "All sessions"}</button>
    </section>}
    {!recent.length && !waiting.length && !waitingBots.length && <p>Nothing yet. Your chats show up here.</p>}
  </> : botOfTab ? <>
    {botPage(botOfTab)}
  </> : shownTab === "archive" ? <>
    <ul aria-label="Archived Bots">{archived.map(botRow)}</ul>
    {!archived.length && <p>No archived Bots. Hold a Bot to archive it; talking to it again brings it back out.</p>}
  </> : <>
    {groups.map((section) => {
      // Favourites are there to be at hand, and a single list has nothing to be told apart from.
      const id = `group:${section.id}`, open = isOpen(id, section.id !== "idle"), count = (state: HomeProject["state"]) => section.projects.filter((project) => project.state === state).length;
      return <div key={section.id} role="group" aria-label={section.name} className="hub-home-group">
        {groups.length > 1 && <button type="button" className="hub-home-fold" aria-expanded={open} onClick={() => toggle(id, !open)}>
          <ChevronDown size={14} aria-hidden="true" /><strong>{section.name}</strong><small>{section.projects.length}</small>
          {!open && (["approval", "failed", "working"] as const).map((state) => count(state) > 0 && <small key={state} className="hub-home-mark" data-state={state}><ProductStatusDot status={DOTS[state]} size={7} />{count(state)} {STATES[state]}</small>)}
        </button>}
        {open && <ul>{section.projects.map(projectRow)}</ul>}
      </div>;
    })}
    {!projects.length && <p>No projects yet. Open one with +.</p>}
  </>;

  const title = botOfTab ? botOfTab.label : shownTab === "home" ? "Home" : shownTab === "archive" ? "Archived Bots" : "Projects";
  const icon = (id: Tab, label: string, Icon: typeof House, waits: number, works: boolean) => <li key={id}>
    <button type="button" className="hub-home-icon" aria-pressed={shownTab === id} aria-label={`${label}${waits ? `. ${waits} waiting` : ""}`} onClick={() => choose(id)}>
      <span><Icon size={20} aria-hidden="true" />{waits > 0 ? <b>{waits}</b> : works && <i />}</span>{label}
    </button>
  </li>;
  const archivedWaits = archived.reduce((sum, bot) => sum + waitsOf(bot), 0);

  return <section className="hub-home" aria-label="Home">
    <nav className="hub-home-rail" aria-label="Home sections">
      <ul>
        {icon("home", "Home", House, needed, false)}
        {icon("projects", "Projects", LayoutGrid, counts.projects.waiting, counts.projects.working)}
      </ul>
      <hr />
      <ul className="hub-home-bots" aria-label="Bots">
        {outside.map((bot) => <li key={bot.key}>
          <button type="button" className="hub-home-icon is-bot" aria-pressed={shownTab === `bot:${bot.key}`} aria-current={bot.key === activeKey ? "page" : undefined} aria-label={`${several ? `${bot.machine} · ` : ""}${bot.label}. ${bot.text}`}
            {...press(() => { touched.current = false; setMenu(`bot:${bot.key}`); })} onClick={() => choose(`bot:${bot.key}`)}>
            <span><BotAvatar bot={{ ...bot, name: bot.label }} size={44} state={bot.state === "approval" ? undefined : bot.state} />{waitsOf(bot) > 0 && <b>{waitsOf(bot)}</b>}</span>{bot.label}
          </button>
        </li>)}
        {archived.length > 0 && icon("archive", "Archived", Archive, archivedWaits, archived.some((bot) => bot.state === "working"))}
        {onNewBot && <li><button type="button" className="hub-home-icon is-add" aria-label={messages.botSettings.newBot} onClick={onNewBot}><span><Plus size={20} aria-hidden="true" /></span></button></li>}
      </ul>
      <button type="button" className="hub-home-icon" aria-label="Machines and more" onClick={onMore}><span><Ellipsis size={20} aria-hidden="true" /></span></button>
    </nav>
    <div className="hub-home-panel">
      <header>
        <h1>{botOfTab && <BotAvatar bot={{ ...botOfTab, name: botOfTab.label }} size={24} />}{title}{shownTab === "home" && (needed || running) ? <small>{[needed && `${needed} need${needed === 1 ? "s" : ""} you`, running && `${running} running`].filter(Boolean).join(" · ")}</small>
          : botOfTab ? <small>{[several && botOfTab.machine, botOfTab.text].filter(Boolean).join(" · ")}</small> : shownTab === "archive" ? <small>{archived.length}</small> : shownTab === "projects" ? <small>{projects.length}</small> : null}</h1>
        {botOfTab && <button type="button" aria-label={`${botOfTab.label} actions`} onClick={() => setMenu(`bot:${botOfTab.key}`)}><Ellipsis size={19} aria-hidden="true" /></button>}
        {shownTab === "projects" && onAddProject && <button type="button" aria-label="Open a project" onClick={onAddProject}><Plus size={19} aria-hidden="true" /></button>}
        {onClose && <button type="button" aria-label="Close home" onClick={onClose}><X size={19} aria-hidden="true" /></button>}
      </header>
      <label className="hub-home-search"><Search size={15} aria-hidden="true" /><input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search projects, Bots and chats" aria-label="Search projects, Bots and chats" /></label>
      <div className="hub-home-body">
        {problem && <p role="alert">{problem}</p>}
        {panel}
      </div>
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
    {chosenBot && <div className="hub-home-sheet" role="dialog" aria-modal="true" aria-label={`${chosenBot.label} actions`}
      onPointerDown={() => { touched.current = true; }} onClickCapture={(event) => { if (!touched.current && event.detail) event.stopPropagation(); }}
      onClick={(event) => { if (event.target === event.currentTarget) setMenu(null); }}>
      <div>
        <strong>{chosenBot.label}</strong>
        {!chosenBot.archived && <button type="button" onClick={() => void placeBot(chosenBot, { pinned: !chosenBot.pinned })}>{chosenBot.pinned ? "Unpin" : "Pin to the top"}</button>}
        <button type="button" onClick={() => void placeBot(chosenBot, { archived: !chosenBot.archived })}>{chosenBot.archived ? "Move out of the archive" : "Archive"}</button>
        <button type="button" onClick={() => { setMenu(null); onTasks(chosenBot.key); }}>View tasks</button>
        <button type="button" onClick={() => setMenu(null)}>Cancel</button>
      </div>
    </div>}
  </section>;
}
