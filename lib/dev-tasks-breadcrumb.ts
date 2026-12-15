// The per-turn state breadcrumb of the development-tasks flow (Trellis-style): a few lines for the
// chat's current draft/task state, sent as a hidden message when it changes, so the model does not
// have to remember a long Skill. Details stay in dev-tasks-guides.ts (`dev_task_guide {topic}`).
import type { DraftRecord, TaskSpec, TaskV2 } from "./dev-tasks-types";
import { GUIDE_TOPICS, type GuideTopic } from "./dev-tasks-guides";

type Draft = Pick<DraftRecord, "id" | "title" | "state" | "revisionOf" | "autonomy">;
type Task = Pick<TaskV2, "id" | "title" | "status" | "stage" | "specs" | "paused" | "targetBranch" | "autoAdvance" | "finalReview" | "autonomy" | "workspace">;

/** What the model should do in each draft state; every line names real tools (checked by a test). */
export const DRAFT_STAGE_LINES: Record<string, { lines: string[]; topics: GuideTopic[] }> = {
  aligning: { topics: ["align"], lines: [
    "对齐中：先从代码找答案，只问会改变结果的问题；3–5 个相关问题放在一条消息里，每个附“建议：…”。",
    "目标清楚后用 dev_task_draft_state {title} 起真实任务名（占位名不能离开对齐）。",
    "每答完一批，把决定写进 draft.md（标 用户定 / AI 定）。对齐完成后先派 reviewer 角色（dev_task_run_role）找缺口。",
    "不要开始实现。",
  ] },
  planning: { topics: ["plan"], lines: [
    "方案编写：dev_task_run_role {role: \"author\"} 写 plan.json（task 里只给路径与要求，服务器会附上 plan.json 契约）；用 tianforge_subagent_result 等待。",
    "不要自己改 plan.json 来掩盖问题；校验错误交还 author。",
  ] },
  reviewing: { topics: ["plan", "handover"], lines: [
    "方案评审：dev_task_run_role {role: \"reviewer\"}，用 dev_task_plan_review_record 记录每一轮（最多 3 轮）。",
    "仍有 critical/important 问题：dev_task_draft_state {state: \"planning\"} 让 author 修改或反驳，再评审。",
    "评审完成后 dev_task_plan_ready；成功后请用户在卡片中确认并停下。",
  ] },
  awaiting_confirmation: { topics: ["handover"], lines: [
    "方案已交给用户，等用户在卡片中确认。不要声称已确认，不要改草稿，不要开始实现。用户退回时草稿会回到 planning/reviewing。",
  ] },
};

const RULES = "需要 version、完整记录或不确定状态时调用 dev_task_status（写操作会返回新 version）；只有用户能确认方案和确认完成；不提交 dev-tasks/，不推送。";
const MAX_SPECS = 6;

const topicsHint = (topics: GuideTopic[]) => `详细规则：${topics.map((topic) => `dev_task_guide {topic: "${topic}"}`).join("、")}`;

