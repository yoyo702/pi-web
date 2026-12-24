import { computeRailActivity, groupClosedProjectActivity, groupRailActivity, type RailActivityInput, type RailActivityItem, type RailCompletedEntry, type WorkspaceActivityState } from "./rail-activity";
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

export interface HubMachineSummary {
  type: "summary";
  protocol: 1;
  name: string;
  version: string;
  projects: HubProjectStatus[];
  /** Activity of projects that are not in the catalog. */
  other: { working: number; approval: number };
}

/** How soon a stale input, a failed lookup or update, or a lost heartbeat is tried again. */
const RETRY_MS = 5_000;
const HEARTBEAT_MS = 30_000;

type Inputs = Pick<RailActivityInput, "terminals" | "runningSessionIds" | "codexRuntimes" | "claudeRuntimes" | "notifications">;

/** Every input is read through the tracker, which keeps the last good value of each; a read may throw. */
export interface HubStatusDeps {
  terminals(): Inputs["terminals"];
  runningSessionIds(): string[];
  codexRuntimes(): Inputs["codexRuntimes"];
  claudeRuntimes(): NonNullable<Inputs["claudeRuntimes"]>;
  notifications(): NonNullable<Inputs["notifications"]>;
  catalogProjects(): { projectRoot: string; label: string }[];
  archivedRoots(): ReadonlySet<string>;
  listSessions(): Promise<SessionInfo[]>;
  machine(): { name: string; version: string };
  /** A failed input, at most once per retry. Log only a bounded description: the error can quote file contents. */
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
 * One rule for every input (status kinds, project list, archived projects,
 * session lookup): one that fails keeps its last good value, makes the summary
 * stale and is retried after 5 s while the others keep updating; one that never
 * read successfully holds the summary back (the update rejects). Kept values
 * are dropped with the completion memory when a viewer arrives after a long gap.
 */
export function createHubStatusTracker(deps: HubStatusDeps) {
  const now = deps.now ?? Date.now;
  let previousRunning: Map<string, RailActivityItem> | null = null;
  let completed = new Map<string, RailCompletedEntry>();
  let sessionsById: Map<string, SessionInfo> | null = null;
  let nextLookupAt = -Infinity;
  let expiry = Infinity;
  let viewers = 0;
  let lastViewerLeftAt = -Infinity;
  let queue: Promise<unknown> = Promise.resolve();
  const kept = new Map<string, { value: unknown }>();
  const lastReported = new Map<string, number>();
  let stale = false;

  function report(name: string, error: unknown) {
    stale = true;
    if (now() - (lastReported.get(name) ?? -Infinity) < RETRY_MS) return;
    lastReported.set(name, now());
    deps.onError?.(name, error);
  }
  function input<T>(name: string, read: () => T): T {
    try {
      const value = read();
      kept.set(name, { value });
      return value;
    } catch (error) {
      const good = kept.get(name);
      if (!good) throw error;
      report(name, error);
      return good.value as T;
    }
  }
  const runningIds = () => input("runningSessionIds", deps.runningSessionIds) ?? [];

  async function compute(): Promise<HubMachineSummary> {
    stale = false;
    // A catalog entry is a folder: its cwd is its root.
    const workspaces: ProjectWorkspace[] = input("catalogProjects", deps.catalogProjects).map((project) => ({
      id: project.projectRoot, projectRoot: project.projectRoot, cwd: project.projectRoot, label: project.label, sessionId: null, lastActive: 0,
    }));
    const unknown = () => runningIds().some((id) => !sessionsById?.has(id));
    if (unknown() && now() >= nextLookupAt) {
      try {
        sessionsById = new Map((await deps.listSessions()).map((session) => [session.id, session]));
        nextLookupAt = now() + SESSION_LOOKUP_THROTTLE_MS;
      } catch (error) {
        // Keep the previous map and look again soon, not on every update. Without any map a
        // running session cannot be placed, and sending that would show it as idle.
        nextLookupAt = now() + RETRY_MS;
        report("sessions", error);
        if (!sessionsById) throw error;
      }
    }
    // Read after the lookup: what it waited for may have changed.
    const archivedRoots = input("archivedRoots", deps.archivedRoots);
    const runningSessionIds = runningIds();
    const time = now();
    const result = computeRailActivity({
      terminals: input("terminals", deps.terminals) ?? [], runningSessionIds, codexRuntimes: input("codexRuntimes", deps.codexRuntimes) ?? [],
      claudeRuntimes: input("claudeRuntimes", deps.claudeRuntimes) ?? [], notifications: input("notifications", deps.notifications) ?? [],
      sessionsById: sessionsById ?? new Map(), previousRunning, completed, now: time,
    });
    previousRunning = result.running;
    completed = result.completed;
    expiry = result.nextExpiry;
    // A running session whose project is still unknown gets another lookup once the throttle lapses.
    if (runningSessionIds.some((id) => !sessionsById?.has(id))) expiry = Math.min(expiry, nextLookupAt);
    if (stale) expiry = Math.min(expiry, time + RETRY_MS);

    const activities = groupRailActivity(result.items, workspaces);
    const other = { working: 0, approval: 0 };
    for (const closed of groupClosedProjectActivity(result.items, workspaces, archivedRoots)) {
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
      other,
    };
  }

  return {
    /** Updates run one at a time: each reads its input after the lookup and builds on the one before. */
    update(): Promise<HubMachineSummary> {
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
      if (viewers === 0 && now() - lastViewerLeftAt > SESSION_LOOKUP_THROTTLE_MS) {
        previousRunning = null; completed = new Map(); kept.clear(); sessionsById = null; nextLookupAt = -Infinity;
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
    viewerCount(): number { return viewers; },
    /** Absolute time of the next change that needs no event (a completed window ends, a retry); Infinity when none. */
    nextExpiry(): number { return expiry; },
  };
}

export interface HubStatusLoopOptions {
  update(): Promise<HubMachineSummary>;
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
          const serialized = JSON.stringify(summary);
          if (serialized !== lastSent) { lastSent = serialized; options.send(summary); }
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
const STATUS_KINDS = new Set(["terminals", "codex_runtimes", "claude_runtimes", "notifications", "projects"]);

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
