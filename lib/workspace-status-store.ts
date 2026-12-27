import type { TerminalSession, TerminalStats } from "./agents/terminal";
import type { RuntimeSubAgent } from "./sub-agents";
import { readServerMemory, type ServerMemoryStatus } from "./server-memory";

export interface TaskProgress {
  stopToken?: string;
  startedAt: number;
  updatedAt: number;
  activity: string;
  title?: string;
  question?: string;
}

export interface CodexRuntimeStatus {
  progress?: TaskProgress;
  threadId: string;
  cwd: string;
  owner?: string;
  state: "idle" | "running" | "approval";
  connected?: boolean;
  /** The settings the chat last ran with; missing from older servers. */
  settings?: { model: string | null; reasoningEffort: string | null; serviceTier: string | null; approvalPolicy: string } | null;
  projectRoot?: string;
  /** Sub-agents the chat spawned: running first, then recently finished; missing from older servers. */
  agents?: RuntimeSubAgent[];
}

/** A Claude Chat process (server/agents/claude-chat-runtime.cjs). */
export interface ClaudeRuntimeStatus {
  backgroundCount?: number;
  mainEnded?: boolean;
  progress?: TaskProgress;
  sessionId: string;
  cwd: string;
  title?: string | null;
  owner?: "chat";
  state: "idle" | "running" | "approval";
  connected?: boolean;
  /** The model alias the process was launched with; null = default. */
  model?: string | null;
  permissionMode?: string | null;
  projectRoot?: string;
}

/** One entry of the server's activity notification log (server/notifications.cjs). */
export interface ActivityNotification {
  elapsedMs?: number;
  editFiles?: string[];
  id: string;
  kind: "codex" | "claude" | "pi" | "terminal";
  event: "completed" | "failed" | "approval";
  /** Codex thread id, Claude session id, Pi session id or terminal id. */
  targetId: string;
  cwd: string;
  /** Main checkout of a worktree cwd. */
  projectRoot?: string;
  title: string;
  detail?: string;
  /** A final prose reply explicitly asks for input; independent of its read receipt. */
  replyPending?: boolean;
  source?: "dev-task";
  /** Pi session file. */
  path?: string;
  createdAt: number;
  read: boolean;
}

export interface WorkspaceStatusSnapshot {
  /** null until the first message of that kind arrives */
  runningSessionIds: string[] | null;
  terminals: TerminalSession[] | null;
  terminalLimits: TerminalStats["limits"] | null;
  codexRuntimes: CodexRuntimeStatus[] | null;
  claudeRuntimes: ClaudeRuntimeStatus[] | null;
  /** Newest first. */
  notifications: ActivityNotification[] | null;
  unreadNotifications: number;
  /** Server files changed on disk since the server loaded them; it needs a restart to run them. */
  serverCodeChanged: string[] | null;
  restart?: { boot: string; enabled: boolean; waiting: boolean; busy: number; terminals: number; seconds: number | null; error?: boolean;
    interrupted: { kind: string; id: string; token: string; at: number; activity: string }[] };
  serverMemory: ServerMemoryStatus | null;
  taskSchedulesRevision: string | null;
  /** Moves when a Bot, its work or its memory changed. */
  botsRevision: string | null;
}

export interface WorkspaceStatusStore {
  getSnapshot(): WorkspaceStatusSnapshot;
  subscribe(listener: () => void): () => void;
  /** Apply an SSE message; ignores unknown types. */
  apply(message: unknown): void;
  /** Replace the terminals of one canonical cwd (from GET /api/terminals). */
  replaceTerminalsForCwd(cwd: string, terminals: TerminalSession[], limits: TerminalStats["limits"] | null): void;
  /** Optimistic local edit of one cwd's terminals; the next pushed snapshot wins. */
  updateTerminalsForCwd(cwd: string, update: (terminals: TerminalSession[]) => TerminalSession[]): void;
}

