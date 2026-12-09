import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { acceptanceKey, withLiveDoors, confirmBlockers, confirmPayload, mergeChoicesAfterReload, confirmConflictKind, EMPTY_CHOICES } = await createJiti(import.meta.url).import("./dev-tasks-confirm.ts");

const tc = (id) => ({ id, acceptance: 1, given: "g", when: "w", then: "t", kind: "unit", file: "a.test.mjs" });
const spec = (id, door, cases, acceptance = [`${id} works`]) => ({ id, title: id, door, acceptance, testCases: cases.map(tc) });
const approvedAll = (...specs) => Object.fromEntries(specs.map((item) => [item.id, acceptanceKey(item)]));
const detail = (specs, disputes = [], errors = []) => ({ plan: { specs }, errors, disputes });

test("a one-way spec needs the user's approval of its acceptance criteria; a two-way spec needs none", () => {
  const a = spec("a", "one-way", ["t1", "t2"]), b = spec("b", "two-way", ["t3"]);
  const d = detail([a, b]);
  assert.equal(confirmBlockers(d, EMPTY_CHOICES).length, 1);
  assert.match(confirmBlockers(d, EMPTY_CHOICES)[0], /“a”是单向门，需要你先确认它的验收标准/);
  assert.deepEqual(confirmBlockers(d, { ...EMPTY_CHOICES, approved: approvedAll(a) }), []);
  // Raising b to one-way makes its approval required; lowering a removes its requirement.
  assert.equal(confirmBlockers(d, { ...EMPTY_CHOICES, approved: approvedAll(a), doors: { b: "one-way" } }).length, 1);
  assert.deepEqual(confirmBlockers(d, { ...EMPTY_CHOICES, doors: { a: "two-way" } }), []);
});

test("an approval is of the acceptance criteria that were shown: changing one makes it stale", () => {
  const before = spec("a", "one-way", ["t1"], ["可以导出"]);
  const approved = { ...EMPTY_CHOICES, approved: approvedAll(before) };
  assert.deepEqual(confirmBlockers(detail([before]), approved), []);
  const changed = spec("a", "one-way", ["t1"], ["可以导出", "导出有进度"]);
  assert.equal(confirmBlockers(detail([changed]), approved).length, 1);
  assert.deepEqual(mergeChoicesAfterReload(approved, detail([changed])).approved, {}, "a reload with changed criteria drops the approval");
  assert.deepEqual(mergeChoicesAfterReload(approved, detail([before])).approved, approved.approved);
  // The test cases are machine-facing: editing them does not touch the approval.
  assert.deepEqual(confirmBlockers(detail([spec("a", "one-way", ["t1", "t2", "t3"], ["可以导出"])]), approved), []);
});

test("every dispute needs a non-empty ruling and plan errors block confirmation", () => {
  const d = detail([], [{ id: "i1", severity: "critical", text: "x" }]);
  assert.equal(confirmBlockers(d, EMPTY_CHOICES).length, 1);
  assert.equal(confirmBlockers(d, { ...EMPTY_CHOICES, rulings: { i1: "   " } }).length, 1);
  assert.deepEqual(confirmBlockers(d, { ...EMPTY_CHOICES, rulings: { i1: "保留" } }), []);
  assert.equal(confirmBlockers({ plan: null, errors: ["bad"], disputes: [] }, EMPTY_CHOICES).length, 2);
});

test("the payload sends changed doors, approved specs and trimmed rulings", () => {
  const a = spec("a", "one-way", ["t1"]), b = spec("b", "two-way", ["t2"]), c = spec("c", "two-way", []), d2 = spec("d", "one-way", []);
  const d = detail([a, b, c, d2], [{ id: "i1", severity: "important", text: "x" }]);
  const payload = confirmPayload(d, { doors: { b: "one-way" }, approved: approvedAll(a, b), rulings: { i1: "  采纳作者  " } });
  assert.deepEqual(payload.doors, { b: "one-way" });
  assert.deepEqual(payload.approvedTestCases, { a: true, b: true }, "d is one-way but not approved: it is not sent");
  assert.deepEqual(payload.rulings, { i1: "采纳作者" });
});

test("reloading keeps only choices whose spec or dispute still exists and whose criteria are unchanged", () => {
  const a = spec("a", "one-way", ["t1"]);
  const choices = { doors: { a: "two-way", gone: "one-way", b: "one-way" }, approved: { ...approvedAll(a), gone: "[]" }, rulings: { i1: "keep", "i-old": "drop" } };
  // b's plan door is now one-way, so its override is no longer a change.
  const next = detail([a, spec("b", "one-way", [])], [{ id: "i1", severity: "critical", text: "x" }]);
  assert.deepEqual(mergeChoicesAfterReload(choices, next), { doors: { a: "two-way" }, approved: approvedAll(a), rulings: { i1: "keep" } });
});

test("409 messages are classified by the core's wording", () => {
  assert.equal(confirmConflictKind("方案在提交确认后被修改，请重新评审后再确认"), "plan-modified");
  assert.equal(confirmConflictKind("This project has reached the 200-task limit"), "task-limit");
  assert.equal(confirmConflictKind("Draft changed; reload and retry"), "stale");
});

test("a revision keeps a live one-way spec one-way until the user lowers it", () => {
  const detail = { plan: { specs: [{ id: "a", title: "A", door: "two-way", testCases: [{ id: "t1" }] }, { id: "b", title: "B", door: "two-way", testCases: [] }] }, errors: [], disputes: [] };
  const live = { specs: [{ id: "a", door: "one-way", status: "merged" }, { id: "b", door: "one-way", status: "dropped" }] };
  const view = withLiveDoors(detail, live);
  assert.equal(view.plan.specs[0].door, "one-way");
  assert.equal(view.plan.specs[1].door, "two-way", "a dropped live spec no longer holds its door");
  assert.equal(confirmBlockers(view, EMPTY_CHOICES).length, 1);
  assert.deepEqual(confirmBlockers(view, { ...EMPTY_CHOICES, doors: { a: "two-way" } }), []);
  assert.equal(withLiveDoors(detail, null), detail);
});
