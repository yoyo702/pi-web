// Bots: a standing Pi chat with its own role, memory and folder that hands work out to sessions in the
// user's projects and is woken with their results. Client-safe types and labels.
import english from "@/server/locales/en.json";
import { formatMessage } from "@/lib/ui-messages";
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

/** Another machine of the Hub that this one is connected to; `id` is the Hub's. */
export interface BotMachine { id: string; name: string; /** Only for the pages: work for it waits, or cannot be reached. */ offline?: true }
export type BotMachineState = "online" | "offline" | "too_old";
export interface BotMachineView extends BotMachine { state: BotMachineState; projects: { projectRoot: string; label: string }[] }

/** A project the Bot may start work in. */
// Remote paths only identify a project together with the stable Hub machine id.
export const memoryProject = ({machine,projectRoot}: Pick<BotGrant,"machine"|"projectRoot">) =>
  machine ? "hub:" + encodeURIComponent(machine.id) + ":" + projectRoot : projectRoot;
export interface BotGrant {
  /** Where it is when not on the Bot's own machine; `projectRoot` is a path there. */
  machine?: BotMachine;
  projectRoot: string;
  label: string;
  access: BotAccess;
  /** Write work gets a Git worktree of its own (default); false works in the project folder itself. */
  worktree: boolean;
  /** Commands the server runs after write work, such as the type check and the tests. */
  checks?: string[];
  /** Absent means a person decides. Only applies to new isolated write tasks. */
  autoMerge?: "checks" | "review";
  /** Issued by the owner server for one uninterrupted grant and check policy. */
  autoMergeRevision?: string;
  services?: BotServiceConfig[];
}

/** Claude and Codex models have no provider: it is empty. */
export interface BotModel { provider: string; modelId: string }
export interface BotModelMapping { from: string; to: string; model?: string; target?: string }
export interface BotModelMappings { revision: number; rules: BotModelMapping[] }

/** One hop only. A specific model takes precedence over a provider alias. */
export function mappedBotModel(rules: BotModelMapping[], source: BotModel): BotModel | undefined {
  const match = rules.find(r => r.from === source.provider && r.model === source.modelId)
    ?? rules.find(r => r.from === source.provider && !r.model);
  return match && { provider: match.to, modelId: match.target ?? source.modelId };
}

/** An agent, its model and how hard it thinks; null and "" are the agent's own default. */
export interface BotAgent { engine: BotEngine; model: BotModel | null; effort: string }

/** A kind of work and who does it, so that a review can run on another agent or model than the code. */
export interface BotWorker extends BotAgent {
  id: string;
  name: string;
  /** When the Bot picks it. */
  use: string;
  /** Absent inherits this work type. Null explicitly selects the destination's Pi default. */
  machineModels?: { machineId: string; model: BotModel | null; viaBot?: true }[];
}
export const DEFAULT_BOT_WORKERS: readonly BotWorker[] = [
  { id: "code", name: "写代码", use: "改代码、修问题、补测试，以及没有更合适的类型时", engine: "pi", model: null, effort: "" },
  { id: "docs", name: "写文档", use: "写或更新文档、说明和更新日志", engine: "pi", model: null, effort: "" },
  { id: "review", name: "代码审查", use: "只读审查改动，找出问题和缺少的测试", engine: "pi", model: null, effort: "" },
];

/** When a Bot starts by itself (server/task-schedule-time.cjs). */
export type BotTiming = { timeZone: string } & (
  | { kind: "once"; at: string } | { kind: "interval"; minutes: number } | { kind: "daily"; time: string } | { kind: "weekly"; time: string; weekday: number });
export type BotScheduleRun = {
  revision?:number; key: string; schedule: string; title: string; plannedAt: string; at: number; engine: BotEngine;
  state: "starting" | "started" | "failed" | "skipped" | "uncertain"; session?: string; error?: string; retryOf?: string;
};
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
  /** Ask the owner to inspect unfinished work even when it is still emitting events. */
  reviewMinutes: number;
}

