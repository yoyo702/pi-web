// Shared types for the dev-tasks core (server/dev-tasks/*.cjs), the /api/development-tasks
// responses and the Pi chat prompts. Keep field names identical to the core's normalize functions.
// v1 task types are copied here so lib/development-tasks.ts can be deleted.
import type { ProductStatusId } from "./product-status";

export type DevTaskThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export const DEV_TASK_ROLES = ["author", "reviewer", "implementer", "codeReviewer"] as const;
export type DevTaskRole = typeof DEV_TASK_ROLES[number];
/** `null` means "the main chat's current model". */
export interface DevTaskRoleModel { provider: string; model: string; thinkingLevel: DevTaskThinkingLevel }
export type DevTaskRoles = Record<DevTaskRole, DevTaskRoleModel | null>;
export const DEV_TASK_THINKING_LEVELS: readonly DevTaskThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export const DEV_TASK_ROLE_LABELS: Record<DevTaskRole, string> = { author: "方案作者", reviewer: "方案评审", implementer: "实施", codeReviewer: "代码审查" };

/**
 * Same rule as server/dev-tasks/config.cjs `sameModelWarning`: a `null` role resolves to `main`
 * (the chat's current model, or null when unknown, in which case only explicit roles are compared).
 */
export function devTaskSameModelWarning(roles: Partial<DevTaskRoles> | null | undefined, main: DevTaskRoleModel | null): string | null {
  const pick = (role: DevTaskRole) => roles?.[role] || main;
  const a = pick("author"), b = pick("reviewer");
  if (!a || !b) return null;
  return a.provider === b.provider && a.model === b.model && a.thinkingLevel === b.thinkingLevel
    ? "评审与作者使用相同模型和思考程度，评审可能缺少独立视角" : null;
}

/** GET /api/development-tasks?config=1 */
export interface DevTaskConfig { roles: DevTaskRoles; version: string }

