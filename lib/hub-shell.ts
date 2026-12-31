/**
 * The hub's page as data: which machine and project are on screen, which project
 * was asked for and which machines' pages are kept. Everything here is pure;
 * components/hub/HubShell.tsx carries it out.
 *
 * The highlight follows a click at once. A page answers later, and only the
 * answer to the latest question counts: a late one never moves the user.
 */
import { groupedProjects } from "@/lib/project-groups";
import type { UiMessages } from "@/lib/ui-messages";
import { botSummaryText, BOT_COLORS, type BotAvatar } from "@/lib/bot-types";
import type { BottomBarTab } from "@/components/BottomBarTabs";
import { activitySummary } from "@/lib/activity-center";
import type { HubConversation } from "@/lib/hub-protocol";
import type { HubBotStatus, HubProjectStatus } from "@/lib/hub-status";
import type { WorkspaceActivityState } from "@/lib/rail-activity";

/** As GET /api/hub/state answers (server/hub/status.cjs). */
export interface HubMachine {
  lastHeartbeat?: number;
  piRuntime?: "ready" | "idle" | "busy" | "exited";
  incident?: { since: number; until?: number; retries: number; reason: string };
  unread?: number;
  version?: string;
  catalogSync?: { state: "pending" | "failed" | "ready"; reason?: "groups" | "favorites" | "save"; lastSuccess?: number };
  id: string;
  name: string;
  address: string;
  port: number;
  connection: "online" | "connecting" | "offline";
  /** Both only when offline. */
  reason: string | null;
  code: string | null;
  working: number;
  approval: number;
  projects: HubProjectStatus[];
  bots?: HubBotStatus[];
}
export interface HubRecent extends HubConversation { machineId: string; cwd: string; projectRoot: string; updatedAt: number }
export interface HubBarEntry { key: string; machineId: string; projectRoot: string; cwd: string; label: string; changedFiles: number }
export interface HubProject extends Omit<HubBarEntry, "changedFiles"> { favorite: boolean; hidden: boolean; closed: boolean }
export interface HubCatalog {
  revision: number;
  projects: HubProject[];
  groups: import("@/lib/project-groups").ProjectGroup[];
}
export interface HubState { sharedDrafts?: boolean; catalog?: HubCatalog; machines: HubMachine[]; bar: HubBarEntry[] }

export interface Place { machineId: string; projectRoot: string | null }

export interface ShellState {
  /** On screen and highlighted. While `pending`, the project is the one asked for. */
  current: Place | null;
  /** Not confirmed yet. `restoring`: the page is starting and likely to open this project by itself, so it is not asked for before another one opens. */
  pending: { requestId: number; key: string; restoring?: true; recent?: HubRecent } | null;
  /** Machines with a page, the most recently used first. */
  frames: string[];
  /** What each page last said is open there. */
  activeProjects: Record<string, string | null>;
  /** The latest question each page has not answered: its project may still open there. */
  asked: Record<string, { requestId: number; projectRoot: string }>;
  lastRequestId: number;
}

export const EMPTY_SHELL: ShellState = { current: null, pending: null, frames: [], activeProjects: {}, asked: {}, lastRequestId: 0 };

export const HUB_PLACE_STORAGE_KEY = "pi-web-hub:last:v1";

/** Hub groups use compound keys, including when several nodes have the same path. */
export function catalogSections(catalog: HubCatalog) {
  const groups = catalog.groups.map((g, order) => ({ ...g, order }));
  return groupedProjects(catalog.projects.filter(p => !p.hidden && (!p.closed || p.favorite))
    .map(project => ({ projectRoot: project.key, project })), groups);
}

/** The Bots of every machine, listed apart from the projects. Of a machine that is away only the last known state is there. */
export function hubBots({ machines }: HubState, messages?: UiMessages): (HubBarEntry & Pick<HubBotStatus, "state" | "text" | "pinned" | "archived" | "group" | "parts"> & { machine: string; avatar: BotAvatar })[] {
  return machines.flatMap(({ id: machineId, name, connection, bots = [] }) => bots.map(({ projectRoot, label, avatar, state, text, pinned, archived, group, parts }) => ({
    ...(pinned && {pinned}), ...(archived && {archived}), ...(group && {group}), ...(parts && {parts}),
    key: projectKey(machineId, projectRoot), machineId, machine: name, projectRoot, cwd: projectRoot, label, changedFiles: 0, avatar: avatar ?? { text: "", color: BOT_COLORS[0] },
    ...(connection === "online" ? { state, text: parts && messages ? botSummaryText(parts,messages.tasks.summary) || text : text }
      : { state: "idle" as const, text: connection === "offline" ? messages?.botDesk.offlineMachine ?? "Offline" : messages?.botDesk.connecting ?? "Connecting" }),
  })));
}

