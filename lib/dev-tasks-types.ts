import { taskStatusMessage } from "./task-status-message";
// Shared types for the dev-tasks core (server/dev-tasks/*.cjs), the /api/development-tasks
// responses and the Pi chat prompts. Keep field names identical to the core's normalize functions.
// v1 task types are copied here so lib/development-tasks.ts can be deleted.
import type { ProductStatusId } from "./product-status";

export type DevTaskThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
/** finalReviewer (phase 4): the whole-task final review; null follows the main chat (the strongest model is suggested, never chosen automatically). */
export const DEV_TASK_ROLES = ["author", "reviewer", "implementer", "codeReviewer", "finalReviewer"] as const;
export type DevTaskRole = typeof DEV_TASK_ROLES[number];
/** `null` means "the main chat's current model". */
export interface DevTaskRoleModel { provider: string; model: string; thinkingLevel: DevTaskThinkingLevel }
export type DevTaskRoles = Record<DevTaskRole, DevTaskRoleModel | null>;
export const DEV_TASK_THINKING_LEVELS: readonly DevTaskThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export const DEV_TASK_ROLE_LABELS: Record<DevTaskRole, string> = { author: "Plan author", reviewer: "Plan review", implementer: "Implementation", codeReviewer: "Code review", finalReviewer: "Final review" };

/**
 * Same rule as server/dev-tasks/config.cjs `sameModelWarning`: a `null` role resolves to `main`
 * (the chat's current model, or null when unknown, in which case only explicit roles are compared).
 */
export function devTaskSameModelWarning(roles: Partial<DevTaskRoles> | null | undefined, main: DevTaskRoleModel | null): string | null {
  const pick = (role: DevTaskRole) => roles?.[role] || main;
  const a = pick("author"), b = pick("reviewer");
  if (!a || !b) return null;
  return a.provider === b.provider && a.model === b.model && a.thinkingLevel === b.thinkingLevel
    ? "The author and reviewer share a model and reasoning level. Their assessments may be less independent." : null;
}

/** A task budget (config.cjs normalizeBudget): a positive limit, or null for none. */
export interface DevTaskBudget { maxCalls: number | null; maxCost: number | null }
export const DEV_TASK_DEFAULT_BUDGET: DevTaskBudget = { maxCalls: 300, maxCost: null };
/** GET /api/development-tasks?config=1. autoAdvance/budget: defaults copied into each task at confirmation. */
export interface DevTaskConfig { roles: DevTaskRoles; autoAdvance: boolean; budget: DevTaskBudget; /** false: the project never set a budget (pipeline tasks then get one sized from their plan). */ budgetSet?: boolean; version: string }

export interface DevTaskMainSession { engine: "pi"; id: string }
export type DevTaskDoor = "one-way" | "two-way";
export type DevTaskTestKind = "unit" | "api" | "browser";
export type DevTaskSize = "small" | "full";
export type DevTaskStatus = "planned" | "in_progress" | "blocked" | "review" | "completed";
/** v2 task statuses (tasks.cjs TASK_STATUSES): also cancelled by the user or reverted as a whole. */
export type DevTaskV2Status = DevTaskStatus | "cancelled" | "reverted";
/** Mirrors tasks.cjs SPEC_STATUSES. The pipeline writes all but in_progress/completed, which phase-1 tasks keep. */
export const DEV_TASK_SPEC_STATUSES = [
  "pending", "preparing", "ready", "writing_tests", "test_review", "implementing", "reviewing", "fixing", "ready_to_merge",
  "awaiting_approval", "merging", "merged", "conflict", "blocked", "interrupted", "review_failed", "rejected", "in_progress", "completed", "dropped", "cancelled",
] as const;
export type DevTaskSpecStatus = typeof DEV_TASK_SPEC_STATUSES[number];
export const DEV_TASK_SPEC_STATUS_LABELS: Record<DevTaskSpecStatus, string> = {
  pending: "Pending", preparing: "Preparing", ready: "Ready", writing_tests: "Awaiting tests", test_review: "Test review", implementing: "Implementing",
  reviewing: "Reviewing", fixing: "Fixing", ready_to_merge: "Ready to merge", awaiting_approval: "Awaiting review", merging: "Merging", merged: "Merged",
  conflict: "Conflict", blocked: "Blocked", interrupted: "Interrupted", review_failed: "Review failed", rejected: "Rejected", in_progress: "In progress", completed: "Completed",
  dropped: "Removed", cancelled: "Cancelled",
};
/** The status label, with the fix round while fixing (修复中（第 n 轮）). */
export function devTaskSpecStatusLabel(spec: Pick<TaskSpec, "status" | "fixRounds">): string {
  const label = DEV_TASK_SPEC_STATUS_LABELS[spec.status] ?? DEV_TASK_SPEC_STATUS_LABELS.pending;
  return spec.status === "fixing" && spec.fixRounds ? `${label} (round ${spec.fixRounds})` : label;
}
/** Semantic product status of a spec status (lib/product-status.ts ids). */
export function devTaskSpecProductStatus(status: DevTaskSpecStatus): ProductStatusId {
  if (status === "pending" || status === "ready" || status === "ready_to_merge" || status === "dropped" || status === "cancelled") return "idle";
  if (status === "completed" || status === "merged") return "completed";
  if (status === "awaiting_approval") return "approval";
  if (DEV_TASK_SPEC_ATTENTION.has(status)) return "failed";
  return "running";
}
/** The latest code review's two axes, e.g. "Spec✓ 规范✗"; null before the first review. */
export function devTaskReviewAxes(spec: Pick<TaskSpec, "reviews">): string | null {
  const latest = spec.reviews?.at(-1);
  if (!latest) return null;
  const mark = (axis: string) => axis === "pass" ? "✓" : axis === "fail" ? "✗" : "?";
  return `Spec${mark(latest.specAxis)} Standards${mark(latest.standardsAxis)}`;
}
/** Spec statuses that wait for the user (shown as needing attention). */
export const DEV_TASK_SPEC_ATTENTION: ReadonlySet<DevTaskSpecStatus> = new Set(["awaiting_approval", "conflict", "blocked", "interrupted", "review_failed", "rejected"]);

export type DraftState = "aligning" | "planning" | "reviewing" | "awaiting_confirmation" | "confirmed" | "abandoned";
export interface DraftRecord {
  schemaVersion: 1;
  id: string;
  title: string;
  state: DraftState;
  mainSession: DevTaskMainSession;
  roles: DevTaskRoles;
  /** A revision draft ("改需求"): the task it revises; confirming it updates that task in place. */
  revisionOf?: string;
  /** "hands-off": the person chose, after the alignment, to leave the rest to the agents (see lib/dev-tasks-autonomy.ts). */
  autonomy?: "hands-off";
  taskId?: string;
  /** sha256 of plan.json / review.json, pinned when the draft awaits confirmation. */
  planVersion?: string;
  reviewVersion?: string;
  createdAt: string;
  updatedAt: string;
  version: string;
}

// ---- plan.json (written by the author agent) ----
export interface PlanTestCase { id: string; acceptance: number; given: string; when: string; then: string; kind: DevTaskTestKind; file: string }
export interface PlanSpec {
  id: string;
  title: string;
  position: string;
  goal: string;
  scope: string;
  acceptance: string[];
  steps: string[];
  files: { path: string; action: "create" | "modify" | "test" }[];
  interfaces: { consumes: string[]; produces: string[] };
  constraints: string[];
  reviewFocus: string[];
  /** Files the sub-agents get inlined in their brief (bounded): conventions, interfaces, examples. */
  context?: { path: string; reason: string }[];
  door: DevTaskDoor;
  doorReason: string;
  dependsOn: string[];
  testCases: PlanTestCase[];
}
export interface Plan {
  schemaVersion: 1;
  size: DevTaskSize;
  specs: PlanSpec[];
  conflicts: { path: string; specIds: string[]; note: string }[];
  /**
   * Full tasks with docs get a synthetic `docs` sub-spec at confirmation. Paths are relative to the
   * repository top level, never under dev-tasks/. `door` counts only outside AGENTS.md and docs/.
   */
  docs: { path: string; change: string; action?: "create" | "modify"; door?: DevTaskDoor }[];
  /** Optional on plans written before phase 2; copied into the task at confirmation. */
  checks?: PlanChecks;
}
/** Commands the pipeline runs (drafts.cjs validatePlan). `test` may contain `{files}`. */
export interface PlanChecks {
  install?: string;
  baseline: string[];
  test: string;
  postMerge: string[];
  /** 60–3600; the pipeline defaults to 15 minutes. */
  timeoutSeconds?: number;
  /**
   * false: never link the main checkout's node_modules into spec worktrees (install instead).
   * Next.js projects are never linked either; without `install` their preparation is blocked.
   */
  linkDependencies?: boolean;
}

