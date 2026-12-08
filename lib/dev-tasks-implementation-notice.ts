// Client-safe part of how a development task will be carried out (no Node imports: the task tab uses it).
// The detection itself, which runs git, is in dev-tasks-implementation.ts.
export interface ImplementationTarget {
  /** pipeline: sub-agents in worktrees; main: the main agent in the main workspace (no sub-agents, no parallel work); detached: confirmation will refuse. */
  mode: "pipeline" | "main" | "detached";
  branch?: string;
  /** Why the pipeline is not available (mode main/detached). */
  reason?: string;
  /** Git repositories directly inside a folder that is not one (names relative to it). */
  repositories?: string[];
}

/** One sentence for the model / user when the pipeline is not available; null when it is. */
export function targetNotice(target: ImplementationTarget): string | null {
  if (target.mode === "pipeline") return null;
  if (target.mode === "detached") return `${target.reason}：确认方案前请先切换到目标分支，否则无法确认。`;
  const repositories = target.repositories?.length ? `这个目录里有 Git 仓库：${target.repositories.join("、")}。` : "";
  return `${target.reason}，所以任务确认后由主 Agent 在主工作区自己实施：没有子 Agent、worktree、代码审查合并和并行。${repositories}想用子 Agent 流水线，需要把仓库本身作为项目打开后重新发起任务（确认后不能更改）。`;
}
