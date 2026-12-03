export const DEVELOPMENT_TASK_STATUSES = ["planned", "in_progress", "blocked", "review", "completed"] as const;
export type DevelopmentTaskStatus = typeof DEVELOPMENT_TASK_STATUSES[number];
export const DEVELOPMENT_TASK_LABELS: Record<DevelopmentTaskStatus, string> = {
  planned: "待开始", in_progress: "开发中", blocked: "受阻", review: "待验收", completed: "已完成",
};
export const DEVELOPMENT_TASK_DOCUMENTS = ["requirements", "research", "progress", "summary"] as const;
export type DevelopmentTaskDocument = typeof DEVELOPMENT_TASK_DOCUMENTS[number];
export const DEVELOPMENT_TASK_DOCUMENT_LABELS: Record<DevelopmentTaskDocument, string> = {
  requirements: "需求与验收", research: "调查与方案", progress: "进度与验证", summary: "完结总结",
};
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
export interface DevelopmentTaskRecord extends DevelopmentTask { version: string }
export interface DevelopmentTaskList {
  cwd: string;
  directory: string;
  initialized: boolean;
  tasks: DevelopmentTaskRecord[];
  warnings: string[];
}
export interface DevelopmentTaskFile { path: string; content: string; version: string }

export function developmentTaskProgress(task: DevelopmentTask) {
  return { done: task.checklist.filter((item) => item.done).length, total: task.checklist.length };
}

/** Only claim a chat association when the stored engine and actual ID match. */
export function developmentTasksForChat(tasks: DevelopmentTaskRecord[], engine: DevelopmentTaskEngine, sessionId: string | null, taskId?: string) {
  return tasks.filter((task) => task.id === taskId || (sessionId && task.sessions.some((session) => session.engine === engine && session.id === sessionId)) || (!task.sessions.length && task.status !== "completed"));
}

/** Pi has one fixed tab; recover its task identity from a restored handoff draft. */
export function developmentTaskIdFromPrompt(prompt: string): string | null {
  if (!/^(继续处理开发任务|整理完结总结)：/.test(prompt) || !prompt.includes("先读取 dev-notes/SKILL.md")) return null;
  return /^- dev-notes\/([a-z0-9][a-z0-9_-]{0,89})\/task\.json$/m.exec(prompt)?.[1] ?? null;
}

export function developmentTaskPlanningPrompt(): string {
  return "请使用 development-tasks Skill（先读取 dev-notes/SKILL.md），围绕我在聊天中提出的需求一起讨论。先结合当前代码梳理目标、范围、任务拆分和可验证的验收标准；这些内容由你整理，不要求我填表。先在聊天里给出方案，只有我明确确认生成任务后，才创建 dev-notes 下的任务记录。现在先讨论，不要创建任务，也不要自动开始实现。";
}

/** Handoffs prepare a new composer, and never send or inherit a provider's permissions. */
export function developmentTaskPrompt(task: DevelopmentTask, summarize = false): string {
  const directory = `dev-notes/${task.id}`;
  return [
    `${summarize ? "整理完结总结" : "继续处理开发任务"}：${JSON.stringify(task.title)}`,
    "先读取 dev-notes/SKILL.md，然后读取以下任务文件并核对当前代码：",
    ...["task.json", "requirements.md", "research.md", "progress.md"].map((name) => `- ${directory}/${name}`),
    ...(!task.checklist.length ? ["这是待梳理的任务。先根据用户原始需求与当前代码梳理目标、范围和可验证的验收项，写入 requirements.md 与 task.json；不要要求用户自行填写这些文档。仅在缺少影响结果的关键信息时提问。需求清楚后继续完成本次工作。"] : []),
    task.nextAction ? `记录的下一步：${task.nextAction}` : "根据需求、当前代码与未完成验收项确定下一步。",
    summarize
      ? `把实现结果、重要决策、验证证据和剩余限制整理到 ${directory}/summary.md。需要长期维护的正式文档按本次任务的授权范围更新；不要把过程记录加入 Git，也不要自动提交。`
      : "完成任务范围内的工作，按真实证据更新验收项、状态和下一步。区分开发步骤完成、检查通过与 Agent 运行结束，不根据回复或进程退出推断验收通过。",
    "使用 node dev-notes/task.cjs 更新任务，避免覆盖其他会话的修改。保留项目现有指令和当前会话的权限设置。",
  ].join("\n");
}