/** One or two characters on a colour. */
export interface BotAvatar { text: string; color: string }
export const BOT_COLORS = ["#e8703a", "#3b82f6", "#10a37f", "#8b5cf6", "#e11d74", "#d99a06", "#0891b2", "#64748b"] as const;
/** When the user's devices hear of a Bot: something waits for them, or a job is done. Failures always do. */
export interface BotNotify { waiting: boolean; done: boolean }

export type BotSkillLink = {name:string; id:string; version:string; description:string; source?:string; previous?:Omit<BotSkillLink,"previous">};
export type PortableSkill = {id:string; source:string; name:string; version:string};
export interface Bot {
  group?: string; pinned?: boolean;
  /** Kept out of sight, like an archived chat, until the user talks to it again. Never pinned at the same time. */
  archived?: boolean;
  skills?: string[];
  /** Source bindings for explicit choices. Unbound legacy names require a unique match. */
  skillRefs?: { name: string; id: string }[];
  /** Private installations, separate from the allow list and agent-writable files. */
  skillLinks?: BotSkillLink[];
  importKey?: string;
  importedReferences?: string[];
  remoteSkills?: {machine:string; id:string; version:string}[];
  skillPackages?: { name: string; id: string; source?: string }[];
  mcp?: string[];
  trustedMcp?: {key:string; version:string}[];
  disabledTools?: string[];
  version: 1;
  id: string;
  name: string;
  /** `@handle` in any chat hands something to it. Unique, lower case. */
  handle: string;
  avatar: BotAvatar;
  description: string;
  paused: boolean;
  grants: BotGrant[];
  limits: BotLimits;
  /** Never empty; the first is the default. */
  workers: BotWorker[];
  /** Claude and Codex: ask the user before commands, or run them (Codex stays in its sandbox). */
  approvals: "ask" | "auto";
  /** What the Bot's own new chats and scheduled runs start with; each chat can switch. */
  agent: BotAgent;
  notify: BotNotify;
  schedules: BotSchedule[];
  scheduleRuns?: BotScheduleRun[];
  createdAt: number;
  updatedAt: number;
  revision: number;
  /** Stands in for a Bot of another machine whose work runs here (lib/bot-guests.ts). No list shows it. */
  guest?: { botId: string; machine: BotMachine };
}

export type BotWorkStatus = "queued" | "running" | "waiting_user" | "checking" | "done" | "failed" | "stopped" | "interrupted";
export const BOT_WORK_ENDED: ReadonlySet<BotWorkStatus> = new Set(["done", "failed", "stopped", "interrupted"]);
/** Tools with which Claude asks the user, which only a person at the chat could answer: work is refused them. */
export const ASKING_TOOLS: ReadonlySet<string> = new Set(["AskUserQuestion", "ExitPlanMode"]);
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
  /** Files that got conflict markers when the newest of its base was brought in. */
  conflicts?: string[];
  /** Files copied into it for tests that the project does not have in Git; they are never merged. */
  local?: string[];
}

export interface BotReview { baseCurrent?: boolean; version: string; change: BotWorkChange; checksCurrent: boolean; stagedOnly: boolean; stagedFiles?: string[]; /** Why it cannot be merged as it is; it can still be discarded. */ blocked?: string }
export interface BotWorkChange { files: number; added: number; removed: number }
/** What a session waits for. Only permissions can be answered from the Bot's card; a question needs its chat. */
export interface BotAsk { question?: boolean; id: string; text: string; answerable: boolean }
export interface BotCheck { command: string; ok: boolean; seconds: number; /** End of the output of a failed one. */ output?: string }