// ---- review.json ----
export type ReviewSeverity = "critical" | "important" | "minor";
export interface ReviewIssue { id: string; severity: ReviewSeverity; target: "plan" | "tests"; specId?: string; text: string }
export interface ReviewVerdict { issueId: string; resolved: boolean }
export interface ReviewReply { issueId: string; action: "changed" | "rebutted"; note: string }
export interface ReviewRound { round: number; at: string; verdicts: ReviewVerdict[]; issues: ReviewIssue[]; replies: ReviewReply[] }
export interface Review { schemaVersion: 1; rounds: ReviewRound[] }
/** Unresolved critical/important issues the user must rule on before confirming. */
export interface Dispute { id: string; severity: Exclude<ReviewSeverity, "minor">; text: string; lastReply?: { action: "changed" | "rebutted"; note: string } }

/** GET /api/development-tasks?draftId= */
export interface DraftDetail {
  draft: DraftRecord;
  plan: Plan | null;
  planVersion: string | null;
  errors: string[];
  review: Review;
  disputes: Dispute[];
  /** draft.md: the decisions the chat has aligned with the user so far (null until it wrote any). */
  alignment?: string | null;
  /** How confirming would carry the task out: the spec pipeline, or the main agent in the main workspace (lib/dev-tasks-target.ts). */
  target?: { mode: "pipeline" | "main" | "detached"; branch?: string; reason?: string; repositories?: string[] };
}
/** dev_task_plan_ready result. */
export interface PlanReadyResult { draft: DraftRecord; errors: string[]; disputes: Dispute[] }

// ---- v1 tasks ----
export type DevelopmentTaskStatus = "planned" | "in_progress" | "blocked" | "review" | "completed";
export type DevelopmentTaskEngine = "pi" | "claude" | "codex";
export interface DevelopmentTaskSession { engine: DevelopmentTaskEngine; id: string }
export interface DevelopmentTaskStep { id: string; text: string; status: "pending" | "in_progress" | "completed" }
export interface DevelopmentTask {
  schemaVersion: 1;
  id: string;
  title: string;
  status: DevelopmentTaskStatus;
  nextAction: string;
  checklist: { id: string; text: string; done: boolean }[];
  steps?: DevelopmentTaskStep[];
  sessions: DevelopmentTaskSession[];
  createdAt: string;
  updatedAt: string;
}
export interface DevelopmentTaskRecord extends DevelopmentTask {
  version: string;
  /** Read from a `dev-notes/` folder that could not be migrated: shown read-only. */
  legacy?: boolean;
}

// ---- v2 tasks ----
export interface TaskV2Step { id: string; text: string; status: "pending" | "in_progress" | "completed" }
export interface TaskV2Checklist { id: string; text: string; done: boolean }
/**
 * code: an ordinary spec (older records load as code); docs: the documentation sub-spec appended at
 * confirmation for full tasks with plan.docs (no test gates); fix: a final-review fix spec.
 */
export type TaskSpecKind = "code" | "docs" | "fix";
export interface TaskSpec {
  id: string;
  kind?: TaskSpecKind;
  /** Docs specs: the documentation paths they may change (plan.docs). */
  files?: { path: string; action: "create" | "modify" }[];
  /** Plan `context`: repository files inlined into the implementer's and reviewers' briefs. */
  context?: { path: string; reason: string }[];
  title: string;
  door: DevTaskDoor;
  doorSetBy: "ai" | "user";
  dependsOn: string[];
  status: DevTaskSpecStatus;
  steps: TaskV2Step[];
  checklist: TaskV2Checklist[];
  testCases: PlanTestCase[];
  // Pipeline records (server-written; the core fills defaults when a phase-1 task loads).
  worktree?: { path: string; branch: string; baseSha: string } | null;
  /** At most 50 on load; new writes keep the newest 8 (the latest job of every phase always stays). */
  jobs?: TaskSpecJob[];
  /** redAt: when the red run was verified; only a test reviewer started after it can pass the gate. */
  testGate?: { redSha: string; redExit: number; redLog: string; redAt: string; reviewPassed: boolean } | null;
  /** The latest passing test run on the implementation; code reviews only review this commit. New work clears it. */
  green?: { sha: string; log: string; at: string } | null;
  /** At most 6 (the first review plus five fix rounds). */
  reviews?: TaskSpecReview[];
  fixRounds?: number;
  /** `note`: why a small spec kept its original commits. */
  merge?: { commitSha: string; hiddenRef: string; mergedAt: string; note?: string } | null;
  blockedReason?: string;
  /**
   * Set while `blocked` because tracked files changed during a check in the user's checkout: the
   * status whose check (red for writing_tests, green otherwise) may run again after the user looked.
   */
  blockedFrom?: "writing_tests" | "implementing" | "fixing";
  /** Set while `blocked` after three unusable review outputs: only the user's spec-reject (or a revision) lifts it. */
  blockedBy?: "unusable_reviews";
  /** The latest test review (its issues go to the next tests dispatch). */
  testReview?: TaskSpecIssueRecord & { passed: boolean; at: string };
  /** Small specs: the target HEAD they started from. */
  baseSha?: string;
  /**
   * Set while `interrupted`: the status it was interrupted in; only the matching step resumes it.
   * "merge_target" marks a fixing spec whose latest work was a merge_target run.
   */
  interruptedFrom?: "preparing" | "writing_tests" | "test_review" | "implementing" | "reviewing" | "fixing" | "merge_target" | "merging";
  /**
   * At most 50 on load, the newest 20 on write; exit is null when the command was stopped before exiting.
   * restored: tracked files the check changed that were put back; modified: changed and left as they are
   * (post-merge checks in the user's checkout).
   */
  checksLog?: { kind: string; file: string; exit: number | null; at: string; restored?: string[]; modified?: string[] }[];
}
export type TaskSpecJobPhase = "tests" | "implement" | "fix" | "merge_target" | "test_review" | "code_review" | "final_review";
export interface TaskSpecJob {
  /** finalReviewer/final_review: only the task's final review job (TaskFinalReview.job). */
  role: "implementer" | "codeReviewer" | "finalReviewer";
  phase: TaskSpecJobPhase;
  jobId: string;
  status: "running" | "completed" | "failed" | "cancelled" | "timed_out" | "interrupted";
  startedAt: string;
  endedAt?: string;
  /** Code reviews: the commit their diff package ends at. */
  headSha?: string;
}
export interface TaskSpecReviewIssue { id: string; severity: ReviewSeverity; text: string; file?: string; line?: number; specId?: string }
/**
 * A review's issues: in its own file (`issuesFile`, relative to the task folder; read through
 * `?review=<round>|tests`) with per-severity `counts`, or inline on records written before that.
 */
export interface TaskSpecIssueRecord {
  issues?: TaskSpecReviewIssue[];
  counts?: Record<ReviewSeverity, number>;
  issuesFile?: string;
  /** Issues dropped beyond 20 (least severe first). */
  issuesTruncated?: number;
}
export interface TaskSpecReview extends TaskSpecIssueRecord {
  round: number;
  jobId: string;
  /** The commit the reviewer saw; merges need the branch (small tasks: the target HEAD) to still end there. */
  reviewedSha?: string;
  specAxis: "pass" | "fail" | "unknown";
  standardsAxis: "pass" | "fail";
  at: string;
}
/** Number of issues a review reported (from its counts, or its inline list). */
export function devTaskIssueCount(record: TaskSpecIssueRecord): number {
  return record.counts ? record.counts.critical + record.counts.important + record.counts.minor : record.issues?.length ?? 0;
}
/** `sha`: an approval's reviewed commit. Phase 3 adds the task controls; "advance" is an autoAdvance toggle. */
export type TaskDecisionKind = "door" | "tests" | "ruling" | "confirm" | "approve" | "reject" | "pause" | "resume" | "cancel" | "revert" | "budget" | "revise" | "advance" | "fix-spec" | "accept" | "roles" | "autonomy" | "retry-review";
export interface TaskDecision { at: string; kind: TaskDecisionKind; specId?: string; detail: string; by: "user" | "agent"; sha?: string }
/** Why new work stopped: the user, the budget, or an open revision draft (`draftId`). */
export interface TaskPause {
  reason: "user" | "budget" | "revision"; draftId?: string;
  /** A revision pause: the pause it replaced, restored when the revision ends. */
  prior?: { reason: "user" | "budget"; at: string } | null;
  at: string;
}
export const DEV_TASK_USAGE_ROLES = ["main", "author", "reviewer", "implementer", "codeReviewer", "finalReviewer"] as const;
export type DevTaskUsageRole = typeof DEV_TASK_USAGE_ROLES[number];
/**
 * Assistant messages counted for the task (cost: provider-reported total, 0 when unknown). Stored in
 * dev-tasks/<taskId>/usage.json, outside task.json, so it never changes the task version; attached on read.
 */
