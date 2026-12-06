// Pure rules of the plan confirmation view (components/DevTasksTab.tsx). Mirrors the checks of
// server/dev-tasks/drafts.cjs `confirmDraft`, so the button is only enabled when the server would accept.
import type { DevTaskDoor, DraftDetail, PlanSpec } from "./dev-tasks-types";

export interface ConfirmChoices {
  /** Door overrides, only where they differ from the plan's door. */
  doors: Record<string, DevTaskDoor>;
  /** Ticked ("通过") test-case ids per spec id. */
  ticks: Record<string, string[]>;
  /** Ruling text per dispute id. */
  rulings: Record<string, string>;
}

/**
 * A revision never lowers a door on its own (server `confirmation()` defaultDoor): a live spec that is
 * one-way stays one-way even if the revised plan says two-way, unless the user lowers it explicitly.
 * Returns the detail with those plan doors raised, so the view measures overrides from the same default.
 */
export function withLiveDoors<T extends Pick<DraftDetail, "plan">>(detail: T, live: { specs?: Array<{ id: string; door?: DevTaskDoor; status?: string }> } | null): T {
  if (!detail.plan || !live?.specs?.length) return detail;
  const oneWay = new Set(live.specs.filter((spec) => spec.door === "one-way" && spec.status !== "dropped" && spec.status !== "cancelled").map((spec) => spec.id));
  if (!detail.plan.specs.some((spec) => oneWay.has(spec.id) && spec.door !== "one-way")) return detail;
  return { ...detail, plan: { ...detail.plan, specs: detail.plan.specs.map((spec) => oneWay.has(spec.id) ? { ...spec, door: "one-way" as const } : spec) } };
}

export const EMPTY_CHOICES: ConfirmChoices = { doors: {}, ticks: {}, rulings: {} };

export const finalDoor = (spec: PlanSpec, choices: ConfirmChoices): DevTaskDoor => choices.doors[spec.id] ?? spec.door;
export const tickedCount = (spec: PlanSpec, choices: ConfirmChoices) => spec.testCases.filter((item) => choices.ticks[spec.id]?.includes(item.id)).length;
export const allTicked = (spec: PlanSpec, choices: ConfirmChoices) => tickedCount(spec, choices) === spec.testCases.length;

/** Why "确认方案" is disabled; empty when the confirmation can be submitted. */
export function confirmBlockers(detail: Pick<DraftDetail, "plan" | "errors" | "disputes">, choices: ConfirmChoices): string[] {
  const blockers: string[] = [];
  if (!detail.plan) blockers.push("方案文件不存在或无法读取");
  if (detail.errors.length) blockers.push("方案校验未通过");
  for (const spec of detail.plan?.specs ?? []) {
    if (finalDoor(spec, choices) === "one-way" && !allTicked(spec, choices)) blockers.push(`“${spec.title}”是单向门，还有 ${spec.testCases.length - tickedCount(spec, choices)} 个测试用例未通过`);
  }
  const missing = detail.disputes.filter((item) => !choices.rulings[item.id]?.trim()).length;
  if (missing) blockers.push(`还有 ${missing} 个分歧需要你的裁决`);
  return blockers;
}

/** PATCH action:"confirm" fields. Approval is per spec (every case ticked); two-way specs without cases are skipped. */
export function confirmPayload(detail: Pick<DraftDetail, "plan" | "disputes">, choices: ConfirmChoices) {
  const specs = detail.plan?.specs ?? [];
  return {
    doors: Object.fromEntries(specs.filter((spec) => finalDoor(spec, choices) !== spec.door).map((spec) => [spec.id, finalDoor(spec, choices)])),
    approvedTestCases: Object.fromEntries(specs
      .filter((spec) => allTicked(spec, choices) && (finalDoor(spec, choices) === "one-way" || spec.testCases.length > 0))
      .map((spec) => [spec.id, true as const])),
    rulings: Object.fromEntries(detail.disputes.map((item) => [item.id, (choices.rulings[item.id] ?? "").trim()])),
  };
}

/** After reloading a changed plan, keep every choice that still refers to something in it. */
export function mergeChoicesAfterReload(choices: ConfirmChoices, next: Pick<DraftDetail, "plan" | "disputes">): ConfirmChoices {
  const specs = new Map((next.plan?.specs ?? []).map((spec) => [spec.id, spec]));
  const disputeIds = new Set(next.disputes.map((item) => item.id));
  return {
    doors: Object.fromEntries(Object.entries(choices.doors).filter(([id, door]) => specs.has(id) && specs.get(id)!.door !== door)),
    ticks: Object.fromEntries(Object.entries(choices.ticks).flatMap(([id, caseIds]) => {
      const spec = specs.get(id);
      const kept = spec ? caseIds.filter((caseId) => spec.testCases.some((item) => item.id === caseId)) : [];
      return kept.length ? [[id, kept]] : [];
    })),
    rulings: Object.fromEntries(Object.entries(choices.rulings).filter(([id]) => disputeIds.has(id))),
  };
}

export type ConfirmConflict = "plan-modified" | "task-limit" | "stale";
/** Classifies a 409 from `confirm` / `draft-state` by the core's message. */
export function confirmConflictKind(message: string): ConfirmConflict {
  if (message.includes("方案在提交确认后被修改")) return "plan-modified";
  if (/task limit/i.test(message)) return "task-limit";
  return "stale";
}
