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
  let lastUpdateAt = -Infinity;

  return {
    async update(): Promise<HubMachineSummary> {
      const input = deps.status();
      const runningSessionIds = input.runningSessionIds ?? [];
      // After a gap longer than the completed window, what ran before is stale: it would only invent completions.
      if (now() - lastUpdateAt > SESSION_LOOKUP_THROTTLE_MS) { previousRunning = null; completed = new Map(); }
      if (runningSessionIds.some((id) => !sessionsById.has(id)) && now() - fetchedAt >= SESSION_LOOKUP_THROTTLE_MS) {
        fetchedAt = now();
        try { sessionsById = new Map((await deps.listSessions()).map((session) => [session.id, session])); } catch { /* status is best effort */ }
      }
      const time = now();
      lastUpdateAt = time;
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

      // A catalog entry is a folder: its cwd is its root.
      const workspaces: ProjectWorkspace[] = deps.catalogProjects().map((project) => ({
        id: project.projectRoot, projectRoot: project.projectRoot, cwd: project.projectRoot, label: project.label, sessionId: null, lastActive: 0,
      }));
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
    },
    /** Absolute time of the next change that needs no event (a completed window ends, a lookup retry); Infinity when none. */
    nextExpiry(): number { return expiry; },
  };
}