export interface BotWork {
  /** Owner-only settings, never taken from a remote task snapshot. */
  autoMerge?: BotGrant["autoMerge"];
  mergeAuthorization?: { chatId: string; engine: BotEngine; revision: string };
  /** All overlapping reviews of the same writer belong to one round. */
  reviewRound?: string;
  mergeHeld?: true;
  autoMerged?: true;
  /** Snapshot observed before an independent read-only review started. */
  reviewOfVersion?: string;
  privateChat?: boolean;
  takeover?: "waiting" | "user";
  retryOf?: string;
  /** On the owning Bot only. A later run of the same session is visible again. */
  archivedRun?: number;
  /** Only the failure with this completion time was acknowledged. */
  seenFailureAt?: number;
  /** Bounded file fingerprints of the last version sent back for changes. */
  reviewedFiles?: string[];
  reviewedTree?: string;
  goal?: string;
  pausedAt?: number;
  previousSessions?: { id: string; engine: BotEngine }[];
  /** View only, while the main chat is processing this failure. */
  triaging?: true;
  /** View only, when this specific check is in flight. */
  inspecting?: true;
  rules?: string;
  requestedSkills?: PortableSkill[];
  missingSkills?: string[];
  id: string;
  botId: string;
  /** It runs there, and this entry follows what that machine tells (bot-work.ts). */
  machine?: BotMachine;
  /** That machine has it. Until then it waits here. */
  dispatched?: true;
  /** When that machine told the latest, by its own clock: older news is ignored. */
  syncedAt?: number;
  /** Stopped here while that machine could not be reached: it hears of it once it is back. */
  stopWanted?: true;
  /** The Bot's chat that handed it out; its report goes back there. */
  chatId: string;
  /** Agent of that chat; Pi when absent. */
  chatEngine?: BotEngine;
  title: string;
  prompt: string;
  projectRoot: string;
  projectLabel: string;
  access: BotAccess;
  engine: BotEngine;
  /** Name of its kind of work. */
  worker?: string;
  /** Work that goes on in a session the user already had. */
  adopted?: true;
  /** The user allowed this project for this work only. */
  once?: true;
  onceWorktree?: boolean;
  /** Explicit direct-write checkout, distinct from a non-Git fallback. */
  inPlace?: true;
  /** Local to the receiving machine. Never copied back in work news. */
  guestGrant?: BotGrant;
  /** An independent session in this Bot's own fixed folder. */
  workspace?: true;
  /** Work to finish first; this one fails when that one does not end done. */
  after?: string | string[];
  /** Read work that looks at the change of this one: it runs in its folder. */
  of?: string;
  /** Pi: provider and model. Claude and Codex: `modelId` alone, empty for their default. */
  model?: BotModel & { thinkingLevel?: string };
  modelSource?: "chat" | "worker" | "machine" | "override" | "relay" | "mapping";
  mappedFrom?: BotModel;
  preflight?: "checking" | "passed" | "failed";
  /** Only written at dispatch. Guest snapshots cannot create or change this permission. */
  relayWorkerId?: string;
  relayUsage?: { calls: number; tokens: number };
  /** How hard Claude or Codex think; Pi has it with its model. */
  effort?: string;
  status: BotWorkStatus;
  /** Folder the session works in; set when it starts. */
  cwd: string | null;
  worktree?: BotWorktree;
  sessionId: string | null;
  ask?: BotAsk;
  interruptedRequest?: "question" | "permission";
  backgroundAgents?: number;
  remoteServices?: BotServiceView[];
  /** Messages for its session, sent when the running turn ends or its turn in line comes. */
  inbox?: string[];
  /** Final reply of the latest run, bounded. */
  result?: string;
  error?: string;
  issue?: import("./bot-work-error").WorkIssue;
  change?: BotWorkChange;
  checks?: BotCheck[];
  /** Configured for the same run but skipped after an earlier command failed. */
  skippedChecks?: string[];
  /** How often failed checks were sent back to the session without the Bot. */
  checkRounds?: number;
  /** What the change looked like when checks last failed: an unchanged one is not sent back again. */
  checkedState?: string;
  /** Fingerprint before checks started, independent of the eventual completion time. */
  checksAtState?: string;
  /** Only the requesting machine owns the card. No runtime or approval is stored. */
  pendingDelivery?: {
    id: string; chatId: string; engine: BotEngine; createdAt: number; endedAt: number;
    delivery: BotDeliveryRequest;
  };
  deliveryNotice?: {
    id: string; action: BotDeliveryRequest["action"]; state: "merged" | "discarded" | "declined" | "failed";
    error?: string;
  };
  delivery?: { state: "merged" | "discarded"; at: number; commitSha?: string; retained?: true; missing?: true };
  /** Running, but silent since then. */
  quietSince?: number;
  /** Waits for a usage limit to reset. */
  resumeAt?: number;
  limitWaits?: number;
  /** The chat still has to hear of the latest outcome. */
  reportPending?: true;
  /** Incoming text follows a task across chat changes. */
  incomingSource?: true;
  /** Same provenance marker on older ledgers. */
  memoryRequiresReview?: true;
  memoryRetry?: {key:string;attempts:number;at:number};
  createdAt: number;
  startedAt: number | null;
  /** Start of the current run, for the time limit; moved on by the time it waited for the user. */
  runAt?: number;
  /** Optional estimate from the delegating agent. Never extends a configured limit. */
  expectedMinutes?: number;
  /** Coordinator clock for a dispatch, across turns and check retries. Never copied from peers. */
  watchFrom?: number;
  watchPausedAt?: number;
  /** Only allow-listed tool metadata. Never include arguments or output. */
  recentTools?: BotToolStep[];
  assessment?: { at: number; text: string };
  retrospective?: { at: number; text: string };
  inspection?: { at: number; count: number; elapsedMinutes: number; interval: number; reason: "silent" | "late"; scheduledMinutes?: number; correctionRequested?: true; followUpMinutes?: number; turn?: number };
  /** Waits for the user since then. */
  askedAt?: number;
  endedAt: number | null;
}

