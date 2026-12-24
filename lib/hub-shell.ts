/**
 * The hub's page as data: which machine and project are on screen, which project
 * was asked for and which machines' pages are kept. Everything here is pure;
 * components/hub/HubShell.tsx carries it out.
 *
 * The highlight follows a click at once. A page answers later, and only the
 * answer to the latest question counts: a late one never moves the user.
 */
import type { BottomBarTab } from "@/components/BottomBarTabs";
import { activitySummary } from "@/lib/activity-center";
import type { HubProjectStatus } from "@/lib/hub-status";
import type { WorkspaceActivityState } from "@/lib/rail-activity";

/** As GET /api/hub/state answers (server/hub/status.cjs). */
export interface HubMachine {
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
}
export interface HubBarEntry { key: string; machineId: string; projectRoot: string; cwd: string; label: string; changedFiles: number }
export interface HubState { machines: HubMachine[]; bar: HubBarEntry[] }

export interface Place { machineId: string; projectRoot: string | null }

export interface ShellState {
  /** On screen and highlighted. While `pending`, the project is the one asked for. */
  current: Place | null;
  /** Not confirmed yet. `restoring`: the page is starting and likely to open this project by itself, so it is not asked for before another one opens. */
  pending: { requestId: number; key: string; restoring?: true } | null;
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

/** Same as a bottom bar entry's key (server/hub/store.cjs): equal paths on two machines are different projects. */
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
function ask(state: ShellState, { machineId, projectRoot }: { machineId: string; projectRoot: string }): ShellState {
  const requestId = state.lastRequestId + 1;
  return { ...state, pending: { requestId, key: projectKey(machineId, projectRoot) }, lastRequestId: requestId };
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

export function selectTab(state: ShellState, { machineId, projectRoot }: { machineId: string; projectRoot: string }): ShellState {
  if (state.pending?.key === projectKey(machineId, projectRoot) && !state.pending.restoring) return state;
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
  return pending ? ask(next, { machineId, projectRoot: current.projectRoot }) : restore(next, current);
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
    const status = connection === "offline" ? `Offline: ${reason}` : !live ? "The hub is not connected" : connection === "connecting" ? "Connecting…" : undefined;
    return [{
      key, label, prefix: name, title: `${name}: ${projectRoot}`, state: project?.state ?? "idle", waiting: project?.approval ?? 0, changed: project ? changedFiles : 0,
      // Without a status and a project it is closed on its machine.
      open: project !== undefined, dimmed: connection === "offline" || (!status && !project), ...(status && { status }),
    }];
  });
}
