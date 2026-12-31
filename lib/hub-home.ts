// What the phone's home page of the Hub shows, from the Hub's state and what each machine answered: what waits
// for the user, what the Bots do, the chats the user had last, and the projects. Pure; components/hub/HubHome.tsx
// reads and shows it. Only the chats are sorted by time: Bots and projects keep their places, to be found again.
import { isBotWorkspace } from "@/lib/bot-types";
import type { HubRow } from "@/lib/hub-reader";
import { chatKey } from "@/lib/hub-saved";
import { catalogSections, hubBots, hubProjectEntries, projectKey, type HubBarEntry, type HubMachine, type HubRecent, type HubState } from "@/lib/hub-shell";
import { UNGROUPED_PROJECTS } from "@/lib/project-groups";
import type { WorkspaceActivityState } from "@/lib/rail-activity";

export type HomeRow = HubRow & {
  /** Started by a Bot for its work. */
  bot?: true;
  /** Neither started nor gone on with in TianForge. */
  outside?: true;
};
/** By machine; a part is missing until it was read once. */
export type HomeResults = Record<string, { tasks?: HomeRow[]; recent?: HomeRow[] }>;
export type HomeChat = HubRecent & HomeRow;
export interface HomeProject {
  key: string;
  entry: HubBarEntry;
  machine: HubMachine;
  online: boolean;
  favorite: boolean;
  state: WorkspaceActivityState;
  /** Of its latest chat, wherever that was; 0 when none is known. */
  updatedAt: number;
  /** The user's chat there that something goes on in, or else the latest one. */
  chat?: HomeChat;
}
export interface HomeSection { id: string; name: string; projects: HomeProject[] }
export interface HomeView {
  waiting: HomeChat[];
  /** What each Bot does, without what waits, and the latest chats with it; by the Bot's key. */
  botTasks: Map<string, HomeChat[]>;
  botChats: Map<string, HomeChat[]>;
  recent: HomeChat[];
  sections: HomeSection[];
  /** Not used for a while. */
  idle: HomeProject[];
  /** Chats that something goes on in and whose origin is not known yet: a machine's latest chats have to be read again. */
  unknown: string[];
}

const RECENT = 20, BOT_CHATS = 5, FAILED_MS = 24 * 60 * 60_000;
const IDLE_MS = 7 * 24 * 60 * 60_000;
const TASK_RANK = { approval: 0, failed: 1, working: 2, completed: 3 } as const;

/** How much waits for the user on all machines. A machine counts chats, also those of Bots, but not what Bots ask about their work. */
export function waitingCount(hub: HubState, live: boolean): number {
  return hub.machines.filter(({ connection }) => live && connection === "online").reduce((sum, { approval, projects, bots = [] }) => {
    // Older machines say that one waits, not for how much.
    const ofBots = bots.reduce((count, { state, parts = [] }) => count + (parts.find(([part]) => part === "needsYou" || part === "needYou")?.[1] ?? (state === "approval" ? 1 : 0)), 0);
    // A Bot's chats are in both, so the larger one, never the sum.
    return sum + Math.max(approval, ofBots + projects.reduce((count, project) => count + project.approval, 0));
  }, 0);
}

/** What the icons on the left show: how much waits, and whether something runs. */
export function railCounts(hub: HubState, live: boolean) {
  const online = hub.machines.filter(({ connection }) => live && connection === "online");
  const bots = online.flatMap(({ bots = [] }) => bots);
  return {
    home: waitingCount(hub, live),
    bots: { waiting: bots.reduce((sum, { state, parts = [] }) => sum + (parts.find(([part]) => part === "needsYou" || part === "needYou")?.[1] ?? (state === "approval" ? 1 : 0)), 0), working: bots.some(({ state }) => state === "working") },
    projects: { waiting: online.reduce((sum, { projects }) => sum + projects.reduce((count, project) => count + project.approval, 0), 0), working: online.some(({ projects }) => projects.some((project) => project.working > 0)) },
  };
}

/** A project's own latest chats: the user's, with what goes on in them now. */
export function projectChats(rows: HomeRow[], tasks: HomeRow[], machineId: string, limit = 5): HomeChat[] {
  const states = new Map(tasks.filter((task) => !task.botTask).map((task) => [`${task.kind}:${task.id}`, task]));
  return rows.flatMap((row): HomeChat[] => {
    const task = states.get(`${row.kind}:${row.id}`);
    if (row.bot || (row.outside && !task?.state) || row.kind === "terminal") return [];
    return [{ ...row, machineId, ...(task?.state && { state: task.state, snippet: task.snippet }), updatedAt: Math.max(row.updatedAt, task?.updatedAt ?? 0) }];
  }).sort((a, b) => Number(!!b.state) - Number(!!a.state) || b.updatedAt - a.updatedAt).slice(0, limit);
}

