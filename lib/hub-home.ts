// What the phone's home page of the Hub shows, from the Hub's state and what each machine answered: what waits
// for the user, and every project with its latest chats. Pure; components/hub/HubHome.tsx reads and shows it.
import { isBotWorkspace } from "@/lib/bot-types";
import type { HubRow } from "@/lib/hub-reader";
import { chatKey } from "@/lib/hub-saved";
import { hubProjectEntries, projectKey, type HubBarEntry, type HubMachine, type HubRecent, type HubState } from "@/lib/hub-shell";

export type HomeRow = HubRow & { /** Started by a Bot for its work. */ bot?: true };
/** By machine; a part is missing until it was read once. */
export type HomeResults = Record<string, { tasks?: HomeRow[]; recent?: HomeRow[] }>;
export type HomeChat = HubRecent & HomeRow;
export interface HomeProject {
  key: string;
  entry: HubBarEntry;
  machine: HubMachine;
  online: boolean;
  favorite: boolean;
  /** Of its latest chat; 0 without one. */
  updatedAt: number;
  chats: HomeChat[];
}
export interface HomeView { waiting: HomeChat[]; running: number; projects: HomeProject[] }

/** Chats of a project that are shown without being asked for; those that run or wait always are. */
const CHATS = 2;
const RANK = { approval: 0, working: 1 } as const;
const rank = ({ state }: HomeRow) => state === "approval" || state === "working" ? RANK[state] : 2;

/** How much waits for the user on all machines. A machine counts chats, also those of Bots, but not what Bots ask about their work. */
export function waitingCount(hub: HubState, live: boolean): number {
  return hub.machines.filter(({ connection }) => live && connection === "online").reduce((sum, { approval, projects, bots = [] }) => {
    // Older machines say that one waits, not for how much.
    const ofBots = bots.reduce((count, { state, parts = [] }) => count + (parts.find(([part]) => part === "needsYou" || part === "needYou")?.[1] ?? (state === "approval" ? 1 : 0)), 0);
    // A Bot's chats are in both, so the larger one, never the sum.
    return sum + Math.max(approval, ofBots + projects.reduce((count, project) => count + project.approval, 0));
  }, 0);
}

export function hubHome(hub: HubState, live: boolean, results: HomeResults): HomeView {
  const waiting: HomeChat[] = [], byProject = new Map<string, HomeChat[]>();
  let running = 0;
  for (const machine of hub.machines) {
    const online = live && machine.connection === "online", { tasks = [], recent = [] } = results[machine.id] ?? {};
    const ofBots = new Set(recent.filter((row) => row.bot).map((row) => chatKey({ ...row, machineId: machine.id })));
    const chats = new Map<string, HomeChat>();
    for (const row of recent) if (!row.bot) { const chat = { ...row, machineId: machine.id }; chats.set(chatKey(chat), chat); }
    for (const row of tasks) {
      const chat = { ...row, machineId: machine.id }, key = chatKey(chat), known = chats.get(key);
      // The Bot's own chat stands for the work it handed out.
      if (ofBots.has(key)) continue;
      const isUntitled = !chat.title || chat.title === "Untitled session";
      const merged = { ...chat, ...(known && { title: isUntitled ? known.title : chat.title, updatedAt: Math.max(chat.updatedAt, known.updatedAt) }) };
      // What a machine that is away did last is known, not what it does now.
      if (!online && rank(merged) < 2) delete merged.state;
      chats.set(key, merged);
      if (merged.state === "approval") waiting.push(merged);
      if (merged.state === "working") running++;
    }
    for (const chat of chats.values()) {
      if (isBotWorkspace(chat.projectRoot)) continue;
      const key = projectKey(machine.id, chat.projectRoot);
      byProject.set(key, [...byProject.get(key) ?? [], chat]);
    }
  }
  const favorites = new Set(hub.catalog?.projects.filter((project) => project.favorite).map((project) => project.key));
  const projects = hubProjectEntries(hub).flatMap((entry): HomeProject[] => {
    const machine = hub.machines.find(({ id }) => id === entry.machineId);
    if (!machine) return [];
    const all = (byProject.get(entry.key) ?? []).sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt);
    // A run without a time of its own is going on right now.
    const updatedAt = Math.max(0, ...all.map((chat) => rank(chat) < 2 && !chat.updatedAt ? Number.MAX_SAFE_INTEGER : chat.updatedAt));
    return [{ key: entry.key, entry, machine, online: live && machine.connection === "online", favorite: favorites.has(entry.key), updatedAt,
      chats: all.filter((chat, index) => index < CHATS || rank(chat) < 2) }];
  });
  // Stable: projects without a chat keep the order the user gave them.
  projects.sort((a, b) => Number(b.online) - Number(a.online) || b.updatedAt - a.updatedAt);
  waiting.sort((a, b) => b.updatedAt - a.updatedAt);
  return { waiting, running, projects };
}