export interface TaskUsage { calls: number; cost: number; byRole: Record<DevTaskUsageRole, { calls: number; cost: number }>; updatedAt?: string }
/** One ruling of the main agent (tool dev_task_ruling); append-only, at most DEV_TASK_MAX_RULINGS. Mirrors tasks.cjs. */
export interface TaskRuling { id: string; at: string; decision: string; reason: string; cost: string; specId?: string }
export const DEV_TASK_MAX_RULINGS = 100;
/** A whole-task revert: merge commits in revert order; a missing revertSha was not reverted (`empty`: the merge landed no commit, nothing to revert). */
export interface TaskRevert { commits: { specId: string; sha: string; revertSha?: string; empty?: true }[]; at: string; partial: boolean }
export type TaskFinalVerdict = "can_complete" | "cannot_complete" | "fix_then_complete";
/** One recorded final review round; its issues are in `issuesFile` (final-review/round-<n>.json). */
export interface TaskFinalReviewRound {
  round: number; verdict: TaskFinalVerdict;
  /** The target branch HEAD the reviewer saw: completion requires the target to still be there. */
  reviewedHead: string; jobId: string; counts: Record<ReviewSeverity, number>; issuesFile: string; issuesTruncated?: number; at: string;
}
/**
 * The whole-task final review (phase 4). A cycle (rounds numbered from `cycleStart`; a confirmed
 * revision starts a new one) allows one fix spec (`fixSpecId`) and blocks the task at its second
 * verdict that is not can_complete (`blockedReason`).
 */
export interface TaskFinalReview {
  cycleStart: number; rounds: TaskFinalReviewRound[]; job: TaskSpecJob | null; fixSpecId?: string;
  /** Set while the task is blocked by the final review (the source of truth, not task.status). */
  blockedReason?: string;
  /** The user accepted a blocked final review (accept-final-review) at this target HEAD; a later commit needs a new acceptance. */
  acceptedBy?: "user"; acceptedHead?: string;
}
export interface TaskV2 {
  schemaVersion: 2;
  id: string;
  title: string;
  status: DevTaskV2Status;
  /** tasks.cjs deriveStage(), written on every save (docs is reserved for a later phase). */
  stage: "implementation" | "review" | "merge" | "docs" | "done";
  mainSession: DevTaskMainSession;
  size: DevTaskSize;
  roles: DevTaskRoles;
  /** Locked at confirmation: the main chat cwd's branch and real path. Absent on phase-1 tasks. */
  targetBranch?: string;
  targetPath?: string;
  /** targetPath relative to its repository's top level ("" at the top); spec worktrees work in the same folder. */
  targetRelative?: string;
  /** Copied from the plan; absent on phase-1 tasks (preparation then asks the user). */
  checks?: PlanChecks;
  /** Task control (phase 3); older tasks load with autoAdvance true, the default budget and zero usage. */
  autoAdvance: boolean;
  /** "hands-off": the person pre-authorized the agents to approve one-way specs and complete the task themselves. */
  autonomy?: "hands-off";
  /** "main": the specs run one after another in the user's own workspace, no worktrees (the person's choice when confirming). */
  workspace?: "main";
  /** Set when the user archived this finished task: it leaves the default list (finished tasks only). */
  archivedAt?: string;
  paused: TaskPause | null;
  budget: DevTaskBudget;
  usage: TaskUsage;
  /** Set on read when usage.json could not be read (usage then shows zeros until the next count rewrites it). */
  usageWarning?: string;
  revert: TaskRevert | null;
  /** Pipeline tasks confirmed since phase 4: the final review that gates the user's completion. Absent on older tasks (no gate). */
  finalReview?: TaskFinalReview;
  /** The main agent's rulings (rulings.json, read-only view; outside the task version). Empty when none. */
  rulings: TaskRuling[];
  /** Set on read when rulings.json could not be read (shown empty until the next ruling rewrites it). */
  rulingsWarning?: string;
  /** summary.md differs from its generated template (tasks.cjs summaryWritten). Shown only; not a gate. */
  summaryWritten: boolean;
  /** Added by the task list (GET) only: why auto-advance silently waits on the user. */
  wakeStatus?: DevTaskWakeStatus;
  specs: TaskSpec[];
  decisions: TaskDecision[];
  createdAt: string;
  updatedAt: string;
}
export type TaskV2Record = TaskV2 & { version: string };
export type DevTaskRecord = DevelopmentTaskRecord | TaskV2Record;

/** GET /api/development-tasks?cwd= (core `list()`). v1 tasks and v2 tasks share `tasks`. */
export interface DevTaskList {
  cwd: string;
  directory: string;
  initialized: boolean;
  tasks: DevTaskRecord[];
  drafts: DraftRecord[];
  warnings: string[];
}

// ---- Stages ----
export const DEV_TASK_STAGES = ["aligning", "reviewing", "confirming", "implementation", "review", "merge", "docs", "done"] as const;
export type DevTaskStage = typeof DEV_TASK_STAGES[number];
export const DEV_TASK_STAGE_LABELS: Record<DevTaskStage, string> = {
  aligning: "Alignment", reviewing: "Plan review", confirming: "Confirmation", implementation: "Implementation", review: "Review", merge: "Merge", docs: "Docs", done: "Done",
};

// ---- Flow: the stages as the user walks through them, each with the role (model) that does the work ----
export type DevTaskFlowNodeId = "align" | "plan" | "plan-review" | "confirm" | "implement" | "code-review" | "merge" | "docs" | "final-review" | "done";
export interface DevTaskFlowNode {
  id: DevTaskFlowNodeId;
  label: string;
  /** The role whose model does this step; null when it is the user or the server. */
  role: DevTaskRole | null;
  /** Who does it when no model is involved (shown instead of a model chip). */
  who: string | null;
  state: "done" | "now" | "todo";
}
const FLOW: ReadonlyArray<Omit<DevTaskFlowNode, "state">> = [
  { id: "align", label: "Alignment", role: null, who: "You + main chat" },
  { id: "plan", label: "Plan", role: "author", who: null },
  { id: "plan-review", label: "Plan review", role: "reviewer", who: null },
  { id: "confirm", label: "Confirmation", role: null, who: "You" },
  { id: "implement", label: "Implementation", role: "implementer", who: null },
  { id: "code-review", label: "Code review", role: "codeReviewer", who: null },
  { id: "merge", label: "Merge", role: null, who: "Automatic" },
  { id: "docs", label: "Docs", role: null, who: "Same as implementation / review" },
  { id: "final-review", label: "Final review", role: "finalReviewer", who: null },
  { id: "done", label: "Done", role: null, who: "You" },
];
const IMPLEMENT_STATUSES = new Set<string>(["pending", "preparing", "ready", "writing_tests", "test_review", "implementing", "fixing", "rejected", "interrupted", "blocked", "in_progress"]);
const REVIEW_STATUSES = new Set<string>(["reviewing", "review_failed"]);
const MERGE_STATUSES = new Set<string>(["ready_to_merge", "awaiting_approval", "merging", "conflict"]);
type FlowRecord = (Pick<DraftRecord, "schemaVersion" | "state">) | (Pick<TaskV2Record, "schemaVersion" | "stage" | "specs"> & Partial<Pick<TaskV2Record, "finalReview">>);
/**
 * The flow for a draft or a v2 task, with where it stands now. Steps that can run side by side (several
 * sub-specs at different points) light up together, so "now" can mark more than one node.
 */
