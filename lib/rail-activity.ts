import type { TerminalSession } from "./agents/terminal";
import type { ProjectWorkspace } from "./project-workspaces";
import type { SessionInfo } from "./types";
import type { ActivityNotification, ClaudeRuntimeStatus, CodexRuntimeStatus, WorkspaceStatusSnapshot } from "./workspace-status-store";
import { runningSubAgents } from "./sub-agents";

/**
 * Per-item activity shown by the project rail. Everything here is derived from
 * the pushed workspace status snapshot plus two pieces of memory the rail keeps
 * between snapshots: what was running last time, and what finished recently.
 */
export type RailActivityState = "approval" | "failed" | "working" | "completed";
export type WorkspaceActivityState = RailActivityState | "idle";

interface RailActivityItemBase {
  /** Stable identity: `pi:<sessionId>`, `terminal:<terminalId>`, `codex:<threadId>`, `claude:<sessionId>`. */
  key: string;
  id: string;
  label: string;
  state: RailActivityState;
  /** Directory used to match the item to a project workspace. */
  cwd: string;
  /** Waiting for a prose reply, not a tool permission or a running runtime. */
  replyRequested?: string;
}

export type RailActivityItem =
  | (RailActivityItemBase & { kind: "pi"; session: SessionInfo })
  | (RailActivityItemBase & { kind: "terminal"; terminal: TerminalSession })
  | (RailActivityItemBase & { kind: "codex"; runtime: CodexRuntimeStatus })
  | (RailActivityItemBase & { kind: "claude"; runtime: ClaudeRuntimeStatus });

/** What opening an activity item or notification needs: the session, terminal, Codex or Claude chat and its directory. */
export type ActivityTarget =
  | { kind: "pi"; id: string; session: SessionInfo }
  | { kind: "terminal"; id: string; cwd: string }
  | { kind: "codex"; id: string; cwd: string }
  | { kind: "claude"; id: string; cwd: string; title?: string };

export function activityTarget(item: RailActivityItem): ActivityTarget {
  if (item.kind === "pi") return { kind: "pi", id: item.id, session: item.session };
  if (item.kind === "terminal") return { kind: "terminal", id: item.id, cwd: item.terminal.cwd };
  if (item.kind === "claude") return { kind: "claude", id: item.id, cwd: item.runtime.cwd, title: item.runtime.title ?? undefined };
  return { kind: "codex", id: item.id, cwd: item.runtime.cwd };
}

export interface RailCompletedEntry {
  until: number;
  item: RailActivityItem;
}

export interface WorkspaceActivity {
  state: WorkspaceActivityState;
  working: number;
  approval: number;
  failed: number;
  completed: number;
  items: RailActivityItem[];
}

/** How long a finished session/terminal/Codex run stays listed as completed. */
export const RECENTLY_COMPLETED_MS = 30_000;
/** How long an ended terminal keeps reporting completed/failed. */
export const ENDED_TERMINAL_MS = 5 * 60_000;

const STATE_PRIORITY: Record<RailActivityState, number> = { approval: 0, failed: 1, working: 2, completed: 3 };

export function terminalActivityLabel(terminal: Pick<TerminalSession, "title" | "provider">): string {
  // Same fallback the workspace tab uses, so the row and the tab it opens match.
  return terminal.title || (terminal.provider === "shell" ? "Terminal" : `${terminal.provider} terminal`);
}

export function sessionActivityLabel(session: Pick<SessionInfo, "id" | "name" | "firstMessage">): string {
  const name = session.name?.trim();
  if (name) return name;
  const first = session.firstMessage?.replace(/\s+/g, " ").trim();
  if (first) return first.length > 60 ? `${first.slice(0, 59)}…` : first;
  return session.id.slice(0, 8);
}

export function codexActivityLabel(threadId: string): string {
  return `Codex chat · ${threadId.slice(0, 8)}`;
}

export function claudeActivityLabel(runtime: Pick<ClaudeRuntimeStatus, "sessionId" | "title">): string {
  const title = runtime.title?.trim();
  if (title) return title.length > 60 ? `${title.slice(0, 59)}…` : title;
  return `Claude chat · ${runtime.sessionId.slice(0, 8)}`;
}

export interface RailActivityInput {
  terminals: TerminalSession[];
  runningSessionIds: string[];
  codexRuntimes: CodexRuntimeStatus[];
  claudeRuntimes?: ClaudeRuntimeStatus[];
  notifications?: ActivityNotification[];
  /** Sessions known from the last /api/sessions response. */
  sessionsById: ReadonlyMap<string, SessionInfo>;
  /** `running` from the previous computation; null before the first one. */
  previousRunning: ReadonlyMap<string, RailActivityItem> | null;
  /** `completed` from the previous computation. */
  completed: ReadonlyMap<string, RailCompletedEntry>;
  now: number;
}

