import { computeRailActivity, groupClosedProjectActivity, groupRailActivity, RECENTLY_COMPLETED_MS, type RailActivityInput, type RailActivityItem, type RailCompletedEntry, type WorkspaceActivityState } from "./rail-activity";
import { botStatus, type BotSummary, type BotAvatar, type BotView } from "./bot-types";
import type { ProjectWorkspace } from "./project-workspaces";
import type { SessionInfo } from "./types";

/** Same throttle as hooks/useWorkspaceActivity.ts: the session list scans every session file. */
const SESSION_LOOKUP_THROTTLE_MS = 30_000;

export interface HubProjectStatus {
  projectRoot: string;
  cwd: string;
  label: string;
  state: WorkspaceActivityState;
  working: number;
  approval: number;
  failed: number;
}

/** A Bot, listed apart from the projects; `text` says what it is doing (botStatus). */
export interface HubBotStatus { parts?: BotSummary; group?:string; pinned?:boolean; archived?:boolean; projectRoot: string; label: string; avatar?: BotAvatar; state: WorkspaceActivityState; text: string }

export interface HubMachineSummary {
  type: "summary";
  protocol: 1;
  name: string;
  version: string;
  projects: HubProjectStatus[];
  /** Absent without Bots, and from machines that know none. Their chats count in `other`. */
  bots?: HubBotStatus[];
  /** Activity of projects that are not in the catalog, and running sessions whose project is not known yet. */
  other: { working: number; approval: number };
}

/** How soon a failed input, lookup or update is tried again. */
const RETRY_MS = 5_000;
const HEARTBEAT_MS = 30_000;

type Inputs = Pick<RailActivityInput, "terminals" | "runningSessionIds" | "codexRuntimes" | "claudeRuntimes" | "notifications">;

/** What the tracker reads; every read may throw (see createHubStatusTracker). */
export interface HubStatusDeps {
  terminals(): Inputs["terminals"];
  runningSessionIds(): string[];
  codexRuntimes(): Inputs["codexRuntimes"];
  claudeRuntimes(): NonNullable<Inputs["claudeRuntimes"]>;
  notifications(): NonNullable<Inputs["notifications"]>;
  catalogProjects(): { projectRoot: string; label: string }[];
  archivedRoots(): ReadonlySet<string>;
  bots?(): Pick<BotView, "group" | "pinned" | "archived" | "workspace" | "name" | "avatar" | "paused" | "works" | "description" | "grants" | "questions">[];
  listSessions(): Promise<SessionInfo[]>;
  machine(): { name: string; version: string };
  /** A failed input, at most once per 5 s each. Log only a bounded description: the error can quote file contents. */
  onError?(input: string, error: unknown): void;
  now?(): number;
}

/**
 * The rail's activity rules (lib/rail-activity.ts) applied on the machine, one
 * count per catalog project. It keeps what the rail keeps between snapshots
 * (what ran before, what finished recently), so one tracker serves every
 * connection of a process. Only counts and project names leave it: no session
 * titles, ids or message text.
 *
 * An input that fails keeps its last good value and is read again after 5 s
 * while the others keep updating; until each was read once there is no summary.
 * The session lookup only tells which project a running session belongs to: a
 * session it has not found yet, or could not look up, counts in `other`.
 */