export function devTaskFlowNodes(record: FlowRecord): DevTaskFlowNode[] {
  let active: DevTaskFlowNodeId[];
  if (record.schemaVersion === 1) {
    active = record.state === "aligning" ? ["align"] : record.state === "planning" ? ["plan"]
      : record.state === "reviewing" ? ["plan-review"] : record.state === "awaiting_confirmation" ? ["confirm"] : [];
  } else if (record.stage === "done") {
    active = ["done"];
  } else if (record.stage === "docs") {
    active = ["docs"];
  } else if (record.stage === "review" || record.stage === "merge") {
    // Every code sub-spec has merged: the final review (or, while a fix sub-spec runs, the pipeline again).
    const open = record.specs.filter((spec) => spec.status !== "merged" && spec.status !== "dropped" && spec.status !== "cancelled" && spec.status !== "completed");
    active = open.length || record.stage === "merge" ? pipelineNodes(open) : ["final-review"];
  } else {
    active = pipelineNodes(record.specs.filter((spec) => spec.status !== "merged" && spec.status !== "dropped" && spec.status !== "cancelled" && spec.status !== "completed"));
  }
  const first = Math.min(...active.map((id) => FLOW.findIndex((node) => node.id === id)));
  const finished = active.length === 1 && active[0] === "done";
  return FLOW.map((node, index) => ({
    ...node,
    state: finished || index < first ? "done" : active.includes(node.id) ? "now" : "todo",
  }));
}
function pipelineNodes(open: Array<{ status: string }>): DevTaskFlowNodeId[] {
  const nodes = new Set<DevTaskFlowNodeId>();
  for (const spec of open) {
    if (IMPLEMENT_STATUSES.has(spec.status)) nodes.add("implement");
    else if (REVIEW_STATUSES.has(spec.status)) nodes.add("code-review");
    else if (MERGE_STATUSES.has(spec.status)) nodes.add("merge");
  }
  return nodes.size ? FLOW.map((node) => node.id).filter((id) => nodes.has(id)) : ["implement"];
}
/** The model chip text for a role: its own model, or the main chat's model (with its name when known). */
export function devTaskRoleChipText(value: DevTaskRoleModel | null | undefined, mainName: string | null, nameOf: (value: DevTaskRoleModel) => string): string {
  if (value) return `${nameOf(value)} · ${value.thinkingLevel}`;
  return mainName ? `Main chat (${mainName})` : "Use main chat";
}

type CompleteTask = Pick<TaskV2Record, "status" | "specs"> & Partial<Pick<TaskV2Record, "finalReview" | "revert">>;
const specsFinished = (task: Pick<TaskV2Record, "specs">) => task.specs.every((spec) => spec.status === "dropped" || (spec.status === "completed" || spec.status === "merged")
  && spec.steps.every((step) => step.status === "completed") && spec.checklist.every((item) => item.done));
/** The rounds of the current final review cycle (tasks.cjs finalCycle). */
export function devTaskFinalCycle(task: Partial<Pick<TaskV2, "finalReview">>): TaskFinalReviewRound[] {
  const review = task.finalReview;
  return review ? review.rounds.filter((item) => item.round >= (review.cycleStart ?? 1)) : [];
}
const FINAL_VERDICT_LABELS: Record<TaskFinalVerdict, string> = { can_complete: "Ready to complete", cannot_complete: "Cannot complete", fix_then_complete: "Fix before completion" };
export function devTaskFinalVerdictLabel(verdict: TaskFinalVerdict): string {
  return FINAL_VERDICT_LABELS[verdict] ?? verdict;
}
/**
 * The 确认完成 button: `show` once every spec is finished (status review, or blocked by the final
 * review); `enabled` mirrors tasks.cjs finalReviewGate as far as the browser can (it cannot read the
 * target HEAD: the server decides that), else `reason` says why not. Tasks without a final review
 * record keep the phase-3 rule (status review and every spec finished).
 */
export function devTaskCompleteState(task: CompleteTask): { show: boolean; enabled: boolean; reason: string | null } {
  const off = { show: false, enabled: false, reason: null };
  if (DEV_TASK_ENDED.has(task.status) || !specsFinished(task)) return off;
  const review = task.finalReview;
  if (task.status !== "review" && !(review && task.status === "blocked")) return off;
  const no = (reason: string) => ({ show: true, enabled: false, reason });
  // completeTask refuses a partially reverted task first.
  if (task.revert?.partial) return no("Partial revert. Resolve the remaining specs before confirming completion");
  if (!review) return { show: true, enabled: true, reason: null };
  if (review.blockedReason) return no(`Task blocked by final review (${taskStatusMessage(review.blockedReason)}). Accept as is in Tasks or revise requirements.`);
  if (review.job?.status === "running") return no("Wait for final review to finish");
  if (review.acceptedBy === "user") return { show: true, enabled: true, reason: null };
  const latest = devTaskFinalCycle(task).at(-1);
  if (!latest) return no("The main agent must complete final review first");
  if (latest.verdict !== "can_complete") return no(`Final review failed (round ${latest.round} — ${devTaskFinalVerdictLabel(latest.verdict)}). Fix the issues and run review again.`);
  return task.status === "review" ? { show: true, enabled: true, reason: null } : no("Task is not ready for acceptance");
}
/** The user may confirm completion (devTaskCompleteState().enabled). Mirrors tasks.cjs completeTask + finalReviewGate. */
export function devTaskCompletable(task: CompleteTask): boolean {
  return devTaskCompleteState(task).enabled;
}
/** A completion refused because the target branch moved after the review/acceptance: the hint shown under the server's message. */
export function devTaskCompleteErrorHint(message: string): string | null {
  // After an acceptance the server refuses new reviews (acceptedHead set): only a new acceptance helps.
  if (/你接受整体审查结果之后目标分支有新提交/.test(message)) return "Accept again. The target branch changed after acceptance.";
  return /目标分支有新提交/.test(message) ? "Ask the main agent to review the current target branch again before confirming completion." : null;
}
/**
 * Which acceptance the tab offers (tasks.cjs acceptFinalReview): "accept" (按现状接受) while the final review
 * blocks the task, "reaccept" (重新接受) after an earlier acceptance, which a later target commit invalidates.
 * Null for ended tasks, a running final review, or nothing to accept.
 */
export function devTaskAcceptMode(task: Pick<TaskV2, "status"> & Partial<Pick<TaskV2, "finalReview">>): "accept" | "reaccept" | null {
  const review = task.finalReview;
  if (!review || DEV_TASK_ENDED.has(task.status) || review.job?.status === "running") return null;
  return review.blockedReason ? "accept" : review.acceptedHead ? "reaccept" : null;
}

export interface DevTaskFinalReviewStatus {
  label: string;
  status: ProductStatusId;
  /** 第 n 轮（本周期第 k 次）; null before the cycle's first round. */
  round: string | null;
  /** Issues of the latest round in the cycle (0 when none). */
  issues: number;
}
/**
 * The card's 整体审查 row: null for tasks without a final review record, and until every spec merged
 * (unless the review already ran). Only the current cycle counts; the user's acceptance wins.
 */
export function devTaskFinalReviewStatus(task: Pick<TaskV2, "specs"> & Partial<Pick<TaskV2, "finalReview">>): DevTaskFinalReviewStatus | null {
  const review = task.finalReview;
  if (!review) return null;
  const cycle = devTaskFinalCycle(task);
  const merged = task.specs.every((spec) => spec.status === "dropped" || spec.status === "merged");
  if (!merged && !cycle.length && !review.job && !review.acceptedHead) return null;
  const latest = cycle.at(-1);
  const round = latest ? `Round ${latest.round} (cycle attempt ${cycle.length})` : null;
  const issues = latest ? latest.counts.critical + latest.counts.important + latest.counts.minor : 0;
  if (review.acceptedBy === "user") return { label: "Accepted by you", status: "completed", round, issues };
  if (review.job?.status === "running") return { label: "Reviewing", status: "running", round, issues };
  if (!latest) return { label: "Pending review", status: "idle", round, issues };
  if (latest.verdict === "can_complete") return { label: "Passed", status: "completed", round, issues };
  return { label: `Failed (${issues} ${issues === 1 ? "issue" : "issues"})`, status: "failed", round, issues };
}