function taskBlock(task: Task, next: (spec: TaskSpec) => string): string {
  const pipeline = Boolean(task.targetBranch);
  const lines = [`任务 ${task.id}「${task.title}」 · ${pipeline ? `流水线（目标分支 ${task.targetBranch}）` : "主工作区实施"} · 阶段 ${task.stage} · 状态 ${task.status}`];
  const topics: GuideTopic[] = [];
  if (task.workspace === "main") lines.push("实施环境是主工作区：子 Spec 一个接一个在用户的项目目录里做，不建 worktree；一次只准备一个子 Spec，目标工作区要保持干净（有未提交改动就停下告诉用户）。");
  if (task.autonomy === "hands-off") lines.push("无人介入：用户已把剩下的交给你。单向门通过审查后服务器自动通过；全部完成后写好 summary.md，用 dev_task_finish 完成任务，不要等用户确认。预算用完、受阻、冲突、审查未通过、目标工作区不干净仍然停下并告诉用户。");
  if (task.paused) {
    lines.push(task.paused.reason === "revision"
      ? `需求修订中（草稿 ${task.paused.draftId ?? "未知"}）：按修订草稿走对齐、方案与评审；用户确认或放弃修订前不要推进子 Spec。`
      : `任务已暂停（${task.paused.reason === "budget" ? "预算用完" : "用户暂停"}）：停下并告诉用户原因，不要准备、派发、审查或合并。`);
    topics.push("control");
  } else if (task.status === "cancelled" || task.status === "reverted") {
    lines.push("任务已取消或已整体撤回：只读，不要推进。");
  } else if (!pipeline) {
    lines.push("在主工作区按 dependsOn 顺序逐个子 Spec 实施：先写并确认失败的测试，再实现；每完成一个开发步骤就立即 dev_task_spec_update 记录（用户在卡片上看的就是这份记录，不要攒到最后）；验收项只在有命令证据时才勾选；全部完成后请用户确认完成。");
    topics.push("implement");
  } else {
    const open = task.specs.filter((spec) => spec.status !== "merged" && spec.status !== "dropped");
    if (open.length) {
      lines.push(`按每个子 Spec 的 next 推进（服务器会拒绝乱序的步骤），遇到 blocked / conflict / review_failed / awaiting_approval / rejected 停下交给用户：`);
      for (const spec of open.slice(0, MAX_SPECS)) lines.push(`- ${spec.id} [${spec.status}] → ${next(spec)}`);
      if (open.length > MAX_SPECS) lines.push(`- …另有 ${open.length - MAX_SPECS} 个未合并子 Spec（dev_task_status 查看）`);
      topics.push("pipeline");
    } else {
      const blocked = task.finalReview?.blockedReason;
      lines.push(blocked ? `整体审查受阻：${blocked}。停下并告诉用户，只有用户能按现状接受或改需求。` : "全部子 Spec 已合并：做整体审查（dev_task_final_review → dev_task_final_review_record），记录裁定，写 summary.md，再请用户确认完成。");
      topics.push("closing");
    }
    if (task.autoAdvance) lines.push("以【自动推进】开头的消息是自动唤醒：先 dev_task_status，只处理列出的原因。");
  }
  return [...lines, topicsHint(topics.length ? topics : ["control"])].join("\n");
}

function draftBlock(draft: Draft): string {
  const stage = DRAFT_STAGE_LINES[draft.state];
  if (!stage) return `草稿 ${draft.id}「${draft.title}」 · 状态 ${draft.state}`;
  const mode = draft.autonomy === "hands-off"
    ? "无人介入已开启（用户选的）：plan_ready 通过后服务器会自动确认方案并创建任务，你接着直接实施，不用等用户。"
    : draft.state === "aligning" ? "对齐清楚后告诉用户：想让剩下的全部自动完成、不再需要他介入，可以在任务卡片里打开“无人介入”（只有用户能打开，你不能替他开，也不要自己决定）。" : null;
  return [`${draft.revisionOf ? "修订草稿" : "草稿"} ${draft.id}「${draft.title}」 · 状态 ${draft.state}`, ...stage.lines, ...(mode ? [mode] : []), topicsHint(stage.topics)].join("\n");
}

const OPEN_DRAFT = new Set(Object.keys(DRAFT_STAGE_LINES));
const ENDED_TASK = new Set(["completed", "cancelled", "reverted"]);
const MAX_BLOCKS = 3;

/**
 * Text for this chat's open drafts and tasks, or null when it has none (then nothing is injected and
 * a chat that never uses the flow pays nothing). `next` is the pipeline's per-spec next-step hint.
 */
export function stageBreadcrumb(input: { drafts: Draft[]; tasks: Task[]; next: (task: Task, spec: TaskSpec) => string }): string | null {
  const blocks = [
    ...input.tasks.filter((task) => !ENDED_TASK.has(task.status)).map((task) => taskBlock(task, (spec) => input.next(task, spec))),
    ...input.drafts.filter((draft) => OPEN_DRAFT.has(draft.state)).map(draftBlock),
  ].slice(0, MAX_BLOCKS);
  if (!blocks.length) return null;
  return `<dev-task-state>\n${blocks.join("\n\n")}\n${RULES}\n</dev-task-state>`;
}

export { GUIDE_TOPICS };
