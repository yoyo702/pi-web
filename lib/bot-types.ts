// Bots: a standing Pi chat with its own role, memory and folder that hands work out to sessions in the
// user's projects and is woken with their results. Client-safe types and labels.
import type { WorkspaceActivity, WorkspaceActivityState } from "./rail-activity";

export type BotAccess = "read" | "write";
export type BotEngine = "pi" | "claude" | "codex";
export const BOT_ENGINES: readonly BotEngine[] = ["pi", "claude", "codex"];
export const BOT_ENGINE_LABELS: Record<BotEngine, string> = { pi: "Pi", claude: "Claude", codex: "Codex" };

/** Something a project needs running for tests across projects, such as its API server. */
export interface BotServiceConfig {
  name: string;
  command: string;
  /** Answers once the service is ready; without it, the service counts as ready while its process runs. */
  url?: string;
}

/** A project the Bot may start work in. */
export interface BotGrant {
  projectRoot: string;
  label: string;
  access: BotAccess;
  /** Write work gets a Git worktree of its own (default); false works in the project folder itself. */
  worktree: boolean;
  /** Commands the server runs after write work, such as the type check and the tests. */
  checks?: string[];
  services?: BotServiceConfig[];
}

export interface BotModel { provider: string; modelId: string }

/** When a Bot starts by itself (server/task-schedule-time.cjs). */
export type BotTiming = { timeZone: string } & (
  | { kind: "once"; at: string } | { kind: "interval"; minutes: number } | { kind: "daily"; time: string } | { kind: "weekly"; time: string; weekday: number });
export interface BotSchedule { id: string; title: string; prompt: string; timing: BotTiming; enabled: boolean; nextAt: string | null; lastAt?: string; lastError?: string }

export interface BotLimits {
  /** Work sessions running at once; the others wait in line. */
  maxConcurrent: number;
  /** Reports that may wake a chat in a row without a message from the user. */
  maxRounds: number;
  /** Minutes one run of a work session may take. */
  maxMinutes: number;
  /** Minutes without any activity after which the Bot is told. */
  quietMinutes: number;
}

export interface Bot {
  version: 1;
  id: string;
  name: string;
  description: string;
  paused: boolean;
  grants: BotGrant[];
  limits: BotLimits;
  /** Engine of new work unless the Bot picks another. */
  engine: BotEngine;
  /** Claude and Codex: ask the user before commands, or run them (Codex stays in its sandbox). */
  approvals: "ask" | "auto";
  /** Model of new Pi sessions; null uses the model of the chat that hands the work out. */
  workerModel: BotModel | null;
  schedules: BotSchedule[];
  createdAt: number;
  updatedAt: number;
  revision: number;
}

export type BotWorkStatus = "queued" | "running" | "waiting_user" | "checking" | "done" | "failed" | "stopped" | "interrupted";
export const BOT_WORK_ENDED: ReadonlySet<BotWorkStatus> = new Set(["done", "failed", "stopped", "interrupted"]);
export const BOT_WORK_LABELS: Record<BotWorkStatus, string> = {
  queued: "Queued", running: "Running", waiting_user: "Needs you", checking: "Checking", done: "Done", failed: "Failed", stopped: "Stopped", interrupted: "Interrupted",
};

export interface BotWorktree {
  path: string;
  branch: string;
  /** Branch the work was cut from and is merged back into. */
  base: string;
  baseSha: string;
  repoRoot: string;
}

export interface BotWorkChange { files: number; added: number; removed: number }
/** What a session waits for. Only permissions can be answered from the Bot's card; a question needs its chat. */
export interface BotAsk { id: string; text: string; answerable: boolean }
export interface BotCheck { command: string; ok: boolean; seconds: number; /** End of the output of a failed one. */ output?: string }

export interface BotWork {
  id: string;
  botId: string;
  /** The Bot's chat that handed it out; its report goes back there. */
  chatId: string;
  title: string;
  prompt: string;
  projectRoot: string;
  projectLabel: string;
  access: BotAccess;
  engine: BotEngine;
  /** Work that goes on in a session the user already had. */
  adopted?: true;
  /** The user allowed this project for this work only. */
  once?: true;
  /** Work to finish first; this one fails when that one does not end done. */
  after?: string;
  /** Pi: provider and model. Claude and Codex: `modelId` alone, empty for their default. */
  model?: BotModel & { thinkingLevel?: string };
  status: BotWorkStatus;
  /** Folder the session works in; set when it starts. */
  cwd: string | null;
  worktree?: BotWorktree;
  sessionId: string | null;
  ask?: BotAsk;
  /** Messages for its session, sent when the running turn ends or its turn in line comes. */
  inbox?: string[];
  /** Final reply of the latest run, bounded. */
  result?: string;
  error?: string;
  change?: BotWorkChange;
  checks?: BotCheck[];
  /** How often failed checks were sent back to the session without the Bot. */
  checkRounds?: number;
  /** What the change looked like when checks last failed: an unchanged one is not sent back again. */
  checkedState?: string;
  delivery?: { state: "merged" | "discarded"; at: number; commitSha?: string };
  /** Running, but silent since then. */
  quietSince?: number;
  /** Waits for a usage limit to reset. */
  resumeAt?: number;
  limitWaits?: number;
  /** The chat still has to hear of the latest outcome. */
  reportPending?: true;
  createdAt: number;
  startedAt: number | null;
  /** Start of the current run, for the time limit. */
  runAt?: number;
  endedAt: number | null;
}