/** Pinned projects first, then the remaining catalog across all machines. */
export function hubProjectEntries({ bar, machines, catalog }: HubState): HubBarEntry[] {
  const entries = new Map<string, HubBarEntry>();
  if (catalog) {
    for (const section of catalogSections(catalog)) for (const {project} of section.projects) {
      entries.set(project.key, { ...project, changedFiles: 0 });
    }
  }
  for (const item of bar) entries.set(item.key, item);
  if (catalog) return [...entries.values()];
  for (const { id: machineId, projects } of machines) {
    for (const { projectRoot, cwd, label } of projects) {
      const key = projectKey(machineId, projectRoot);
      if (!entries.has(key)) entries.set(key, { key, machineId, projectRoot, cwd, label, changedFiles: 0 });
    }
  }
  return [...entries.values()];
}

export const projectKey = (machineId: string, projectRoot: string) => JSON.stringify([machineId, projectRoot]);

export function activeKey({ current }: ShellState): string | null {
  return current && current.projectRoot !== null ? projectKey(current.machineId, current.projectRoot) : null;
}

function without<T>(record: Record<string, T>, id: string): Record<string, T> {
  const rest = { ...record };
  delete rest[id];
  return rest;
}

function show(state: ShellState, machineId: string, projectRoot: string | null): ShellState {
  const frames = state.frames[0] === machineId ? state.frames : [machineId, ...state.frames.filter((id) => id !== machineId)];
  return { ...state, current: { machineId, projectRoot }, pending: null, frames };
}

/** The machine on screen is to be asked for the highlighted project, with an id of its own. That may have to wait until it can answer. */
function ask(state: ShellState, { machineId, projectRoot }: { machineId: string; projectRoot: string }, recent?: HubRecent): ShellState {
  const requestId = state.lastRequestId + 1;
  return { ...state, pending: { requestId, key: projectKey(machineId, projectRoot), ...(recent && { recent }) }, lastRequestId: requestId };
}

/** The question to send, or null when there is none or it was sent already. */
export function unsentRequest({ current, pending, asked }: ShellState): { machineId: string; projectRoot: string; requestId: number } | null {
  if (!pending || pending.restoring || !current || current.projectRoot === null || asked[current.machineId]?.requestId === pending.requestId) return null;
  return { machineId: current.machineId, projectRoot: current.projectRoot, requestId: pending.requestId };
}

/** That question was sent. */
export function applySent(state: ShellState): ShellState {
  const request = unsentRequest(state);
  return request ? { ...state, asked: { ...state.asked, [request.machineId]: { requestId: request.requestId, projectRoot: request.projectRoot } } } : state;
}

export function selectConversation(state: ShellState, recent: HubRecent): ShellState {
  return ask(show(state, recent.machineId, recent.projectRoot), recent, recent);
}

export function selectTab(state: ShellState, { machineId, projectRoot }: { machineId: string; projectRoot: string }): ShellState {
  if (!state.pending?.recent && state.pending?.key === projectKey(machineId, projectRoot) && !state.pending.restoring) return state;
  const next = show(state, machineId, projectRoot);
  // Already open and nothing else on its way there: asking would reload its chat.
  if (state.activeProjects[machineId] === projectRoot && !state.asked[machineId]) return next;
  return ask(next, { machineId, projectRoot });
}

/** Shows a machine where the user left it. */
export function selectMachine(state: ShellState, machineId: string): ShellState {
  return state.current?.machineId === machineId ? state : show(state, machineId, state.activeProjects[machineId] ?? null);
}

function restore(state: ShellState, { machineId, projectRoot }: Place): ShellState {
  if (projectRoot === null) return state;
  const requestId = state.lastRequestId + 1;
  return { ...state, pending: { requestId, key: projectKey(machineId, projectRoot), restoring: true }, lastRequestId: requestId };
}

/** Where this browser was before the hub's page was loaded. */
export function restorePlace(state: ShellState, place: Place): ShellState {
  return restore(show(state, place.machineId, place.projectRoot), place);
}

/** A page has started, perhaps again: it knows of no earlier question. */
export function applyReady(state: ShellState, machineId: string): ShellState {
  const next = { ...state, asked: without(state.asked, machineId), activeProjects: without(state.activeProjects, machineId) };
  const { current, pending } = state;
  if (current?.machineId !== machineId || current.projectRoot === null || pending?.restoring) return next;
  // A new id: the page may still refuse the old one because of the new one.
  return pending ? ask(next, { machineId, projectRoot: current.projectRoot }, pending.recent) : restore(next, current);
}

/** `byUser`: the user may just have chosen this project in the page. */
export function applyActive(state: ShellState, machineId: string, { projectRoot }: { projectRoot: string | null }, byUser = false): ShellState {
  const next = { ...state, activeProjects: { ...state.activeProjects, [machineId]: projectRoot } };
  const { current, pending } = state;
  if (current?.machineId !== machineId) return next;
  if (!pending) return { ...next, current: { machineId, projectRoot } };
  // While starting, a page first says that nothing is open.
  if (!pending.restoring || projectRoot === null || current.projectRoot === null) return next;
  return projectRoot === current.projectRoot || byUser ? { ...next, current: { machineId, projectRoot }, pending: null } : ask(next, { machineId, projectRoot: current.projectRoot });
}