export interface DevTaskMainSession { engine: "pi"; id: string }
export type DevTaskDoor = "one-way" | "two-way";
export type DevTaskTestKind = "unit" | "api" | "browser";
export type DevTaskSize = "small" | "full";
export type DevTaskStatus = "planned" | "in_progress" | "blocked" | "review" | "completed";
/** Mirrors tasks.cjs SPEC_STATUSES. The pipeline writes all but in_progress/completed, which phase-1 tasks keep. */
export const DEV_TASK_SPEC_STATUSES = [
  "pending", "preparing", "ready", "writing_tests", "test_review", "implementing", "reviewing", "fixing", "ready_to_merge",
  "awaiting_approval", "merging", "merged", "conflict", "blocked", "interrupted", "review_failed", "rejected", "in_progress", "completed",
] as const;
export type DevTaskSpecStatus = typeof DEV_TASK_SPEC_STATUSES[number];
export const DEV_TASK_SPEC_STATUS_LABELS: Record<DevTaskSpecStatus, string> = {
  pending: "待开始", preparing: "准备中", ready: "已就绪", writing_tests: "待写测试", test_review: "测试审查", implementing: "实施中",
  reviewing: "审查中", fixing: "修复中", ready_to_merge: "待合并", awaiting_approval: "等你审", merging: "合并中", merged: "已合并",
  conflict: "冲突", blocked: "受阻", interrupted: "已中断", review_failed: "审查未通过", rejected: "已驳回", in_progress: "进行中", completed: "已完成",
};
/** The status label, with the fix round while fixing (修复中（第 n 轮）). */
export function devTaskSpecStatusLabel(spec: Pick<TaskSpec, "status" | "fixRounds">): string {
  const label = DEV_TASK_SPEC_STATUS_LABELS[spec.status] ?? DEV_TASK_SPEC_STATUS_LABELS.pending;
  return spec.status === "fixing" && spec.fixRounds ? `${label}（第 ${spec.fixRounds} 轮）` : label;
}
/** Semantic product status of a spec status (lib/product-status.ts ids). */
export function devTaskSpecProductStatus(status: DevTaskSpecStatus): ProductStatusId {
  if (status === "pending" || status === "ready" || status === "ready_to_merge") return "idle";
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
  return `Spec${mark(latest.specAxis)} 规范${mark(latest.standardsAxis)}`;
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
  docs: { path: string; change: string }[];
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
export interface TaskSpec {
  id: string;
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
export type TaskSpecJobPhase = "tests" | "implement" | "fix" | "merge_target" | "test_review" | "code_review";
export interface TaskSpecJob {
  role: "implementer" | "codeReviewer";
  phase: TaskSpecJobPhase;
  jobId: string;
  status: "running" | "completed" | "failed" | "cancelled" | "timed_out" | "interrupted";
  startedAt: string;
  endedAt?: string;
  /** Code reviews: the commit their diff package ends at. */
  headSha?: string;
}
export interface TaskSpecReviewIssue { id: string; severity: ReviewSeverity; text: string; file?: string; line?: number }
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
/** `sha`: an approval's reviewed commit. */
export interface TaskDecision { at: string; kind: "door" | "tests" | "ruling" | "confirm" | "approve" | "reject"; specId?: string; detail: string; by: "user" | "agent"; sha?: string }
export interface TaskV2 {
  schemaVersion: 2;
  id: string;
  title: string;
  status: DevTaskStatus;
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
  aligning: "对齐", reviewing: "方案评审", confirming: "确认", implementation: "实施", review: "审查", merge: "合并", docs: "文档", done: "完成",
};

/** Stage of a draft (from its state) or of a v2 task (its stored stage). Confirmed/abandoned drafts have none. */
/** The user may confirm completion: the agents finished every spec (status review). Mirrors tasks.cjs completeTask. */
export function devTaskCompletable(task: Pick<TaskV2Record, "status" | "specs">): boolean {
  return task.status === "review" && task.specs.every((spec) => (spec.status === "completed" || spec.status === "merged")
    && spec.steps.every((step) => step.status === "completed") && spec.checklist.every((item) => item.done));
}

export function stageOf(record: Pick<DraftRecord, "schemaVersion" | "state"> | Pick<TaskV2Record, "schemaVersion" | "stage">): DevTaskStage | null {
  if (record.schemaVersion === 2) return record.stage;
  if (record.state === "confirmed" || record.state === "abandoned") return null;
  if (record.state === "aligning") return "aligning";
  if (record.state === "awaiting_confirmation") return "confirming";
  return "reviewing";
}

const OPEN_DRAFT_STATES: ReadonlySet<DraftState> = new Set(["planning", "reviewing", "awaiting_confirmation"]);

function newestByUpdate<T extends { updatedAt: string }>(records: T[]): T | null {
  let newest: T | null = null;
  for (const record of records) if (!newest || String(record.updatedAt) > String(newest.updatedAt)) newest = record;
  return newest;
}

/**
 * The single record the Pi composer card shows for one chat: the newest unfinished v2 task whose main
 * session is this Pi chat, otherwise its newest draft in planning/reviewing/awaiting_confirmation.
 * Other chats, other engines, v1 tasks, finished tasks and aligning/confirmed/abandoned drafts are ignored.
 */
export function devTasksForPiChat(list: Pick<DevTaskList, "tasks" | "drafts"> | null | undefined, sessionId: string | null | undefined): { draft: DraftRecord | null; task: TaskV2Record | null } {
  if (!list || !sessionId) return { draft: null, task: null };
  const ownedByChat = (main: DevTaskMainSession | undefined) => main?.engine === "pi" && main.id === sessionId;
  const tasks = (list.tasks ?? []).filter((task): task is TaskV2Record => task.schemaVersion === 2
    && ownedByChat(task.mainSession) && task.status !== "completed" && task.stage !== "done");
  const task = newestByUpdate(tasks);
  if (task) return { draft: null, task };
  const drafts = (list.drafts ?? []).filter((draft) => ownedByChat(draft.mainSession) && OPEN_DRAFT_STATES.has(draft.state));
  return { draft: newestByUpdate(drafts), task: null };
}

// ---- Prompts (prepare a composer; they never send or widen permissions) ----
export function devTaskPlanningPrompt(): string {
  return "请使用 development-tasks Skill（先读取 dev-tasks/SKILL.md），围绕我在聊天中提出的需求开始对齐。每条消息只问我一个问题，能从代码查到的先自己查；开始时调用 dev_task_draft_start，把已定的决策随时写进 draft.md。方案由你和评审角色完成，只有我在卡片中确认后才会生成任务。现在先对齐，不要开始实现。";
}

type PromptSpec = Pick<TaskSpec, "id" | "title" | "status" | "dependsOn"> & Partial<Pick<TaskSpec, "jobs" | "fixRounds" | "blockedReason" | "blockedFrom" | "interruptedFrom" | "testGate">>;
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
    case "blocked": return spec.blockedFrom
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

export function devTaskContinuePrompt(task: { id: string; title: string; targetBranch?: string }): string {
  const directory = `dev-tasks/${task.id}`;
  // Tasks locked to a target branch move through the server-gated pipeline tools.
  const work = task.targetBranch
    ? `这是流水线任务（目标分支 ${task.targetBranch}）：按 dev-tasks/SKILL.md 的“实施流水线”一节，用 dev_task_spec_prepare、dev_task_spec_dispatch、dev_task_spec_job_ended、dev_task_spec_red_check、dev_task_spec_green_check、dev_task_spec_review、dev_task_spec_review_record、dev_task_spec_merge 推进每个子 Spec，并按工具返回的 next 继续。不要用 dev_task_spec_update 修改状态（它只能更新步骤和勾选验收）；验收只凭实际运行的证据勾选。不提交 dev-tasks/，不推送。`
    : "按子 Spec 的依赖顺序继续实施，用 dev_task_spec_update 更新步骤和验收；验收只凭实际运行的证据勾选。不提交 dev-tasks/，不推送。";
  return [
    `继续处理开发任务：${JSON.stringify(task.title)}`,
    "先读取 dev-tasks/SKILL.md，再调用 dev_task_status 读取当前状态，然后核对以下文件与当前代码，不要依赖聊天记忆：",
    ...["task.json", "requirements.md", "plan-review.md", "research.md", "progress.md"].map((name) => `- ${directory}/${name}`),
    work,
  ].join("\n");
}