const SPEC_KIND_BADGES: Partial<Record<TaskSpecKind, string>> = { docs: "Docs", fix: "Fix" };
/** The spec table badge: 文档 (the docs sub-spec), 修复 (a final-review fix spec); none for code specs. */
export function devTaskSpecKindBadge(spec: Pick<TaskSpec, "kind">): string | null {
  return (spec.kind && SPEC_KIND_BADGES[spec.kind]) ?? null;
}
/** The dependency line of a spec; the docs spec depends on every code spec. */
export function devTaskSpecDependencyText(spec: Pick<TaskSpec, "dependsOn"> & Partial<Pick<TaskSpec, "kind">>): string | null {
  if (spec.kind === "docs") return `Depends on all code specs (${spec.dependsOn.join(", ") || "None"})`;
  return spec.dependsOn.length ? `Dependencies ${spec.dependsOn.join(", ")}` : null;
}

/** The suggestion shown next to a role that follows the main chat (never chosen automatically). */
export function devTaskRoleHint(role: DevTaskRole): string | null {
  return role === "finalReviewer" ? "Strongest model recommended" : null;
}
/** One read-only line per role (older records without a role follow the main chat). */
export function devTaskRoleLines(roles: Partial<DevTaskRoles> | null | undefined): string[] {
  return DEV_TASK_ROLES.map((role) => {
    const value = roles?.[role];
    const hint = devTaskRoleHint(role);
    return `${DEV_TASK_ROLE_LABELS[role]} · ${value ? `${value.provider}/${value.model} · ${value.thinkingLevel}` : `Main chat model${hint ? ` (${hint})` : ""}`}`;
  });
}

/** The rulings read warning with how to recover; null when rulings.json was read. */
export function devTaskRulingsWarningText(task: Pick<TaskV2, "id"> & Partial<Pick<TaskV2, "rulingsWarning">>): string | null {
  if (!task.rulingsWarning) return null;
  return `Cannot read decisions (${task.rulingsWarning}). Showing an empty list. Remove or repair dev-tasks/${task.id}/rulings.json to restore access and record new decisions.`;
}
export function devTaskSummaryText(task: Partial<Pick<TaskV2, "summaryWritten">>): string {
  return task.summaryWritten ? "Summary written" : "Summary missing";
}
const DECISION_LABELS: Partial<Record<TaskDecisionKind, { user?: string; agent?: string }>> = {
  ruling: { user: "Your decision", agent: "Main agent decision" }, accept: { user: "You accepted the final review" }, "fix-spec": { agent: "Agent added a fix spec" },
};
/**
 * Who made a decision, for the decision record. The user's confirm-time dispute rulings read 你的裁决,
 * never mixed up with the main agent's rulings list (主 Agent 裁定清单).
 */
export function devTaskDecisionLabel(decision: Pick<TaskDecision, "kind" | "by">): string {
  return DECISION_LABELS[decision.kind]?.[decision.by] ?? (decision.by === "user" ? "You" : "Agent");
}
export const DEV_TASK_ACCEPT_REASON_LIMIT = 500;
/** accept-final-review needs a reason of 1–500 characters (route.ts / tasks.cjs acceptFinalReview). */
export function devTaskAcceptReasonError(reason: string): string | null {
  if (!reason.trim()) return "Enter a reason for accepting the final review";
  return reason.length > DEV_TASK_ACCEPT_REASON_LIMIT ? `Reason limited to ${DEV_TASK_ACCEPT_REASON_LIMIT} characters` : null;
}
/** Markers for the collapsed (mobile) card summary: pause, then the final review and summary state once it shows. */
export function devTaskSummaryMarkers(task: Pick<TaskV2, "paused" | "specs"> & Partial<Pick<TaskV2, "finalReview" | "summaryWritten">>): string[] {
  const final = devTaskFinalReviewStatus(task);
  return [devTaskPauseMarker(task), final ? `Final review · ${final.label}` : null, final ? devTaskSummaryText(task) : null].filter((item): item is string => Boolean(item));
}

/** Stage of a draft (from its state) or of a v2 task (its stored stage). Confirmed/abandoned drafts have none. */
export function stageOf(record: Pick<DraftRecord, "schemaVersion" | "state"> | Pick<TaskV2Record, "schemaVersion" | "stage">): DevTaskStage | null {
  if (record.schemaVersion === 2) return record.stage;
  if (record.state === "confirmed" || record.state === "abandoned") return null;
  if (record.state === "aligning") return "aligning";
  if (record.state === "awaiting_confirmation") return "confirming";
  return "reviewing";
}

const OPEN_DRAFT_STATES: ReadonlySet<DraftState> = new Set(["aligning", "planning", "reviewing", "awaiting_confirmation"]);

function newestByUpdate<T extends { updatedAt: string }>(records: T[]): T | null {
  let newest: T | null = null;
  for (const record of records) if (!newest || String(record.updatedAt) > String(newest.updatedAt)) newest = record;
  return newest;
}

/** Completed, cancelled and reverted tasks: read-only (tasks.cjs ENDED). */
export const DEV_TASK_ENDED: ReadonlySet<DevTaskV2Status> = new Set(["completed", "cancelled", "reverted"]);

/**
 * The single record the Pi composer card shows for one chat: the newest unfinished v2 task whose main
 * session is this Pi chat, otherwise its newest draft in planning/reviewing/awaiting_confirmation.
 * Other chats, other engines, v1 tasks, finished (completed/cancelled/reverted) tasks and
 * aligning/confirmed/abandoned drafts are ignored.
 */
export function devTasksForPiChat(list: Pick<DevTaskList, "tasks" | "drafts"> | null | undefined, sessionId: string | null | undefined): { draft: DraftRecord | null; task: TaskV2Record | null } {
  if (!list || !sessionId) return { draft: null, task: null };
  const ownedByChat = (main: DevTaskMainSession | undefined) => main?.engine === "pi" && main.id === sessionId;
  const tasks = (list.tasks ?? []).filter((task): task is TaskV2Record => task.schemaVersion === 2
    && ownedByChat(task.mainSession) && !DEV_TASK_ENDED.has(task.status) && task.stage !== "done");
  const task = newestByUpdate(tasks);
  if (task) return { draft: null, task };
  const drafts = (list.drafts ?? []).filter((draft) => ownedByChat(draft.mainSession) && OPEN_DRAFT_STATES.has(draft.state));
  return { draft: newestByUpdate(drafts), task: null };
}

export interface DevTaskDockState {
  newEnabled: boolean;
  /** Why ＋ 新任务 is disabled; null while enabled. */
  newReason: string | null;
  /** The chat's open task or draft, shown as the menu's header row. */
  header?: { title: string; stage: string | null };
  /** 等你处理 items for that record (the card's count): the dock icon's badge. */
  badge: number;
}

/**
 * The task module of the chat dock. `task`/`draft` come from devTasksForPiChat for this chat and
 * `drafts` from the same list; `writing` is the module's own setup request in flight.
 * One chat drives one task at a time.
 */
export function devTaskDockState({ task, draft, drafts, writing }: {
  task: TaskV2Record | null | undefined;
  draft: Pick<DraftRecord, "title" | "schemaVersion" | "state"> | null | undefined;
  drafts?: Pick<DraftRecord, "id" | "state">[];
  writing: boolean;
}): DevTaskDockState {
  const record = task ?? draft ?? null;
  if (record) {
    const stage = stageOf(record);
    const badge = task ? devTaskWaitItems(task, drafts).length : draft?.state === "awaiting_confirmation" ? 1 : 0;
    return {
      newEnabled: false, newReason: `This chat already has an active task “${record.title}”`,
      header: { title: record.title, stage: stage ? DEV_TASK_STAGE_LABELS[stage] : null }, badge,
    };
  }
  if (writing) return { newEnabled: false, newReason: "Preparing task tools…", badge: 0 };
  return { newEnabled: true, newReason: null, badge: 0 };
}

// ---- Prompts (prepare a composer; they never send or widen permissions) ----
export function devTaskPlanningPrompt(): string {
  return "请使用 development-tasks Skill（先读取 dev-tasks/SKILL.md），围绕我在聊天中提出的需求开始对齐。能从代码查到的先自己查；需要问我的，3–5 个相关问题放在一条消息里，每个带上你的建议答案，我可以回“都按建议”；需求本身已经具体就先复述确认，不要逐个追问；开始时调用 dev_task_draft_start，每答完一批就把已定的决策写进 draft.md，结束对齐前完整写一次。方案由你和评审角色完成，只有我在卡片中确认后才会生成任务。现在先对齐，不要开始实现。";
}