/** `error`: what the user has to be told. */
export function applyOpenResult(state: ShellState, machineId: string, { requestId, ok, reason }: { requestId: number; ok: boolean; reason?: string }): { state: ShellState; error: string | null } {
  const asked = state.asked[machineId];
  if (asked?.requestId !== requestId) return { state, error: null };
  const activeProjects = ok ? { ...state.activeProjects, [machineId]: asked.projectRoot } : state.activeProjects;
  const isLatest = state.pending?.requestId === requestId;
  const next = { ...state, activeProjects, asked: without(state.asked, machineId), pending: isLatest ? null : state.pending };
  // Whatever was wanted: the highlight is what is really open.
  if (!next.pending && next.current?.machineId === machineId) next.current = { machineId, projectRoot: activeProjects[machineId] ?? null };
  // The user has chosen something else, or answered a question with no.
  const isSilent = ok || !isLatest || reason === "superseded" || reason === "cancelled";
  return { state: next, error: isSilent ? null : reason || "The project could not be opened. Try again." };
}

/** Its page is no longer kept. */
export function forgetPage(state: ShellState, machineId: string): ShellState {
  return { ...state, frames: state.frames.filter((id) => id !== machineId), activeProjects: without(state.activeProjects, machineId), asked: without(state.asked, machineId) };
}

/** What the user chose before a question that took a while: `next` was made before it, `state` is from now. Null when that machine is gone. */
export function resumeChoice(state: ShellState, { current, pending, frames, lastRequestId }: ShellState, ids: string[]): ShellState | null {
  if (current && !ids.includes(current.machineId)) return null;
  return { ...state, current, pending, frames: frames.filter((id) => ids.includes(id)), lastRequestId: Math.max(state.lastRequestId, lastRequestId) };
}

/** Follows the hub's machines. When the one on screen is gone, or there was none, another one is shown. */
export function syncMachines(state: ShellState, ids: string[]): ShellState {
  const isGone = (id: string) => !ids.includes(id);
  const { current } = state;
  if (current && !state.frames.some(isGone)) return state;
  const next = state.frames.filter(isGone).reduce(forgetPage, state);
  if (current && !isGone(current.machineId)) return next;
  const shown = next.frames[0] ?? ids[0];
  if (shown === undefined) return current ? { ...next, current: null, pending: null } : next;
  return show(next, shown, next.activeProjects[shown] ?? null);
}

/** The pages to drop so that `limit` are left: the least recently used first, never the one on screen or one of `dirty`. */
export function framesToEvict({ frames, current }: ShellState, limit: number, dirty: ReadonlySet<string>): string[] {
  return [...frames].reverse().filter((id) => id !== current?.machineId && !dirty.has(id)).slice(0, Math.max(0, frames.length - limit));
}

export function parsePlace(raw: string | null): Place | null {
  try {
    const { machineId, projectRoot } = JSON.parse(raw ?? "") as Place;
    return typeof machineId === "string" && (projectRoot === null || typeof projectRoot === "string") ? { machineId, projectRoot } : null;
  } catch { return null; }
}

/** `next` for the user: a machine that failed stays offline, with its reason, until it works. The hub itself reports each retry as connecting. */
export function settleState(previous: HubState | null, next: HubState): HubState {
  return { ...next, machines: next.machines.map((machine) => {
    const before = machine.connection === "connecting" ? previous?.machines.find(({ id }) => id === machine.id) : undefined;
    return before?.connection === "offline" ? { ...machine, connection: before.connection, code: before.code, reason: before.reason } : machine;
  }) };
}

/** What goes on on a machine, projects outside the bottom bar included. Same ranking and words as the activity center (lib/rail-activity.ts). */
export function machineActivity({ working, approval, projects }: HubMachine): { state: WorkspaceActivityState; text: string } {
  const failed = projects.reduce((sum, project) => sum + project.failed, 0);
  const state = approval ? "approval" : failed ? "failed" : working ? "working" : projects.some((project) => project.state === "completed") ? "completed" : "idle";
  // How many have completed is not reported.
  return { state, text: activitySummary({ approval, failed, working, completed: 0 }) || (state === "completed" ? "Recently completed" : "Nothing running") };
}

/** `live`: whether the hub itself is connected. */
export function hubBarTabs({ machines, bar }: HubState, live: boolean): BottomBarTab[] {
  return bar.flatMap(({ key, machineId, projectRoot, label, changedFiles }) => {
    const machine = machines.find(({ id }) => id === machineId);
    if (!machine) return [];
    const { name, connection, reason } = machine;
    // Of any other machine only the last known states are there.
    const project = live && connection === "online" ? machine.projects.find((candidate) => candidate.projectRoot === projectRoot) : undefined;
    const status = connection === "offline" ? `Offline: ${reason}` : !live ? "The hub is not connected" : connection === "connecting" ? "Connecting…" : project ? undefined : "Closed — select to reopen";
    return [{
      key, machineId, projectRoot, working: project?.working, failed: project?.failed,
      label, prefix: name, title: `${name}: ${projectRoot}`, state: project?.state ?? "idle", waiting: project?.approval ?? 0, changed: project ? changedFiles : 0,
      open: project !== undefined, dimmed: connection === "offline" || (live && connection === "online" && !project), ...(status && { status }),
    }];
  });
}