export type BotServiceState = "starting" | "ready" | "external" | "failed" | "exited";
export interface BotServiceView { id: string; botId: string; projectRoot: string; projectLabel: string; name: string; state: BotServiceState; url?: string; /** The work whose folder it runs in. */ workId?: string; startedAt: number }

export interface BotMemory { id: string; title: string; body: string; updatedAt: number }

/** A Bot as GET /api/bots lists it. */
export interface BotView extends Bot {
  /** Folder of the Bot's chats. */
  workspace: string;
  role: string;
  memories: BotMemory[];
  /** Newest first. */
  works: BotWork[];
  services?: BotServiceView[];
  /** Chats with outcomes kept back: after the user's Stop, or at the limit of reports in a row. */
  heldReports?: Record<string, "stopped" | "limit">;
}

export const BOT_LIMITS = {
  name: 60, description: 200, role: 20_000, grants: 50, concurrentMax: 10, roundsMax: 200, minutesMax: 24 * 60, checks: 8, services: 6, command: 500, schedules: 20,
  workTitle: 120, prompt: 20_000, result: 16_000, works: 200,
  memories: 100, memoryTitle: 120, memoryBody: 8_000,
} as const;
export const DEFAULT_BOT_LIMITS: BotLimits = { maxConcurrent: 3, maxRounds: 20, maxMinutes: 120, quietMinutes: 15 };

/** Whether the work left a change of its own that waits for a merge or a discard. */
export function botWorkDeliverable(work: BotWork): boolean {
  return BOT_WORK_ENDED.has(work.status) && !!work.worktree && !work.delivery;
}

/** A change to merge or discard; work that ended without one asks for nothing. */
export const botWorkToDecide = (work: BotWork): boolean => botWorkDeliverable(work) && !!work.change?.files;

/** The folder of a Bot's chats, told by its path alone (bot-store.ts names it). It is never one of the projects. */
export const isBotWorkspace = (path: string): boolean => /[\\/]bots[\\/][a-z0-9-]+-[0-9a-f]{6}[\\/]workspace$/.test(path);

/** What a Bot is doing, for lists: what waits for the user comes first. `chats` is the activity of its own chats. */
export function botStatus(bot: Pick<BotView, "paused" | "works" | "description" | "grants">, chats?: Pick<WorkspaceActivity, "working" | "approval" | "failed">): { state: WorkspaceActivityState; text: string; waiting: number; running: number } {
  const count = (test: (work: BotWork) => boolean) => bot.works.filter(test).length;
  const waiting = count((work) => work.status === "waiting_user") + (chats?.approval ?? 0);
  const running = count((work) => work.status === "running" || work.status === "checking"), queued = count((work) => work.status === "queued"), decide = count(botWorkToDecide);
  const counts = [bot.paused && "Paused", waiting && `${waiting} need${waiting === 1 ? "s" : ""} you`, running && `${running} running`, queued && `${queued} queued`, decide && `${decide} to merge`].filter(Boolean).join(" · ");
  return {
    waiting, running: running + (chats?.working ?? 0),
    state: waiting ? "approval" : running || chats?.working ? "working" : chats?.failed ? "failed" : decide ? "completed" : "idle",
    text: counts || (chats?.working ? "Working" : chats?.failed ? "Last reply failed" : "")
      || bot.description || (bot.grants.length ? `${bot.grants.length} project${bot.grants.length === 1 ? "" : "s"}` : "No projects yet"),
  };
}

const SENT_LABELS: Record<string, string> = { "Bot 回报": "Results", "Bot 派活": "Task from a Bot", "Bot 检查": "Check failed", "定时": "Scheduled" };
/** A message the server sent for a Bot: it arrives as a user message, but is not the user's. `lines` say what it is about. */
export function botMessage(text: string): { label: string; lines: string[] } | null {
  const [, kind, first] = /^【(Bot 回报|Bot 派活|Bot 检查|定时)】([^\n]*)/.exec(text) ?? [];
  if (!kind) return null;
  const works = kind === "Bot 回报" ? [...text.matchAll(/^## \[w-[0-9a-f]+\] (.+)$/gm)].map((match) => match[1]) : [];
  return { label: SENT_LABELS[kind], lines: works.length ? works : [first.trim()] };
}
