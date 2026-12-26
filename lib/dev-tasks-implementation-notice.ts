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
  if (target.mode === "detached") return `${target.reason}. Switch to the target branch before confirming the plan.`;
  const repositories = target.repositories?.length ? `Git repositories in this directory include ${target.repositories.join(", ")}. ` : "";
  return `${target.reason}. After confirmation the main agent works in the main workspace without subagents, worktrees, reviewed merges or parallel work. ${repositories}Open the repository itself as a project and start a new task to use the subagent pipeline. This choice is fixed at confirmation.`;
}