/** What the machine that runs a piece of work tells the one of its Bot, all of it each time. */
/** Bind a control to the observed turn and permission request, including across Hub retries. */
export function controlStamp(w: BotWork) {
  return JSON.stringify([w.id,w.status,w.sessionId,w.engine,w.runAt,w.endedAt,w.pausedAt,w.ask?.id]);
}
export const BOT_WORK_NEWS = ["status", "preflight", "pausedAt", "recentTools", "runAt", "engine", "model", "effort", "previousSessions", "missingSkills", "cwd", "worktree", "sessionId", "ask", "interruptedRequest", "backgroundAgents", "remoteServices", "result", "error", "issue", "change", "checks", "checksAtState", "skippedChecks", "checkRounds", "delivery", "quietSince", "resumeAt", "startedAt", "endedAt"] as const satisfies readonly (keyof BotWork)[];
export type BotWorkNews = Pick<BotWork, "id" | typeof BOT_WORK_NEWS[number]> & { at: number };

export type BotServiceState = "starting" | "ready" | "external" | "failed" | "exited";
export interface BotServiceView { id: string; botId: string; projectRoot: string; projectLabel: string; name: string; state: BotServiceState; url?: string; /** The work whose folder it runs in. */ workId?: string; startedAt: number }

/** A question of a Bot's Claude or Codex chat to the user; Pi asks in a dialog of its own. */
export interface BotDeliveryRequest {
  workId: string;
  action: "merge" | "discard";
  manual?: boolean;
  manualReason?: "mergeHeld" | "mergePermission" | "mergeOldNode" | "mergeBaseMoved" | "mergeUnchecked" | "mergePreview";
  version: string;
  summary?: string;
  verify?: string;
}
export interface InterruptedBotRequest {
  id: string;
  chatId: string;
  engine: BotEngine;
  createdAt: number;
  subject: string;
  kind: import("./bot-approval").BotApproval["kind"] | BotDeliveryRequest["action"];
}
export interface BotQuestion { approval?: import("./bot-approval").BotApproval; delivery?: BotDeliveryRequest; id: string; chatId: string; engine: BotEngine; question: string; detail: string; options: string[]; createdAt: number }

