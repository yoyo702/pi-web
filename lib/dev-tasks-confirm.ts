// Pure rules of the plan confirmation view (components/DevTasksTab.tsx). Mirrors the checks of
// server/dev-tasks/drafts.cjs `confirmDraft`, so the button is only enabled when the server would accept.
import type { DevTaskDoor, Dispute, DraftDetail, PlanSpec } from "./dev-tasks-types";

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
  /** "main": run the specs one after another in the project's own workspace instead of in worktrees. */
  workspace?: "main";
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

export interface RulingOption { key: "adopt" | "handle" | "as-is"; label: string; text: string; recommended: boolean }
const clip = (value: string, limit: number) => (value.length > limit ? `${value.slice(0, limit - 1)}…` : value);
/**
 * Ready-made answers for a dispute (an issue the reviewer and the author could not settle), the recommended one
 * first. Confirming without touching a dispute records the recommendation, so the person only decides where
 * they disagree: the author's answer when there is one, otherwise "handle it during implementation".
 */
export function rulingOptions(dispute: Dispute): RulingOption[] {
  const reply = dispute.lastReply;
  const handle: RulingOption = { key: "handle", label: "实施时按评审意见处理", text: clip(`实施时按评审意见处理：${dispute.text}`, 1900), recommended: !reply };
  const asIs: RulingOption = { key: "as-is", label: "按方案现状实施，接受这个风险", text: clip(`按方案现状实施，接受这个风险：${dispute.text}`, 1900), recommended: false };
  if (!reply) return [handle, asIs];
  const adopt: RulingOption = reply.action === "changed"
    ? { key: "adopt", label: "采纳作者的修改", text: clip(`采纳作者的修改：${reply.note}`, 1900), recommended: true }
    : { key: "adopt", label: "采纳作者的反驳，按方案现状实施", text: clip(`采纳作者的反驳，按方案现状实施：${reply.note}`, 1900), recommended: true };
  return reply.action === "changed" ? [adopt, handle, asIs] : [adopt, handle];
}
export const recommendedRuling = (dispute: Dispute) => (rulingOptions(dispute).find((option) => option.recommended) ?? rulingOptions(dispute)[0]).text;
/** What would be recorded for a dispute: the person's text, else the recommendation. */
export const rulingOf = (dispute: Dispute, choices: ConfirmChoices) => choices.rulings[dispute.id] ?? recommendedRuling(dispute);

export const finalDoor = (spec: PlanSpec, choices: ConfirmChoices): DevTaskDoor => choices.doors[spec.id] ?? spec.door;

/** Why "确认方案" is disabled; empty when the confirmation can be submitted. */
export function confirmBlockers(detail: Pick<DraftDetail, "plan" | "errors" | "disputes">, choices: ConfirmChoices): string[] {
  const blockers: string[] = [];
  if (!detail.plan) blockers.push("方案文件不存在或无法读取");
  if (detail.errors.length) blockers.push("方案校验未通过");
  for (const spec of detail.plan?.specs ?? []) {
    if (finalDoor(spec, choices) === "one-way" && !isApproved(spec, choices)) blockers.push(`“${spec.title}”是单向门，需要你先确认它的验收标准`);
  }
  // Only when the person cleared the recommended text: an untouched dispute carries the recommendation.
  const missing = detail.disputes.filter((item) => !rulingOf(item, choices).trim()).length;
  if (missing) blockers.push(`还有 ${missing} 个分歧的裁决被清空了：选一个处理方式，或写上你的裁决`);
  return blockers;
}

type WorkspaceDetail = Pick<DraftDetail, "plan" | "disputes"> & Partial<Pick<DraftDetail, "target" | "draft">>;
/** Whether the confirm view offers the "where it runs" choice at all: a full plan on a pipeline target, not a revision. */
export function offersWorkspaceChoice(detail: WorkspaceDetail): boolean {
  return detail.plan?.size === "full" && detail.target?.mode === "pipeline" && !detail.draft?.revisionOf;
}

/** PATCH action:"confirm" fields. The server asks only that every one-way spec is approved (the key name is historical). */
export function confirmPayload(detail: WorkspaceDetail, choices: ConfirmChoices) {
  const specs = detail.plan?.specs ?? [];
  return {
    doors: Object.fromEntries(specs.filter((spec) => finalDoor(spec, choices) !== spec.door).map((spec) => [spec.id, finalDoor(spec, choices)])),
    approvedTestCases: Object.fromEntries(specs.filter((spec) => isApproved(spec, choices)).map((spec) => [spec.id, true as const])),
    rulings: Object.fromEntries(detail.disputes.map((item) => [item.id, rulingOf(item, choices).trim()])),
    // A hidden choice (the reloaded plan no longer offers it) is never sent.
    ...(choices.workspace === "main" && offersWorkspaceChoice(detail) ? { workspace: "main" as const } : {}),
  };
}

/** After reloading a changed plan, keep every choice that still refers to something in it (an approval only while its acceptance criteria are unchanged). */
export function mergeChoicesAfterReload(choices: ConfirmChoices, next: WorkspaceDetail): ConfirmChoices {
  const specs = new Map((next.plan?.specs ?? []).map((spec) => [spec.id, spec]));
  const disputeIds = new Set(next.disputes.map((item) => item.id));
  return {
    doors: Object.fromEntries(Object.entries(choices.doors).filter(([id, door]) => specs.has(id) && specs.get(id)!.door !== door)),
    approved: Object.fromEntries(Object.entries(choices.approved).filter(([id, key]) => specs.has(id) && acceptanceKey(specs.get(id)!) === key)),
    rulings: Object.fromEntries(Object.entries(choices.rulings).filter(([id]) => disputeIds.has(id))),
    ...(choices.workspace && offersWorkspaceChoice(next) ? { workspace: choices.workspace } : {}),
  };
}

export type ConfirmConflict = "plan-modified" | "task-limit" | "stale";
/** Classifies a 409 from `confirm` / `draft-state` by the core's message. */
export function confirmConflictKind(message: string): ConfirmConflict {
  if (message.includes("方案在提交确认后被修改")) return "plan-modified";
  if (/task limit/i.test(message)) return "task-limit";
  return "stale";
}