export interface RailActivityResult {
  /** Items running right now, keyed by item key (feed back as `previousRunning`). */
  running: Map<string, RailActivityItem>;
  /** Recently completed items still inside their window (feed back as `completed`). */
  completed: Map<string, RailCompletedEntry>;
  /** Every non-idle item: running, ended terminals, and recently completed. */
  items: RailActivityItem[];
  /** Earliest moment an item leaves its window (Infinity when none will). */
  nextExpiry: number;
}

/** A running terminal that is not a Claude or Codex CLI waiting for the next message. */
export function terminalIsBusy(terminal: Pick<TerminalSession, "state" | "activity">): boolean {
  return terminal.state === "running" && terminal.activity !== "waiting";
}

/** Whether an agent may be changing files now. An open plain shell does not count: it stays "running" for days. */
export function agentsAreWorking(status: Pick<WorkspaceStatusSnapshot, "runningSessionIds" | "terminals" | "codexRuntimes" | "claudeRuntimes">): boolean {
  return Boolean(status.runningSessionIds?.length)
    || [...status.codexRuntimes ?? [], ...status.claudeRuntimes ?? []].some((runtime) => runtime.state === "running")
    || (status.terminals ?? []).some((terminal) => terminal.provider !== "shell" && terminalIsBusy(terminal));
}

export function computeRailActivity(input: RailActivityInput): RailActivityResult {
  const { terminals, runningSessionIds, codexRuntimes, claudeRuntimes = [], sessionsById, previousRunning, now } = input;
  const running = new Map<string, RailActivityItem>();
  for (const terminal of terminals) {
    // A Claude or Codex terminal waiting for the next message is idle, so a finished turn lists it as completed.
    if (!terminalIsBusy(terminal)) continue;
    const key = `terminal:${terminal.id}`;
    running.set(key, { key, kind: "terminal", id: terminal.id, label: terminalActivityLabel(terminal), state: terminal.activity === "approval" ? "approval" : "working", cwd: terminal.cwd, terminal });
  }
  for (const id of runningSessionIds) {
    // A session whose project is unknown cannot be placed on a workspace yet.
    const session = sessionsById.get(id);
    if (!session) continue;
    const key = `pi:${id}`;
    running.set(key, { key, kind: "pi", id, label: sessionActivityLabel(session), state: "working", cwd: session.projectRoot || session.cwd, session });
  }
  for (const runtime of codexRuntimes) {
    // Sub-agents can keep working after the turn that spawned them ended.
    if (runtime.state === "idle" && !runningSubAgents(runtime.agents)) continue;
    const key = `codex:${runtime.threadId}`;
    running.set(key, { key, kind: "codex", id: runtime.threadId, label: codexActivityLabel(runtime.threadId), state: runtime.state === "approval" ? "approval" : "working", cwd: runtime.cwd, runtime });
  }
  for (const runtime of claudeRuntimes) {
    if (runtime.state === "idle") continue;
    const key = `claude:${runtime.sessionId}`;
    running.set(key, { key, kind: "claude", id: runtime.sessionId, label: claudeActivityLabel(runtime), state: runtime.state === "approval" ? "approval" : "working", cwd: runtime.cwd, runtime });
  }

  const completed = new Map<string, RailCompletedEntry>();
  for (const [key, entry] of input.completed) if (entry.until > now && !running.has(key)) completed.set(key, entry);
  if (previousRunning) {
    for (const [key, item] of previousRunning) {
      if (running.has(key)) continue;
      // Prefer the latest record so the opener gets current data.
      const latest: RailActivityItem = item.kind === "terminal"
        ? { ...item, terminal: terminals.find((terminal) => terminal.id === item.id) ?? item.terminal }
        : item.kind === "codex"
          ? { ...item, runtime: codexRuntimes.find((runtime) => runtime.threadId === item.id) ?? item.runtime }
          : item.kind === "claude"
            ? { ...item, runtime: claudeRuntimes.find((runtime) => runtime.sessionId === item.id) ?? item.runtime }
            : item;
      completed.set(key, { until: now + RECENTLY_COMPLETED_MS, item: { ...latest, state: "completed" } });
    }
  }

  const items: RailActivityItem[] = [...running.values()];
  let nextExpiry = Infinity;
  // Terminals ended within the window report completed/failed from their exit
  // code. They supersede their own "recently completed" entry so a finished
  // terminal is listed once.
  const endedTerminalKeys = new Set<string>();
  for (const terminal of terminals) {
    if (terminal.state === "running" || !terminal.endedAt) continue;
    const endedAt = Date.parse(terminal.endedAt);
    if (now - endedAt > ENDED_TERMINAL_MS) continue;
    nextExpiry = Math.min(nextExpiry, endedAt + ENDED_TERMINAL_MS);
    const key = `terminal:${terminal.id}`;
    endedTerminalKeys.add(key);
    const failed = terminal.exitCode != null && terminal.exitCode !== 0;
    items.push({ key, kind: "terminal", id: terminal.id, label: terminalActivityLabel(terminal), state: failed ? "failed" : "completed", cwd: terminal.cwd, terminal });
  }
  for (const [key, entry] of completed) {
    nextExpiry = Math.min(nextExpiry, entry.until);
    if (!endedTerminalKeys.has(key)) items.push(entry.item);
  }
  // A read receipt does not answer a question. These hints outlive the short
  // completed window and also work for a browser opened after the turn ended.
  const waiting = new Set<string>();
  for (const notification of input.notifications ?? []) {
    if (notification.kind !== "pi" || !notification.replyPending) continue;
    const key = `pi:${notification.targetId}`;
    if (running.has(key) || waiting.has(key)) continue;
    waiting.add(key);
    const session = sessionsById.get(notification.targetId) ?? {
      id: notification.targetId, path: notification.path ?? "", cwd: notification.cwd,
      projectRoot: notification.projectRoot, name: notification.title, firstMessage: notification.title,
      messageCount: 0, created: "", modified: new Date(notification.createdAt).toISOString(),
    };
    const index = items.findIndex((item) => item.key === key);
    if (index !== -1) items.splice(index, 1);
    items.push({ key, kind: "pi", id: session.id, label: sessionActivityLabel(session), state: "approval",
      cwd: session.projectRoot || session.cwd, session, replyRequested: notification.detail || "The last reply asks for your input." });
  }
  return { running, completed, items, nextExpiry };
}