/** Where something was handed to a Bot. */
export interface BotHandoffSource { engine: BotEngine; sessionId: string; cwd: string; title: string }
/** Something the user gave a Bot from another chat with `@handle`; the result goes back there. */
export interface BotTopic {
  id: string; title: string; summary: string; from: BotHandoffSource;
  chat?: { id: string; engine: BotEngine };
}
export interface BotHandoff {
  parentId?: string;
  originBot?: string;
  goal?: string;
  delegatedBy?: string;
  trail?: string[];
  remote?: { machine: BotMachine; handle: string; recipient?:string; revision?:number; state?: string };
  id: string;
  botId: string;
  from: BotHandoffSource;
  text: string;
  /** The Bot's chat that does it. */
  chatId: string | null;
  engine: BotEngine;
  status: "running" | "done" | "failed";
  /** The Bot's last reply once nothing it handed out is left. */
  result?: string;
  error?: string;
  /** Cleared away in the chat it came from. */
  dismissed?: true;
  createdAt: number;
  endedAt: number | null;
}

/** A chat of a Bot, on any agent. */
export interface BotChat { engine: BotEngine; id: string; title: string; updatedAt: string; state: "running" | "waiting" | "idle" }

export type MemorySource = { session: string; engine?: BotEngine; workId?: string };
export interface BotMemoryCheck {
  state: "verified" | "stale";
  at: number;
  evidence: string;
  session: string;
  engine: BotEngine;
}
export interface BotMemory {
  check?: BotMemoryCheck;
  checkUnavailable?: boolean;
  id: string; title: string; body: string; updatedAt: number;
  summary?: string; createdAt?: number; source?: MemorySource;
}

export function usableMemory(note: BotMemory) {
  return !note.checkUnavailable && note.check?.state !== "stale";
}

/** Recomputed from current revisions on every read, including after restart or manual edits. */
export function memoryHealth(notes: BotMemory[]) {
  const stale = notes.filter(n => n.check?.state === "stale").length;
  const verified = notes.filter(n => n.check?.state === "verified").length;
  const unchecked = notes.length - stale - verified;
  const available = Math.max(0, BOT_LIMITS.memories - notes.length);
  const state = notes.some(n => n.checkUnavailable) ? "unavailable" : available ? "open" :
    stale ? "review" : unchecked ? "check" : "blocked";
  return { state, available, verified, unchecked, stale };
}

/** A Bot as GET /api/bots lists it. */
export interface BotView extends Bot {
  topics?: BotTopic[];
  /** Folder of the Bot's chats. */
  workspace: string;
  role: string;
  memories: BotMemory[];
  interruptedRequests?: InterruptedBotRequest[];
  memoryChanges?: {key:string; session:string; title:string; action:"save"|"delete"; pending:boolean; candidate?:boolean; at?:number}[];
  /** Newest first. */
  works: BotWork[];
  services?: BotServiceView[];
  /** What its chats ask the user. */
  questions?: BotQuestion[];
  handoffs?: BotHandoff[];
  /** Chats with outcomes kept back: after the user's Stop, or at the limit of reports in a row. */
  heldReports?: Record<string, "stopped" | "limit">;
}

export const BOT_LIMITS = {
  name: 60, handle: 30, description: 200, role: 20_000, grants: 50, concurrentMax: 10, roundsMax: 200, minutesMax: 24 * 60, checks: 8, services: 6, workers: 12, workerName: 40, workerUse: 200, command: 500, schedules: 20,
  workTitle: 120, prompt: 20_000, result: 16_000, works: 200,
  memories: 300, memoryReviewsPerSession: 3, memoryTitle: 120, memoryBody: 8_000,
} as const;
export const DEFAULT_BOT_LIMITS: BotLimits = { maxConcurrent: 3, maxRounds: 20, maxMinutes: 120, quietMinutes: 15, reviewMinutes: 30 };

