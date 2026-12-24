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

type StatusInput = Pick<RailActivityInput, "terminals" | "runningSessionIds" | "codexRuntimes" | "claudeRuntimes" | "notifications">;

export interface HubStatusDeps {
  status(): StatusInput;
  listSessions(): Promise<SessionInfo[]>;
  catalogProjects(): { projectRoot: string; label: string }[];
  archivedRoots(): ReadonlySet<string>;
  machine(): { name: string; version: string };
  now?(): number;
}

/**
 * The rail's activity rules (lib/rail-activity.ts) applied on the machine, one
 * count per catalog project. It keeps what the rail keeps between snapshots
 * (what ran before, what finished recently), so one tracker serves every
 * connection of a process. Only counts and project names leave it: no session
 * titles, ids or message text.
 */
export function createHubStatusTracker(deps: HubStatusDeps) {
  const now = deps.now ?? Date.now;
  let previousRunning: Map<string, RailActivityItem> | null = null;
  let completed = new Map<string, RailCompletedEntry>();
  let sessionsById = new Map<string, SessionInfo>();
  let fetchedAt = -Infinity;
  let expiry = Infinity;
  let viewers = 0;
  let lastViewerLeftAt = -Infinity;
  let queue: Promise<unknown> = Promise.resolve();

  async function compute(): Promise<HubMachineSummary> {
    // A catalog entry is a folder: its cwd is its root. Read first: a failure leaves the memory untouched.
    const workspaces: ProjectWorkspace[] = deps.catalogProjects().map((project) => ({
      id: project.projectRoot, projectRoot: project.projectRoot, cwd: project.projectRoot, label: project.label, sessionId: null, lastActive: 0,
    }));
    const unknown = () => (deps.status().runningSessionIds ?? []).some((id) => !sessionsById.has(id));
    if (unknown() && now() - fetchedAt >= SESSION_LOOKUP_THROTTLE_MS) {
      fetchedAt = now();
      try { sessionsById = new Map((await deps.listSessions()).map((session) => [session.id, session])); } catch { /* status is best effort */ }
    }
    // Read after the lookup: what it waited for may have changed.
    const input = deps.status();
    const runningSessionIds = input.runningSessionIds ?? [];
    const time = now();
    const result = computeRailActivity({
      terminals: input.terminals ?? [], runningSessionIds, codexRuntimes: input.codexRuntimes ?? [],
      claudeRuntimes: input.claudeRuntimes ?? [], notifications: input.notifications ?? [],
      sessionsById, previousRunning, completed, now: time,
    });
    previousRunning = result.running;
    completed = result.completed;
    expiry = result.nextExpiry;
    // A running session whose project is still unknown gets another lookup once the throttle lapses.
    if (runningSessionIds.some((id) => !sessionsById.has(id))) expiry = Math.min(expiry, fetchedAt + SESSION_LOOKUP_THROTTLE_MS);

    const activities = groupRailActivity(result.items, workspaces);
    const other = { working: 0, approval: 0 };
    for (const closed of groupClosedProjectActivity(result.items, workspaces, deps.archivedRoots())) {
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
     * A hub connection starts. What ran before is dropped only when the first
     * viewer arrives after a gap longer than the completed window with nobody
     * connected (it would only invent completions). Returns the disconnect function.
     */
    connect(): () => void {
      if (viewers === 0 && now() - lastViewerLeftAt > SESSION_LOOKUP_THROTTLE_MS) { previousRunning = null; completed = new Map(); }
      viewers += 1;
      let left = false;
      return () => {
        if (left) return;
        left = true;
        viewers -= 1;
        if (viewers === 0) lastViewerLeftAt = now();
      };
    },
    /** Absolute time of the next change that needs no event (a completed window ends, a lookup retry); Infinity when none. */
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
  const retryMs = options.retryMs ?? 5_000;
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