const EMPTY_SNAPSHOT: WorkspaceStatusSnapshot = {
  runningSessionIds: null,
  terminals: null,
  terminalLimits: null,
  codexRuntimes: null,
  claudeRuntimes: null,
  notifications: null,
  unreadNotifications: 0,
  serverCodeChanged: null,
  serverMemory: null,
  taskSchedulesRevision: null,
  botsRevision: null,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function createWorkspaceStatusStore(): WorkspaceStatusStore {
  let snapshot: WorkspaceStatusSnapshot = EMPTY_SNAPSHOT;
  const listeners = new Set<() => void>();

  function notify(next: WorkspaceStatusSnapshot): void {
    snapshot = next;
    for (const listener of listeners) listener();
  }

  return {
    getSnapshot(): WorkspaceStatusSnapshot {
      return snapshot;
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    apply(message: unknown): void {
      if (!isRecord(message) || typeof message.type !== "string") return;
      switch (message.type) {
        case "server_memory": {
          const memory = readServerMemory(message.memory);
          if (memory) notify({ ...snapshot, serverMemory: memory });
          return;
        }
        case "running": {
          if (!Array.isArray(message.runningSessionIds)) return;
          notify({ ...snapshot, runningSessionIds: message.runningSessionIds as string[] });
          return;
        }
        case "terminals": {
          if (!Array.isArray(message.terminals)) return;
          const limits = (message.limits ?? null) as TerminalStats["limits"] | null;
          notify({ ...snapshot, terminals: message.terminals as TerminalSession[], terminalLimits: limits });
          return;
        }
        case "codex_runtimes": {
          if (!Array.isArray(message.runtimes)) return;
          notify({ ...snapshot, codexRuntimes: message.runtimes as CodexRuntimeStatus[] });
          return;
        }
        case "claude_runtimes": {
          if (!Array.isArray(message.runtimes)) return;
          notify({ ...snapshot, claudeRuntimes: message.runtimes as ClaudeRuntimeStatus[] });
          return;
        }
        case "notifications": {
          if (!Array.isArray(message.notifications)) return;
          const unread = typeof message.unread === "number" ? message.unread : 0;
          notify({ ...snapshot, notifications: message.notifications as ActivityNotification[], unreadNotifications: unread });
          return;
        }
        case "server_code": {
          if (!Array.isArray(message.changed)) return;
          const status = message.restart as WorkspaceStatusSnapshot["restart"];
          const restart = typeof status?.boot === "string" && Array.isArray(status.interrupted) ? status : undefined;
          notify({ ...snapshot, serverCodeChanged: message.changed as string[], restart });
          return;
        }
        case "task_schedules": {
          if (typeof message.revision === "string" && message.revision.length < 100 && message.revision !== snapshot.taskSchedulesRevision) notify({ ...snapshot, taskSchedulesRevision: message.revision });
          return;
        }
        case "bots": {
          if (typeof message.revision === "string" && message.revision.length < 100 && message.revision !== snapshot.botsRevision) notify({ ...snapshot, botsRevision: message.revision });
          return;
        }
        default:
          return;
      }
    },

    replaceTerminalsForCwd(cwd: string, terminals: TerminalSession[], limits: TerminalStats["limits"] | null): void {
      const others = (snapshot.terminals ?? []).filter((terminal) => terminal.cwd !== cwd);
      notify({
        ...snapshot,
        terminals: [...others, ...terminals],
        terminalLimits: limits ?? snapshot.terminalLimits,
      });
    },

    updateTerminalsForCwd(cwd: string, update: (terminals: TerminalSession[]) => TerminalSession[]): void {
      const current = snapshot.terminals ?? [];
      const forCwd = current.filter((terminal) => terminal.cwd === cwd);
      const others = current.filter((terminal) => terminal.cwd !== cwd);
      notify({ ...snapshot, terminals: [...others, ...update(forCwd)] });
    },
  };
}

export function terminalsForCwd(snapshot: WorkspaceStatusSnapshot, cwd: string): TerminalSession[] {
  return (snapshot.terminals ?? []).filter((terminal) => terminal.cwd === cwd);
}

export function terminalStatsForCwd(snapshot: WorkspaceStatusSnapshot, cwd: string): TerminalStats | null {
  if (snapshot.terminals === null) return null;
  const workspaceTerminals = terminalsForCwd(snapshot, cwd);
  const globalTerminals = snapshot.terminals;
  const sum = (terminals: TerminalSession[]): { running: number; records: number; bufferBytes: number } => ({
    running: terminals.filter((terminal) => terminal.state === "running").length,
    records: terminals.length,
    bufferBytes: terminals.reduce((total, terminal) => total + (terminal.bufferBytes ?? 0), 0),
  });
  return {
    workspace: sum(workspaceTerminals),
    global: sum(globalTerminals),
    limits: snapshot.terminalLimits ?? { running: 0, records: 0 },
  };
}