export function createHubStatusTracker(deps: HubStatusDeps) {
  const now = deps.now ?? Date.now;
  let previousRunning: Map<string, RailActivityItem> | null = null;
  let completed = new Map<string, RailCompletedEntry>();
  const kept = new Map<string, unknown>();
  const sessionsById = new Map<string, SessionInfo>();
  let nextLookupAt = 0;
  let stale = false;
  let expiry = Infinity;
  let viewers = 0;
  let lastViewerLeftAt = -Infinity;
  let queue: Promise<unknown> = Promise.resolve();
  const lastReported = new Map<string, number>();

  function report(name: string, error: unknown) {
    if (now() - (lastReported.get(name) ?? -Infinity) < RETRY_MS) return;
    lastReported.set(name, now());
    deps.onError?.(name, error);
  }
  /** The input's value, or its last good one when the read fails; undefined when it was never read. */
  function input<T>(name: string, read: () => T): T | undefined {
    try {
      kept.set(name, read());
    } catch (error) {
      stale = true;
      report(name, error);
    }
    return kept.get(name) as T | undefined;
  }
  const runningIds = () => input("runningSessionIds", deps.runningSessionIds);
  const withoutProject = (ids: string[]) => ids.filter((id) => !sessionsById.has(id));

  async function lookUpSessions() {
    try {
      const sessions = await deps.listSessions();
      // A running session missing from one list must not look finished; others that are gone are forgotten.
      const running = new Set(runningIds() ?? []);
      for (const id of [...sessionsById.keys()]) if (!running.has(id)) sessionsById.delete(id);
      for (const session of sessions) sessionsById.set(session.id, session);
      nextLookupAt = now() + SESSION_LOOKUP_THROTTLE_MS;
    } catch (error) {
      nextLookupAt = now() + RETRY_MS;
      report("sessions", error);
    }
  }

  async function compute(): Promise<HubMachineSummary | null> {
    stale = false;
    if (withoutProject(runningIds() ?? []).length && now() >= nextLookupAt) await lookUpSessions();
    // Read after the lookup: what it waited for may have changed.
    const runningSessionIds = runningIds();
    const terminals = input("terminals", deps.terminals);
    const codexRuntimes = input("codexRuntimes", deps.codexRuntimes);
    const claudeRuntimes = input("claudeRuntimes", deps.claudeRuntimes);
    const notifications = input("notifications", deps.notifications);
    const catalogProjects = input("catalogProjects", deps.catalogProjects);
    const archivedRoots = input("archivedRoots", deps.archivedRoots);
    const bots = input("bots", () => deps.bots?.() ?? []) ?? [];
    const time = now();
    if (!runningSessionIds || !terminals || !codexRuntimes || !claudeRuntimes || !notifications || !catalogProjects || !archivedRoots) {
      expiry = time + RETRY_MS;
      return null;
    }

    const unplaced = new Set(withoutProject(runningSessionIds));
    const result = computeRailActivity({
      terminals, runningSessionIds, codexRuntimes, claudeRuntimes,
      // A running session is not waiting for a reply; the rail can only tell for sessions it knows.
      notifications: notifications.filter((notification) => notification.kind !== "pi" || !unplaced.has(notification.targetId)),
      sessionsById, previousRunning, completed, now: time,
    });
    previousRunning = result.running;
    completed = result.completed;
    expiry = result.nextExpiry;
    if (unplaced.size) expiry = Math.min(expiry, nextLookupAt);
    if (stale) expiry = Math.min(expiry, time + RETRY_MS);

    // A catalog entry is a folder: its cwd is its root.
    const workspaces: ProjectWorkspace[] = catalogProjects.map((project) => ({
      id: project.projectRoot, projectRoot: project.projectRoot, cwd: project.projectRoot, label: project.label, sessionId: null, lastActive: 0,
    }));
    const activities = groupRailActivity(result.items, workspaces);
    const other = { working: unplaced.size, approval: 0 };
    const elsewhere = groupClosedProjectActivity(result.items, workspaces, archivedRoots);
    for (const closed of elsewhere) {
      other.working += closed.activity.working;
      other.approval += closed.activity.approval;
    }
    const machine = deps.machine();
    return {
      type: "summary", protocol: 1, name: machine.name, version: machine.version,
      projects: workspaces.map((workspace) => {
        const { state, working, approval, failed } = activities[workspace.id];
        return { projectRoot: workspace.projectRoot, cwd: workspace.cwd, label: workspace.label, state, working, approval, failed };
      }),
      ...(bots.length && { bots: bots.map((bot) => {
        const { state, text, parts } = botStatus(bot, elsewhere.find((closed) => closed.root === bot.workspace)?.activity);
        return { ...(parts.length && { parts }), projectRoot: bot.workspace, label: bot.name, ...(bot.pinned && {pinned:true}), ...(bot.archived && {archived:true}), ...(bot.group && {group:bot.group}), ...(bot.avatar && { avatar: bot.avatar }), state, text };
      }) }),
      other,
    };
  }

  return {
    /** Updates run one at a time: each builds on the one before. Null until every input was read once. */
    update(): Promise<HubMachineSummary | null> {
      const run = queue.then(compute);
      queue = run.catch(() => undefined);
      return run;
    },
    /**
     * A hub connection starts. What ran before and every kept value are dropped only
     * when the first viewer arrives after a gap longer than the completed window with
     * nobody connected (it would only invent completions or show old data as current).
     * Returns the disconnect function.
     */
    connect(): () => void {
      if (viewers === 0 && now() - lastViewerLeftAt > RECENTLY_COMPLETED_MS) {
        previousRunning = null; completed = new Map(); kept.clear(); sessionsById.clear(); nextLookupAt = 0;
      }
      viewers += 1;
      let left = false;
      return () => {
        if (left) return;
        left = true;
        viewers -= 1;
        if (viewers === 0) lastViewerLeftAt = now();
      };
    },
    /** Absolute time of the next change that needs no event (a completed window ends, a retry); Infinity when none. */
    nextExpiry(): number { return expiry; },
  };
}