type PromptSpec = Pick<TaskSpec, "id" | "title" | "status" | "dependsOn"> & Partial<Pick<TaskSpec, "jobs" | "fixRounds" | "blockedReason" | "blockedFrom" | "blockedBy" | "interruptedFrom" | "testGate">>;
const INTERRUPTED_NEXT: Record<NonNullable<TaskSpec["interruptedFrom"]>, string> = {
  preparing: "重新 dev_task_spec_prepare", writing_tests: "重新 dev_task_spec_dispatch phase=tests", test_review: "重新 dev_task_spec_review kind=tests",
  implementing: "重新 dev_task_spec_dispatch phase=implement", reviewing: "重新 dev_task_spec_review kind=code", fixing: "重新 dev_task_spec_dispatch phase=fix",
  merge_target: "重新 dev_task_spec_dispatch phase=merge_target", merging: "确认目标工作区干净后重新 dev_task_spec_merge",
};
/** The next pipeline step for one spec (mirrors the dev-tasks extension's `next` hints in lib/dev-tasks-pipeline-tools.ts). */
function specNextStep(spec: PromptSpec): string {
  const running = spec.jobs?.find((job) => job.status === "running");
  if (running) return `等待子 Agent ${running.jobId}：tianforge_subagent_result {id: "${running.jobId}", waitSeconds: 30}，结束后 dev_task_spec_job_ended`;
  const reason = spec.blockedReason ? `（${spec.blockedReason}）` : "";
  switch (spec.status) {
    case "pending": return "依赖都已合并后 dev_task_spec_prepare";
    case "preparing": return "准备进行中：用 dev_task_status 确认后再决定是否重新 dev_task_spec_prepare";
    case "ready": return "dev_task_spec_dispatch phase=tests";
    case "writing_tests": return "写测试完成后 dev_task_spec_red_check；测试未写完则 dev_task_spec_dispatch phase=tests";
    case "test_review": return "dev_task_spec_review kind=tests，审查结束后 dev_task_spec_review_record kind=tests";
    case "implementing": return "dev_task_spec_dispatch phase=implement，完成后 dev_task_spec_green_check（测试通过）再 dev_task_spec_review kind=code";
    case "reviewing": return "dev_task_spec_review kind=code，审查结束后 dev_task_spec_review_record kind=code";
    case "fixing": return `dev_task_spec_dispatch phase=fix（第 ${spec.fixRounds ?? 0}/5 轮修复），完成后 dev_task_spec_green_check 再 dev_task_spec_review kind=code`;
    case "ready_to_merge": return "dev_task_spec_merge";
    case "awaiting_approval": return "单向门需要我在任务标签中通过；通过后 dev_task_spec_merge";
    case "merging": return "合并进行中：用 dev_task_status 确认结果";
    case "merged": return "已合并；继续其他子 Spec";
    case "conflict": return `合并冲突${reason}：dev_task_spec_dispatch phase=merge_target 合入目标分支解决冲突，然后 dev_task_spec_green_check、dev_task_spec_review kind=code`;
    case "blocked": return spec.blockedBy === "unusable_reviews"
      ? `已阻塞${reason}：这要由我在任务标签中驳回后才能继续；先说明情况，等我处理，不要自行派发`
      : spec.blockedFrom
      ? `已阻塞${reason}：检查运行期间已跟踪文件被改动，我确认后重新 ${spec.blockedFrom === "writing_tests" ? "dev_task_spec_red_check" : "dev_task_spec_green_check"}`
      : spec.testGate
      ? `已阻塞${reason}：先说明原因和你的处理办法，问题解决后 dev_task_spec_dispatch phase=fix`
      : `已阻塞${reason}：先说明原因和你的处理办法，问题解决后重新 dev_task_spec_prepare`;
    case "review_failed": return "review_failed：5 轮修复后代码审查仍未通过。先总结剩下的问题和可选方案，等我决定，不要自行继续修复";
    case "rejected": return "我驳回了这个子 Spec：dev_task_spec_dispatch phase=fix（驳回理由会自动带给实施者），然后 dev_task_spec_green_check、dev_task_spec_review kind=code";
    case "interrupted": return `已中断${spec.interruptedFrom ? `（中断于 ${spec.interruptedFrom}）` : ""}：${spec.interruptedFrom ? INTERRUPTED_NEXT[spec.interruptedFrom] : "读取状态后重新执行中断的步骤"}`;
    default: return "第一期任务：用 dev_task_spec_update 更新步骤和验收";
  }
}
/** A continuation prompt for one spec of a pipeline task: names the next pipeline tool for its status. Never sent automatically. */
export function devTaskSpecPrompt(task: { id: string; title: string; targetBranch?: string }, spec: PromptSpec): string {
  return [
    `继续开发任务 ${JSON.stringify(task.title)}（dev-tasks/${task.id}）的子 Spec ${spec.id}「${spec.title}」，当前状态：${DEV_TASK_SPEC_STATUS_LABELS[spec.status] ?? spec.status}。`,
    `先调用 dev_task_status {taskId: "${task.id}"} 核对最新状态，再按工具返回的 next 继续。`,
    `下一步：${specNextStep(spec)}。`,
    "子 Spec 状态只由流水线工具推进，不要用 dev_task_spec_update 改状态；不提交 dev-tasks/，不推送。",
  ].join("\n");
}

/**
 * What follows a confirmed plan (or revision): with auto-advance on and the task not paused the server has already
 * woken the task's main chat, so nothing is put in the composer (it would ask the person to send what is already
 * running); otherwise the continuation prompt is prepared for them to send.
 */
export function devTaskAfterConfirm(task: { autoAdvance?: boolean; paused?: unknown }): "woken" | "prompt" {
  return task.autoAdvance && !task.paused ? "woken" : "prompt";
}

export function devTaskContinuePrompt(task: { id: string; title: string; targetBranch?: string }): string {
  const directory = `dev-tasks/${task.id}`;
  // Tasks locked to a target branch move through the server-gated pipeline tools.
  const work = task.targetBranch
    ? `这是流水线任务（目标分支 ${task.targetBranch}）：按 dev_task_guide {topic: "pipeline"} 的规则，用 dev_task_spec_prepare、dev_task_spec_dispatch、dev_task_spec_job_ended、dev_task_spec_red_check、dev_task_spec_green_check、dev_task_spec_review、dev_task_spec_review_record、dev_task_spec_merge 推进每个子 Spec，并按工具返回的 next 继续。不要用 dev_task_spec_update 修改状态；合并后服务器会自动勾选该子 Spec 的步骤和验收项；不要手动勾选。所有子 Spec 合并后按 dev_task_guide {topic: "closing"}：dev_task_final_review 整体审查、dev_task_final_review_record 记录结论（记录之前不能重新审查），修复后可完成时用 dev_task_add_fix_spec 追加一个修复子 Spec；自己做的取舍用 dev_task_ruling 记录；整体审查通过（或用户接受结果）后写 summary.md，再请用户确认完成。不提交 dev-tasks/，不推送。`
    : "按子 Spec 的依赖顺序继续实施，用 dev_task_spec_update 更新步骤和验收；验收只凭实际运行的证据勾选。不提交 dev-tasks/，不推送。";
  return [
    `继续处理开发任务：${JSON.stringify(task.title)}`,
    "先读取 dev-tasks/SKILL.md，再调用 dev_task_status 读取当前状态，然后核对以下文件与当前代码，不要依赖聊天记忆：",
    ...["task.json", "requirements.md", "plan-review.md", "research.md", "progress.md"].map((name) => `- ${directory}/${name}`),
    work,
  ].join("\n");
}

// ---- Task controls (phase 3): pure helpers shared by the composer card and the side tab ----
export const DEV_TASK_STATUS_LABELS: Record<DevTaskV2Status, string> = {
  planned: "Pending", in_progress: "In development", blocked: "Blocked", review: "Awaiting acceptance", completed: "Completed", cancelled: "Cancelled", reverted: "Reverted",
};
/** Semantic product status of a task status (lib/product-status.ts ids). */
export function devTaskStatusProductStatus(status: DevTaskV2Status): ProductStatusId {
  switch (status) {
    case "cancelled": case "reverted": return "ended";
    case "completed": return "completed";
    case "blocked": return "failed";
    case "review": return "approval";
    case "in_progress": return "running";
    default: return "idle";
  }
}