/** Its id is another one when it was removed from the Hub and added again. */
export const sameMachine = (left?: BotMachine, right?: BotMachine): boolean => left?.id === right?.id;
export const sameGrant = (left: Pick<BotGrant, "machine" | "projectRoot">, right: Pick<BotGrant, "machine" | "projectRoot">): boolean => left.projectRoot === right.projectRoot && sameMachine(left.machine, right.machine);
/** What a project is called wherever projects of several machines meet. */
export const grantName = ({ machine, label }: Pick<BotGrant, "machine" | "label">): string => machine ? `${machine.name}/${label}` : label;

/** Whether the work left a change of its own that waits for a merge or a discard. */
export function botWorkDeliverable(work: BotWork): boolean {
  return BOT_WORK_ENDED.has(work.status) && !!work.worktree && !work.delivery;
}

export function workDependencies(work: Pick<BotWork, "after">): string[] {
  return Array.isArray(work.after) ? work.after : work.after ? [work.after] : [];
}

/** A change to merge or discard; work that ended without one asks for nothing. */
export const botWorkToDecide = (work: BotWork): boolean => botWorkDeliverable(work) && !!work.change?.files;

export const botWorkFailed = (work: BotWork) => work.status === "failed" || work.status === "interrupted";
export const canArchiveWork = (work: BotWork) => botWorkFailed(work) && work.endedAt != null && !botWorkDeliverable(work);
export const archivedFailure = (work: BotWork) => canArchiveWork(work) && work.archivedRun === work.endedAt;

/** Delivery requests already count as waiting for the user. */
export function botPendingMerges(bot: Pick<BotView, "works" | "questions">) {
  const requested = new Set(bot.questions?.map(q => q.delivery?.workId));
  return bot.works.filter(work => !work.triaging && botWorkToDecide(work) && !requested.has(work.id)).length;
}

/** The folder of a Bot's chats, told by its path alone (bot-store.ts names it). It is never one of the projects. */
export const isBotWorkspace = (path: string): boolean => /[\\/]bots[\\/][a-z0-9-]+-[0-9a-f]{6}[\\/]workspace$/.test(path);

/** The Bot a folder of chats belongs to, also before the list of Bots is there. */
export const botIdOfWorkspace = (path: string): string | null => isBotWorkspace(path) ? path.split(/[\\/]/).at(-2)! : null;

/** The same set for the Tasks panel, the Bot count and the inline chat list. */
export type BotToolStep = { name: string; state: "running" | "ok" | "failed" | "ended"; at: number };

/** The coordinator and both task surfaces must agree across turns and permission waits. */
export function progressSchedule(work: BotWork, limits: BotLimits) {
  const from = work.watchFrom ?? work.runAt ?? work.startedAt;
  const check = work.inspection;
  const scheduledMinutes = check?.scheduledMinutes ?? (check?.reason === "silent" ? undefined : check?.elapsedMinutes);
  const interval = Math.min(limits.reviewMinutes ?? DEFAULT_BOT_LIMITS.reviewMinutes,
    Math.max(1, Math.floor(limits.maxMinutes / 2)), scheduledMinutes == null ? work.expectedMinutes ?? Infinity : Infinity);
  const dueMinutes = Math.min((scheduledMinutes ?? 0) + interval, check?.followUpMinutes ?? Infinity);
  return { from, interval, scheduledMinutes, due: from == null ? null : from + dueMinutes * 60_000 };
}

export const botWorkRunning = (work: BotWork) => work.status === "running" || work.status === "checking";