export interface HubStatusLoopOptions {
  /** Null when there is nothing to send yet. */
  update(): Promise<HubMachineSummary | null>;
  nextExpiry(): number;
  send(summary: HubMachineSummary): void;
  /** Receives the failure to report; the loop retries by itself. */
  onError?(error: unknown): void;
  timers?: { set(fn: () => void, ms: number): unknown; clear(id: unknown): void };
  now?(): number;
  coalesceMs?: number;
  retryMs?: number;
}

/**
 * Turns change hints into summaries: hints within `coalesceMs` become one update,
 * an unchanged summary is not sent again, the next expiry re-arms a timer, and a
 * failed update is retried after `retryMs`. After `close()` nothing is armed.
 */
export function createHubStatusLoop(options: HubStatusLoopOptions) {
  const timers = options.timers ?? { set: (fn: () => void, ms: number) => setTimeout(fn, ms), clear: (id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>) };
  const now = options.now ?? Date.now;
  const coalesceMs = options.coalesceMs ?? 200;
  const retryMs = options.retryMs ?? RETRY_MS;
  let closed = false;
  let coalesce: unknown = null;
  let later: unknown = null;
  let computing = false;
  let again = false;
  let lastSent = "";

  const arm = (ms: number) => {
    if (later) timers.clear(later);
    later = timers.set(() => { later = null; schedule(); }, ms);
  };
  async function run() {
    if (closed) return;
    if (computing) { again = true; return; }
    computing = true;
    try {
      do {
        again = false;
        if (later) { timers.clear(later); later = null; }
        try {
          const summary = await options.update();
          if (closed) return;
          if (summary) {
            const serialized = JSON.stringify(summary);
            if (serialized !== lastSent) { lastSent = serialized; options.send(summary); }
          }
          if (closed) return;
          const expiry = options.nextExpiry();
          if (Number.isFinite(expiry)) arm(Math.max(0, expiry - now()));
        } catch (error) {
          if (closed) return;
          options.onError?.(error);
          again = false;
          arm(retryMs);
        }
      } while (again && !closed);
    } finally { computing = false; }
  }
  function schedule() {
    if (closed || coalesce) return;
    coalesce = timers.set(() => { coalesce = null; void run(); }, coalesceMs);
  }
  return {
    schedule,
    close() {
      closed = true;
      if (coalesce) timers.clear(coalesce);
      if (later) timers.clear(later);
      coalesce = later = null;
    },
  };
}

export interface HubStatusStreamOptions {
  tracker: ReturnType<typeof createHubStatusTracker>;
  bus: { subscribe(listener: (message: { type: string }) => void): () => void };
  subscribeRunning(listener: () => void): () => void;
  send(summary: HubMachineSummary): void;
  onError?(error: unknown): void;
  /** Whether the hub session of the request is still valid. */
  stillAuthorized(): boolean;
  /** Called when the heartbeat finds the session gone; the owner closes the stream. */
  onEnd(): void;
  /** Called every heartbeat while open. */
  heartbeat?(): void;
  timers?: HubStatusLoopOptions["timers"];
}

// The kinds that change a summary; server_code, server_memory and schedules do not.
const STATUS_KINDS = new Set(["terminals", "codex_runtimes", "claude_runtimes", "notifications", "projects", "bots"]);

/** One hub connection: viewer count, subscriptions, the send loop and the heartbeat. `close()` releases them all, once. */
export function createHubStatusStream(options: HubStatusStreamOptions) {
  const timers = options.timers ?? { set: (fn: () => void, ms: number) => setTimeout(fn, ms), clear: (id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>) };
  const { tracker } = options;
  let closed = false;
  let beat: unknown = null;
  const loop = createHubStatusLoop({ update: () => tracker.update(), nextExpiry: () => tracker.nextExpiry(), send: options.send, onError: options.onError, timers });
  const disconnect = tracker.connect();
  // Subscribe BEFORE the first summary so no change slips through the gap.
  const unsubscribeRunning = options.subscribeRunning(() => loop.schedule());
  const unsubscribeBus = options.bus.subscribe((message) => { if (STATUS_KINDS.has(message.type)) loop.schedule(); });
  const arm = () => {
    beat = timers.set(() => {
      beat = null;
      // A revoked grant normally ends the response itself; this also covers a close that was missed.
      if (!options.stillAuthorized()) { options.onEnd(); return; }
      try { options.heartbeat?.(); } catch { /* the stream is closing */ }
      if (!closed) arm();
    }, HEARTBEAT_MS);
  };
  arm();
  loop.schedule();
  return {
    close() {
      if (closed) return;
      closed = true;
      loop.close();
      if (beat) timers.clear(beat);
      beat = null;
      unsubscribeRunning();
      unsubscribeBus();
      disconnect();
    },
  };
}