/** `$1.50`, or four decimals below one cent (`$0.0034`); `$0` when nothing was spent. */
export function devTaskFormatCost(cost: number): string {
  if (!cost) return "$0";
  return `$${cost < 0.01 ? cost.toFixed(4) : cost.toFixed(2)}`;
}
type BudgetTask = Pick<TaskV2, "budget" | "usage">;
/** `已用 n 次 / 上限 m`, plus the cost when anything was spent or a cost limit is set; null limits read 不限. */
export function devTaskBudgetText(task: BudgetTask): string {
  const { budget, usage } = task;
  const calls = `Used ${usage.calls} calls / limit ${budget.maxCalls === null ? "Unlimited" : budget.maxCalls}`;
  if (!(usage.cost > 0) && budget.maxCost === null) return calls;
  return `${calls} · Cost ${devTaskFormatCost(usage.cost)}${budget.maxCost === null ? "" : ` / Limit ${devTaskFormatCost(budget.maxCost)}`}`;
}
/** Which limits the usage has reached (tasks.cjs budgetReasons). */
export function devTaskBudgetExceeded(task: BudgetTask): { calls: boolean; cost: boolean } {
  const { budget, usage } = task;
  return { calls: budget.maxCalls !== null && usage.calls >= budget.maxCalls, cost: budget.maxCost !== null && usage.cost >= budget.maxCost };
}
const MAX_BUDGET_CALLS = 1_000_000;
const positiveInteger = (input: string): number | null => /^\d+$/.test(input.trim()) && Number(input) >= 1 && Number(input) <= MAX_BUDGET_CALLS ? Number(input) : null;
/** "加预算": `extra` more calls on top of what is used, keeping the cost limit; null when `extra` is not a positive integer. */
export function devTaskBudgetRaise(task: BudgetTask, extra: string): DevTaskBudget | null {
  const more = positiveInteger(extra);
  if (more === null || task.usage.calls + more > MAX_BUDGET_CALLS) return null;
  return { maxCalls: task.usage.calls + more, maxCost: task.budget.maxCost };
}
/** The side tab's budget form: an empty field means no limit. */
export function devTaskParseBudget(calls: string, cost: string): { budget: DevTaskBudget; error?: undefined } | { error: string; budget?: undefined } {
  let maxCalls: number | null = null, maxCost: number | null = null;
  if (calls.trim()) {
    maxCalls = positiveInteger(calls);
    if (maxCalls === null) return { error: `Call limit must be an integer from 1–${MAX_BUDGET_CALLS} . Leave blank for unlimited.` };
  }
  if (cost.trim()) {
    const value = /^\d+(\.\d+)?$/.test(cost.trim()) ? Number(cost) : NaN;
    if (!Number.isFinite(value) || value <= 0) return { error: "Cost limit must be positive (USD). Leave blank for unlimited." };
    maxCost = value;
  }
  return { budget: { maxCalls, maxCost } };
}

const PAUSE_MARKERS: Record<TaskPause["reason"], string> = { user: "Paused", budget: "Budget exhausted", revision: "Revising" };
/** The short marker the collapsed card summary shows while the task is paused; null when it is not. */
export function devTaskPauseMarker(task: Pick<TaskV2, "paused">): string | null {
  return task.paused ? PAUSE_MARKERS[task.paused.reason] ?? null : null;
}

/** Why auto-advance waits (lib/dev-tasks-wake.ts wakeStatusOf): computed on read, never stored. */
export interface DevTaskWakeStatus { state: "held" | "waiting_reply" | "parked" | "failed_cap"; since: string }
const WAKE_STATUS_TEXT: Record<DevTaskWakeStatus["state"], string> = {
  held: "Auto-advance paused because you stopped the run — Act on the card or send a message to resume",
  waiting_reply: "Auto-advance is waiting for your reply — Reply in the main chat or dismiss the reminder to resume",
  parked: "Auto-advance paused after too many retries — Act on the card or send a message to resume",
  failed_cap: "Auto-advance paused after repeated subagent failures — Act on the card to resume",
};
/** The small line under a task's controls; null when nothing holds auto-advance. */
export function devTaskWakeStatusText(task: Pick<TaskV2, "wakeStatus">): string | null {
  return task.wakeStatus ? WAKE_STATUS_TEXT[task.wakeStatus.state] ?? null : null;
}

type RevertTask = Pick<TaskV2, "specs" | "revert">;
/** Specs with a merge commit not yet reverted (merged, or dropped by a revision after merging), newest merge first. */
export function devTaskUnreverted(task: RevertTask): TaskSpec[] {
  const done = new Set((task.revert?.commits ?? []).filter((item) => item.revertSha || item.empty).map((item) => item.specId));
  return task.specs.filter((spec) => spec.merge && !done.has(spec.id)).sort((a, b) => String(b.merge!.mergedAt).localeCompare(String(a.merge!.mergedAt)));
}

export interface DevTaskControls {
  /** Not completed, cancelled or reverted: the controls below may change it. */
  open: boolean;
  canPause: boolean;
  /** Only the user's own pause: a budget pause ends by adding budget, a revision pause with its draft. */
  canResume: boolean;
  canCancel: boolean;
  canRevise: boolean;
  canToggleAdvance: boolean;
  /** Merge commits remain and no spec is preparing or merging (the server also reverts cancelled/completed tasks). */
  canRevert: boolean;
}
/** Mirrors the server: cancelTask refuses while a spec prepares or merges; revertable() also needs a locked target and no running job of a small task. */
export function devTaskControls(task: Pick<TaskV2, "status" | "paused" | "specs" | "revert"> & Partial<Pick<TaskV2, "targetBranch" | "size">>): DevTaskControls {
  const open = !DEV_TASK_ENDED.has(task.status);
  const busy = task.specs.some((spec) => spec.status === "merging" || spec.status === "preparing");
  return {
    open,
    canPause: open && !task.paused,
    canResume: open && task.paused?.reason === "user",
    canCancel: open && !busy,
    canRevise: open && task.paused?.reason !== "revision",
    canToggleAdvance: open,
    // Running sub-agents are stopped by the revert itself (refused when one cannot be stopped).
    canRevert: task.status !== "reverted" && Boolean(task.targetBranch) && !busy && devTaskUnreverted(task).length > 0,
  };
}

/** A two-step confirmation (取消 / 整体撤回) opened for one task. */
export type DevTaskConfirmKind = "cancel" | "revert";
export interface DevTaskPendingConfirm { kind: DevTaskConfirmKind; taskId: string }
export function devTaskPendingConfirm(kind: DevTaskConfirmKind, taskId: string): DevTaskPendingConfirm {
  return { kind, taskId };
}
/** The confirmation to show for the current task: one opened for another task never applies. */
export function devTaskConfirmFor(pending: DevTaskPendingConfirm | null, taskId: string | null | undefined): DevTaskConfirmKind | null {
  return pending && taskId && pending.taskId === taskId ? pending.kind : null;
}

/** A list with a mutation response's task and draft upserted (newer draft first); the same list when there is nothing to apply. */
export function devTaskListApply<L extends Pick<DevTaskList, "tasks" | "drafts">>(list: L | null, response: { task?: DevTaskRecord; draft?: DraftRecord }): L | null {
  if (!list) return list;
  const { task, draft } = response;
  if (!task && !draft) return list;
  let next = list;
  if (task) next = { ...next, tasks: next.tasks.some((item) => item.id === task.id) ? next.tasks.map((item) => item.id === task.id ? task : item) : [task, ...next.tasks] };
  if (draft) next = { ...next, drafts: [draft, ...next.drafts.filter((item) => item.id !== draft.id)] };
  return next;
}

/** The outcome of a cancel (`jobs` from the PATCH response). */
export function devTaskCancelText(jobs: { cancelled: string[]; left: string[] } | undefined): string {
  if (!jobs) return "Task cancelled.";
  return `Task cancelled. ${jobs.cancelled.length ? `Stopped ${jobs.cancelled.length} subagents. ` : ""}${jobs.left.length ? `${jobs.left.length} ${jobs.left.length === 1 ? "subagent" : "subagents"} could not stop (main chat offline or timeout — ${jobs.left.join(", ")}). They will be marked interrupted on the next read.` : ""}`.trim();
}

