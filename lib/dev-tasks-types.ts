// Shared types for the dev-tasks core (server/dev-tasks/*.cjs), the /api/development-tasks
// responses and the Pi chat prompts. Keep field names identical to the core's normalize functions.
// v1 task types are copied here so lib/development-tasks.ts can be deleted.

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
export type DevTaskSpecStatus = "pending" | "in_progress" | "completed" | "blocked";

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
}
export interface TaskDecision { at: string; kind: "door" | "tests" | "ruling" | "confirm"; specId?: string; detail: string; by: "user" | "agent" }
export interface TaskV2 {
  schemaVersion: 2;
  id: string;
  title: string;
  status: DevTaskStatus;
  // review/merge/docs are reserved for later phases; the core currently writes implementation|done.
  stage: "implementation" | "review" | "merge" | "docs" | "done";
  mainSession: DevTaskMainSession;
  size: DevTaskSize;
  roles: DevTaskRoles;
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
  return task.status === "review" && task.specs.every((spec) => spec.status === "completed"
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

export function devTaskContinuePrompt(task: { id: string; title: string }): string {
  const directory = `dev-tasks/${task.id}`;
  return [
    `继续处理开发任务：${JSON.stringify(task.title)}`,
    "先读取 dev-tasks/SKILL.md，再调用 dev_task_status 读取当前状态，然后核对以下文件与当前代码，不要依赖聊天记忆：",
    ...["task.json", "requirements.md", "plan-review.md", "research.md", "progress.md"].map((name) => `- ${directory}/${name}`),
    "按子 Spec 的依赖顺序继续实施，用 dev_task_spec_update 更新步骤和验收；验收只凭实际运行的证据勾选。不提交 dev-tasks/，不推送。",
  ].join("\n");
}