export function hubHome(hub: HubState, live: boolean, results: HomeResults, now: number, activeKey: string | null = null): HomeView {
  const waiting: HomeChat[] = [], recent: HomeChat[] = [], unknown: string[] = [], botTasks = new Map<string, HomeChat[]>(), botChats = new Map<string, HomeChat[]>(), latest = new Map<string, number>();
  const names = new Map(hubBots(hub).map(({ key, label }) => [key, label]));
  for (const machine of hub.machines) {
    const online = live && machine.connection === "online", { tasks = [], recent: read = [] } = results[machine.id] ?? {};
    const ofBots = new Set(read.filter((row) => row.bot).map((row) => chatKey({ ...row, machineId: machine.id })));
    const chats = new Map<string, HomeChat>();
    for (const row of read) {
      const chat = { ...row, machineId: machine.id }, key = projectKey(machine.id, row.projectRoot);
      latest.set(key, Math.max(latest.get(key) ?? 0, row.updatedAt));
      if (!row.bot) chats.set(chatKey(chat), chat);
    }
    // What a machine that is away does now, nobody knows.
    for (const row of online ? tasks : []) {
      const chat: HomeChat = { ...row, machineId: machine.id }, key = chatKey(chat), place = projectKey(machine.id, row.projectRoot), known = chats.get(key);
      // The Bot's own chat stands for the work it handed out.
      if (ofBots.has(key)) continue;
      if (row.state === "working" || row.state === "approval") latest.set(place, now);
      // A notice keeps the name the chat had then; the list knows the one it has now.
      if (known && known.title && known.title !== "Untitled session") chat.title = known.title;
      // A run without a time of its own is going on right now.
      chat.updatedAt = Math.max(chat.updatedAt, known?.updatedAt ?? 0) || now;
      const name = `${names.get(place)} · `, isOfBot = isBotWorkspace(row.projectRoot);
      if (row.state === "approval") waiting.push(chat);
      // An old failure is in the Bot's own list of tasks, no longer on the home page.
      else if (row.botTask && (row.state !== "failed" || row.updatedAt > now - FAILED_MS)) botTasks.set(place, [...botTasks.get(place) ?? [], { ...chat, title: chat.title.startsWith(name) ? chat.title.slice(name.length) : chat.title }]);
      // A task is not the state of the chat it was handed out from.
      if (row.botTask) continue;
      if (known || isOfBot) chats.set(key, { ...chat, ...(known?.outside && { outside: true }) });
      // It may be work that a Bot has just begun.
      else if (row.kind !== "terminal" && row.state !== "completed") unknown.push(key);
    }
    for (const [key, chat] of chats) {
      const place = projectKey(machine.id, chat.projectRoot);
      if (isBotWorkspace(chat.projectRoot)) botChats.set(place, [...botChats.get(place) ?? [], chat]);
      else if ((!chat.outside || chat.state) && chat.kind !== "terminal" && !waiting.some((item) => chatKey(item) === key)) recent.push(chat);
    }
  }
  const byTime = (a: HomeChat, b: HomeChat) => b.updatedAt - a.updatedAt;
  for (const list of botTasks.values()) list.sort((a, b) => TASK_RANK[a.state ?? "completed"] - TASK_RANK[b.state ?? "completed"] || byTime(a, b));
  for (const [key, list] of botChats) botChats.set(key, list.sort(byTime).slice(0, BOT_CHATS));

  const lastChat = new Map<string, HomeChat>();
  for (const chat of [...waiting, ...recent]) {
    const key = projectKey(chat.machineId, chat.projectRoot), known = lastChat.get(key);
    if (!known || (!known.state && (chat.state || chat.updatedAt > known.updatedAt))) lastChat.set(key, chat);
  }
  const catalog = new Map(hub.catalog?.projects.map((project) => [project.key, project]));
  const projects = new Map(hubProjectEntries(hub).flatMap((entry): [string, HomeProject][] => {
    const machine = hub.machines.find(({ id }) => id === entry.machineId), online = live && machine?.connection === "online";
    return machine ? [[entry.key, { key: entry.key, entry, machine, online, favorite: catalog.get(entry.key)?.favorite === true, updatedAt: latest.get(entry.key) ?? 0,
      state: online && machine.projects.find(({ projectRoot }) => projectRoot === entry.projectRoot)?.state || "idle", chat: lastChat.get(entry.key) }]] : [];
  }));
  const isIdle = ({ key, machine, favorite, online, state, updatedAt }: HomeProject) => online && !favorite && state === "idle" && key !== activeKey
    && results[machine.id]?.recent !== undefined && updatedAt < now - IDLE_MS;
  const idle = [...projects.values()].filter(isIdle);
  const take = (test: (project: HomeProject) => boolean) => [...projects.values()].filter((project) => test(project) && projects.delete(project.key));
  take(isIdle);
  const sections: HomeSection[] = [{ id: "favorites", name: "Favorites", projects: take(({ favorite }) => favorite) }];
  if (hub.catalog) for (const { id, name, projects: members } of catalogSections(hub.catalog)) {
    const keys = new Set(members.map(({ project }) => project.key));
    if (id !== UNGROUPED_PROJECTS) sections.push({ id, name, projects: take(({ key }) => keys.has(key)) });
  }
  sections.push({ id: UNGROUPED_PROJECTS, name: "Ungrouped", projects: take(() => true) });
  return { unknown, waiting: waiting.sort(byTime), botTasks, botChats, recent: recent.sort(byTime).slice(0, RECENT), sections: sections.filter((section) => section.projects.length), idle };
}
