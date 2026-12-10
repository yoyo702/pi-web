// "Hands-off" (无人介入): after the alignment is clear the person can leave the rest to the agents. The switch is
// theirs alone (web PATCH on the draft or the task; no tool sets it) and covers three actions that otherwise wait for
// them: confirming the plan (from the recommended answers), approving a one-way spec after its review, and
// completing the task. Everything else that needs a person still stops the run: a spent budget, a blocked or
// conflicting spec, a failed review, a dirty target, a final review that cannot complete. Server side (runs git).
import { execFileSync } from "node:child_process";
import type { Dispute } from "./dev-tasks-types";
import { recommendedRuling } from "./dev-tasks-confirm";

export interface AutoConfirmChoices { doors: Record<string, never>; approvedTestCases: Record<string, true>; rulings: Record<string, string> }

/** What the confirm view would send untouched: the plan's own doors, every one-way spec approved, recommended rulings. */
export function autoConfirmChoices(plan: { specs: Array<{ id: string; door: string }> }, disputes: Dispute[]): AutoConfirmChoices {
  return {
    doors: {},
    approvedTestCases: Object.fromEntries(plan.specs.filter((spec) => spec.door === "one-way").map((spec) => [spec.id, true as const])),
    rulings: Object.fromEntries(disputes.map((item) => [item.id, recommendedRuling(item)])),
  };
}

/** The target branch's HEAD for the completion gate; null when unreadable (the gate then refuses). */
export function targetHead(task: { targetPath?: string; targetBranch?: string }): string | null {
  if (typeof task.targetPath !== "string" || typeof task.targetBranch !== "string") return null;
  try { return execFileSync("git", ["--no-optional-locks", "-C", task.targetPath, "rev-parse", "--verify", "--quiet", `refs/heads/${task.targetBranch}^{commit}`], { encoding: "utf8", timeout: 10_000 }).trim() || null; }
  catch { return null; }
}
