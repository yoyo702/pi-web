// Pure rules of the plan confirmation view (components/DevTasksTab.tsx). Mirrors the checks of
// server/dev-tasks/drafts.cjs `confirmDraft`, so the button is only enabled when the server would accept.
import type { DevTaskDoor, DraftDetail, PlanSpec } from "./dev-tasks-types";

export interface ConfirmChoices {
  /** Door overrides, only where they differ from the plan's door. */
  doors: Record<string, DevTaskDoor>;
  /**
   * One-way specs the user approved: spec id → fingerprint of the acceptance criteria that were shown. The user
   * approves what the spec delivers (its acceptance criteria), not the machine-facing test cases; a changed
   * criterion makes the approval stale.
   */
  approved: Record<string, string>;
  /** Ruling text per dispute id. */
  rulings: Record<string, string>;
}

export const EMPTY_CHOICES: ConfirmChoices = { doors: {}, approved: {}, rulings: {} };

/** A spec's approval key: changes whenever its acceptance criteria do. */
export const acceptanceKey = (spec: Pick<PlanSpec, "acceptance">) => JSON.stringify(spec.acceptance ?? []);
export const isApproved = (spec: PlanSpec, choices: ConfirmChoices) => choices.approved[spec.id] === acceptanceKey(spec);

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

export const finalDoor = (spec: PlanSpec, choices: ConfirmChoices): DevTaskDoor => choices.doors[spec.id] ?? spec.door;

/** Why "确认方案" is disabled; empty when the confirmation can be submitted. */
export function confirmBlockers(detail: Pick<DraftDetail, "plan" | "errors" | "disputes">, choices: ConfirmChoices): string[] {
  const blockers: string[] = [];
  if (!detail.plan) blockers.push("方案文件不存在或无法读取");
  if (detail.errors.length) blockers.push("方案校验未通过");
  for (const spec of detail.plan?.specs ?? []) {
    if (finalDoor(spec, choices) === "one-way" && !isApproved(spec, choices)) blockers.push(`“${spec.title}”是单向门，需要你先确认它的验收标准`);
  }
  const missing = detail.disputes.filter((item) => !choices.rulings[item.id]?.trim()).length;
  if (missing) blockers.push(`还有 ${missing} 个分歧需要你的裁决`);
  return blockers;
}

/** PATCH action:"confirm" fields. The server asks only that every one-way spec is approved (the key name is historical). */
export function confirmPayload(detail: Pick<DraftDetail, "plan" | "disputes">, choices: ConfirmChoices) {
  const specs = detail.plan?.specs ?? [];
  return {
    doors: Object.fromEntries(specs.filter((spec) => finalDoor(spec, choices) !== spec.door).map((spec) => [spec.id, finalDoor(spec, choices)])),
    approvedTestCases: Object.fromEntries(specs.filter((spec) => isApproved(spec, choices)).map((spec) => [spec.id, true as const])),
    rulings: Object.fromEntries(detail.disputes.map((item) => [item.id, (choices.rulings[item.id] ?? "").trim()])),
  };
}

/** After reloading a changed plan, keep every choice that still refers to something in it (an approval only while its acceptance criteria are unchanged). */
export function mergeChoicesAfterReload(choices: ConfirmChoices, next: Pick<DraftDetail, "plan" | "disputes">): ConfirmChoices {
  const specs = new Map((next.plan?.specs ?? []).map((spec) => [spec.id, spec]));
  const disputeIds = new Set(next.disputes.map((item) => item.id));
  return {
    doors: Object.fromEntries(Object.entries(choices.doors).filter(([id, door]) => specs.has(id) && specs.get(id)!.door !== door)),
    approved: Object.fromEntries(Object.entries(choices.approved).filter(([id, key]) => specs.has(id) && acceptanceKey(specs.get(id)!) === key)),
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