/** The project-root value carried by an item's underlying record, when known. */
function itemProjectRoot(item: RailActivityItem): string | undefined {
  if (item.kind === "terminal") return item.terminal.projectRoot;
  if (item.kind === "codex") return item.runtime.projectRoot;
  if (item.kind === "claude") return item.runtime.projectRoot;
  return item.session.projectRoot;
}

/** The workspace whose cwd or project root the item belongs to. */
function itemWorkspace(item: RailActivityItem, workspaces: ProjectWorkspace[]): ProjectWorkspace | undefined {
  const root = itemProjectRoot(item);
  return workspaces.find((candidate) =>
    item.cwd === candidate.cwd ||
    item.cwd === candidate.projectRoot ||
    (root != null && root === candidate.projectRoot));
}

const idleActivity = (): WorkspaceActivity => ({ state: "idle", working: 0, approval: 0, failed: 0, completed: 0, items: [] });

/** Counts the items and sorts them most urgent first. */
function summarizeActivity(activity: WorkspaceActivity): void {
  for (const item of activity.items) activity[item.state] += 1;
  activity.items.sort((a, b) => STATE_PRIORITY[a.state] - STATE_PRIORITY[b.state]);
  activity.state = activity.approval ? "approval" : activity.failed ? "failed" : activity.working ? "working" : activity.completed ? "completed" : "idle";
}

/** Groups items onto the workspace whose cwd or project root they belong to. */
export function groupRailActivity(items: RailActivityItem[], workspaces: ProjectWorkspace[]): Record<string, WorkspaceActivity> {
  const activities: Record<string, WorkspaceActivity> = {};
  for (const workspace of workspaces) activities[workspace.id] = idleActivity();
  for (const item of items) {
    const workspace = itemWorkspace(item, workspaces);
    if (workspace) activities[workspace.id].items.push(item);
  }
  for (const activity of Object.values(activities)) summarizeActivity(activity);
  return activities;
}

/** Activity of a project that is not open in the rail. */
export interface ClosedProjectActivity {
  /** The project root (the item's folder when it has none); the project reopens there. */
  root: string;
  activity: WorkspaceActivity;
}

/**
 * The items of projects not open in the rail, one entry per project, most
 * urgent first. Archived projects (`archivedRoots`) only show what still runs
 * or waits for approval, not what finished or failed.
 */
export function groupClosedProjectActivity(items: RailActivityItem[], workspaces: ProjectWorkspace[], archivedRoots: ReadonlySet<string> = new Set()): ClosedProjectActivity[] {
  const byRoot = new Map<string, ClosedProjectActivity>();
  for (const item of items) {
    if (itemWorkspace(item, workspaces)) continue;
    const root = itemProjectRoot(item) || item.cwd;
    if (archivedRoots.has(root) && item.state !== "working" && item.state !== "approval") continue;
    const entry = byRoot.get(root) ?? { root, activity: idleActivity() };
    entry.activity.items.push(item);
    byRoot.set(root, entry);
  }
  const projects = [...byRoot.values()];
  for (const project of projects) summarizeActivity(project.activity);
  const rank = (project: ClosedProjectActivity) => STATE_PRIORITY[project.activity.state as RailActivityState];
  return projects.sort((a, b) => rank(a) - rank(b) || a.root.localeCompare(b.root));
}