/** What a Bot is doing, for lists: what waits for the user comes first. `chats` is the activity of its own chats. */
type SummaryLabels = typeof english.tasks.summary;
export type BotSummary = [keyof SummaryLabels, number][];
export function botSummaryText(parts: BotSummary, labels: SummaryLabels) {
  return parts.filter(([key]) => Object.hasOwn(labels,key)).map(([key,count])=>formatMessage(labels[key],{count})).join(" · ");
}
export function botStatus(bot: Pick<BotView, "paused" | "works" | "description" | "grants" | "questions">, chats?: Pick<WorkspaceActivity, "working" | "approval" | "failed">, labels = english.tasks.summary): { state: WorkspaceActivityState; text: string; waiting: number; running: number; onlyRunning: boolean; parts: BotSummary } {
  const count = (test: (work: BotWork) => boolean) => bot.works.filter(test).length;
  const waiting = count((work) => work.status === "waiting_user") + (bot.questions?.length ?? 0) + (chats?.approval ?? 0);
  const running = count(botWorkRunning), paused = count(w => !!w.pausedAt), queued = count((work) => work.status === "queued" && !work.pausedAt), decide = botPendingMerges(bot);
  const parts: BotSummary = [];
  if (bot.paused) parts.push(["paused",0]);
  if (waiting) parts.push([waiting === 1 ? "needsYou" : "needYou",waiting]);
  if (running) parts.push(["running",running]);
  if (paused) parts.push(["pausedCount",paused]);
  if (queued) parts.push(["queued",queued]);
  if (decide) parts.push(["merge",decide]);
  if (!parts.length) {
    if (chats?.working) parts.push(["working",0]);
    else if (chats?.failed) parts.push(["failed",0]);
    else if (!bot.description) parts.push([!bot.grants.length ? "empty" : bot.grants.length === 1 ? "project" : "projects",bot.grants.length]);
  }
  return {
    waiting, running: running + (chats?.working ?? 0),
    onlyRunning: running > 0 && !waiting && !queued && !paused && !decide && !bot.paused,
    state: waiting ? "approval" : running || chats?.working ? "working" : chats?.failed ? "failed" : decide ? "completed" : "idle",
    parts, text: botSummaryText(parts,labels) || bot.description || "",
  };
}

const BOT_SENT = /^【(Bot 回报|Bot 派活|Bot 消息|Bot 检查|定时|交办)】([^\n]*)/;
export const isBotMessage = (text: string) => BOT_SENT.test(text);
const SENT_LABELS: Record<string, string> = { "Bot 回报": "Results", "Bot 派活": "Task from a Bot", "Bot 消息": "Message from a Bot", "Bot 检查": "Check failed", "定时": "Scheduled", "交办": "Handed over" };
/** A message the server sent for a Bot: it arrives as a user message, but is not the user's. `lines` say what it is about. */
export function botMessage(text: string, labels = english.tasks): { label: string; lines: string[] } | null {
  const [, kind, first] = BOT_SENT.exec(text) ?? [];
  if (!kind) return null;
  const works = kind === "Bot 回报" ? [...text.matchAll(/^## \[w-[0-9a-f]+\] (.+)$/gm)].map((match) => match[1]) : [];
  if (kind === "Bot 回报" && first.startsWith("请核查未交付的任务")) {
    const lines = works.map(line => line
      .replace(/ · (?:进行中|正在跑检查) · 已执行 (\d+) 分钟，达到第 \d+ 次核查时间（间隔 \d+ 分钟）$/, (_, minutes) =>
        " · " + formatMessage(labels.late, { minutes }))
      .replace(/ · (?:进行中|正在跑检查) · (\d+) 分钟没有动静$/, (_, minutes) =>
        " · " + formatMessage(labels.inactive, { minutes })));
    return { label: labels.inspection, lines };
  }
  return { label: SENT_LABELS[kind], lines: works.length ? works : [first.trim()] };
}

export const BOT_HANDLE = /^[a-z0-9][a-z0-9_-]{0,29}$/;
/** `@handle the rest`, when the message starts with the handle of one of these Bots. */
export function parseBotMention<T extends Pick<Bot, "handle">>(text: string, bots: readonly T[]): { bot: T; text: string } | null {
  const [, handle, rest] = /^\s*@([A-Za-z0-9][\w-]*)(?:\s+([\s\S]*))?$/.exec(text) ?? [];
  const bot = handle && bots.find((item) => item.handle === handle.toLowerCase());
  return bot ? { bot, text: rest?.trim() ?? "" } : null;
}