/** One "等你处理" item of a pipeline task. */
export interface DevTaskWaitItem {
  key: string;
  /** final-review: the final review blocked the task (查看审查 opens the tab's final review section). */
  kind: "checks" | "approve" | "spec" | "budget" | "revision" | "revision-gone" | "dropped-merged" | "partial-revert" | "final-review";
  text: string;
  specId?: string;
  /** A spec continuation prompt ("继续"). */
  prompt?: string;
  /** The open revision draft. */
  draftId?: string;
}
// Specs the user handles: "处理" opens the spec detail, "继续" puts a spec prompt in the chat's composer.
const HANDLE_SPEC: ReadonlySet<DevTaskSpecStatus> = new Set(["blocked", "conflict", "interrupted", "review_failed", "rejected"]);
const shortSha = (sha: string) => sha.slice(0, 10);
/**
 * Everything waiting for the user on a pipeline task, in display order. `drafts`: the listed drafts,
 * when known (a revision pause whose draft is gone can then be resumed). Ended tasks only keep revert items.
 */
export function devTaskWaitItems(task: TaskV2Record, drafts?: Pick<DraftRecord, "id" | "state">[]): DevTaskWaitItem[] {
  const items: DevTaskWaitItem[] = [];
  if (task.status === "reverted") return items;
  if (!DEV_TASK_ENDED.has(task.status)) {
    if (task.paused?.reason === "budget") {
      const over = devTaskBudgetExceeded(task);
      const parts = [
        over.calls ? `Model calls ${task.usage.calls}/${task.budget.maxCalls}` : null,
        over.cost ? `Cost ${devTaskFormatCost(task.usage.cost)}/${devTaskFormatCost(task.budget.maxCost ?? 0)}` : null,
      ].filter(Boolean);
      items.push({ key: "budget", kind: "budget", text: `Budget exhausted${parts.length ? ` · ${parts.join(", ")}` : ""}` });
    }
    if (task.paused?.reason === "revision") {
      const draftId = task.paused.draftId;
      const draft = draftId ? drafts?.find((item) => item.id === draftId) : undefined;
      if (drafts && (!draft || draft.state === "confirmed" || draft.state === "abandoned")) {
        items.push({ key: "revision", kind: "revision-gone", text: "Revision draft missing. Continue with the previous requirements." });
      } else {
        items.push({ key: "revision", kind: "revision", draftId, text: draft?.state === "awaiting_confirmation"
          ? "Confirm or discard the revision to continue."
          : "Task paused until you confirm or discard the revision." });
      }
    }
    if (task.finalReview?.blockedReason) items.push({ key: "final-review", kind: "final-review", text: `Final review failed. Task blocked — ${taskStatusMessage(task.finalReview.blockedReason)}` });
    if (task.targetBranch && !task.checks) items.push({ key: "checks", kind: "checks", text: "Add missing check commands in Tasks" });
    task.specs.forEach((spec, index) => {
      const name = `${index + 1}. ${spec.title}`;
      if (spec.status === "awaiting_approval") items.push({ key: `spec:${spec.id}`, kind: "approve", specId: spec.id, text: `${name} needs one-way approval` });
      else if (HANDLE_SPEC.has(spec.status)) {
        const reason = spec.blockedReason ? ` · ${taskStatusMessage(spec.blockedReason)}` : "";
        items.push({ key: `spec:${spec.id}`, kind: "spec", specId: spec.id, prompt: devTaskSpecPrompt(task, spec), text: `${name} · ${devTaskSpecStatusLabel(spec)}${reason}` });
      }
    });
  }
  const left = devTaskUnreverted(task);
  if (task.revert?.partial && left.length) {
    items.push({ key: "partial-revert", kind: "partial-revert", text: `Partial revert. Remaining commits ${left.map((spec) => `${spec.id} (${shortSha(spec.merge!.commitSha)})`).join(", ")}` });
  } else {
    const dropped = left.filter((spec) => spec.status === "dropped");
    if (dropped.length) items.push({ key: "dropped-merged", kind: "dropped-merged", text: `Merged specs removed. Revert them? (${dropped.map((spec) => spec.id).join(", ")})` });
  }
  return items;
}

type DiffPlanSpec = Pick<PlanSpec, "id" | "title" | "door" | "dependsOn" | "steps" | "acceptance" | "testCases">;
type DiffTaskSpec = Pick<TaskSpec, "id" | "kind" | "title" | "door" | "dependsOn" | "steps" | "checklist" | "testCases" | "status"> & { merge?: unknown };
const trim = (value: unknown) => typeof value === "string" ? value.trim() : value;
const comparableCases = (cases: PlanTestCase[]) => cases.map((item) => [item.id, item.acceptance, trim(item.given), trim(item.when), trim(item.then), item.kind, trim(item.file)]);
/**
 * What confirming a revision plan would do to the task, by spec id (drafts.cjs applyRevision, from
 * the records the browser has: title, door, dependencies, steps, acceptance and test cases). Goal,
 * scope and file sections of spec.md are not compared here, so a "kept" spec may still restart.
 * `mergedChanged`: merged specs the plan changes, which the server refuses (drop and re-add instead).
 * Docs sub-specs (kind docs) are maintained by the server from plan.docs and are left out.
 */
export function devTaskRevisionDiff(plan: DiffPlanSpec[], specs: DiffTaskSpec[]): { kept: string[]; changed: string[]; added: string[]; removed: string[]; removedMerged: string[]; mergedChanged: string[] } {
  const existing = new Map(specs.map((spec) => [spec.id, spec]));
  const ids = new Set(plan.map((spec) => spec.id));
  const diff = { kept: [] as string[], changed: [] as string[], added: [] as string[], removed: [] as string[], removedMerged: [] as string[], mergedChanged: [] as string[] };
  for (const spec of plan) {
    const prior = existing.get(spec.id);
    if (!prior) { diff.added.push(spec.id); continue; }
    const before = JSON.stringify([trim(prior.title), prior.door, prior.dependsOn, prior.steps.map((item) => trim(item.text)), prior.checklist.map((item) => trim(item.text)), comparableCases(prior.testCases)]);
    const after = JSON.stringify([trim(spec.title), spec.door, spec.dependsOn, spec.steps.map(trim), spec.acceptance.map(trim), comparableCases(spec.testCases)]);
    if (prior.status !== "dropped" && prior.status !== "cancelled" && before === after) { diff.kept.push(spec.id); continue; }
    diff.changed.push(spec.id);
    if (prior.status === "merged") diff.mergedChanged.push(spec.id);
  }
  for (const prior of specs) {
    if (ids.has(prior.id) || prior.status === "dropped" || prior.kind === "docs") continue;
    diff.removed.push(prior.id);
    if (prior.merge) diff.removedMerged.push(prior.id);
  }
  return diff;
}

/** "改需求": the composer prompt for the task's main chat after a revision draft was created. Never sent automatically. */
export function devTaskRevisionPrompt(task: { id: string; title: string }, draftId: string): string {
  return [
    `我要修改开发任务 ${JSON.stringify(task.title)}（dev-tasks/${task.id}）的需求，已创建修订草稿 ${draftId}，任务在修订确认或放弃前暂停。`,
    `先调用 dev_task_status {draftId: "${draftId}"} 读取草稿（draft.md 是任务当前的需求），然后和我逐条对齐要改的内容，再按方案与评审流程更新方案；子 Spec 的 id 保持不变，任务规模和各子 Spec 当前的门照抄，删除的直接去掉，新增的用新 id，已合并的子 Spec 不能修改（要改就删除并用新 id 新增）。`,
    "我修改的需求是：",
  ].join("\n");
}

/** What 单向门 / 双向门 mean, shown when the person clicks the explanation next to a door (components/DoorHelp.tsx). */
export const DOOR_HELP = {
  summary: "What are one-way and two-way doors?",
  intro: "Each spec is classified by how easily a change can be undone. This distinction comes from Amazon’s decision process.",
  oneWay: "One-way changes are hard to undo. Examples include public APIs, configuration formats, data migrations, deletions and releases. Confirm acceptance criteria when approving the plan and approve the change after code review before it can merge.",
  twoWay: "Two-way changes can be reversed, such as internal changes and reversible refactors. They merge automatically when both review checks pass.",
  rules: "The author sets a door for each spec. You can change it at confirmation or in Tasks. Agents may only raise a door to one-way. Final completion is always one-way. Hands-off mode preauthorizes automatic approval of one-way changes.",
} as const;
