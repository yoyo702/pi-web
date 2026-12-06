import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { confirmBlockers, confirmPayload, mergeChoicesAfterReload, confirmConflictKind, EMPTY_CHOICES } = await createJiti(import.meta.url).import("./dev-tasks-confirm.ts");

const tc = (id) => ({ id, acceptance: 1, given: "g", when: "w", then: "t", kind: "unit", file: "a.test.mjs" });
const spec = (id, door, cases) => ({ id, title: id, door, testCases: cases.map(tc) });
const detail = (specs, disputes = [], errors = []) => ({ plan: { specs }, errors, disputes });

test("one-way specs need every test case ticked; two-way specs can be skipped", () => {
  const d = detail([spec("a", "one-way", ["t1", "t2"]), spec("b", "two-way", ["t3"])]);
  assert.equal(confirmBlockers(d, EMPTY_CHOICES).length, 1);
  assert.equal(confirmBlockers(d, { ...EMPTY_CHOICES, ticks: { a: ["t1"] } }).length, 1);
  assert.deepEqual(confirmBlockers(d, { ...EMPTY_CHOICES, ticks: { a: ["t1", "t2"] } }), []);
  // Raising b to one-way makes its case required too; lowering a removes its requirement.
  assert.equal(confirmBlockers(d, { ...EMPTY_CHOICES, ticks: { a: ["t1", "t2"] }, doors: { b: "one-way" } }).length, 1);
  assert.deepEqual(confirmBlockers(d, { ...EMPTY_CHOICES, doors: { a: "two-way" } }), []);
});

test("every dispute needs a non-empty ruling and plan errors block confirmation", () => {
  const d = detail([], [{ id: "i1", severity: "critical", text: "x" }]);
  assert.equal(confirmBlockers(d, EMPTY_CHOICES).length, 1);
  assert.equal(confirmBlockers(d, { ...EMPTY_CHOICES, rulings: { i1: "   " } }).length, 1);
  assert.deepEqual(confirmBlockers(d, { ...EMPTY_CHOICES, rulings: { i1: "保留" } }), []);
  assert.equal(confirmBlockers({ plan: null, errors: ["bad"], disputes: [] }, EMPTY_CHOICES).length, 2);
});

test("the payload sends changed doors, fully ticked specs and trimmed rulings", () => {
  const d = detail([spec("a", "one-way", ["t1"]), spec("b", "two-way", ["t2"]), spec("c", "two-way", []), spec("d", "one-way", [])], [{ id: "i1", severity: "important", text: "x" }]);
  const payload = confirmPayload(d, { doors: { b: "one-way" }, ticks: { a: ["t1"], b: ["t2"] }, rulings: { i1: "  采纳作者  " } });
  assert.deepEqual(payload.doors, { b: "one-way" });
  assert.deepEqual(payload.approvedTestCases, { a: true, b: true, d: true });
  assert.deepEqual(payload.rulings, { i1: "采纳作者" });
});

test("reloading keeps only choices whose spec, case or dispute still exists", () => {
  const choices = { doors: { a: "two-way", gone: "one-way", b: "one-way" }, ticks: { a: ["t1", "t-old"], gone: ["t9"] }, rulings: { i1: "keep", "i-old": "drop" } };
  // b's plan door is now one-way, so its override is no longer a change.
  const next = detail([spec("a", "one-way", ["t1"]), spec("b", "one-way", [])], [{ id: "i1", severity: "critical", text: "x" }]);
  assert.deepEqual(mergeChoicesAfterReload(choices, next), { doors: { a: "two-way" }, ticks: { a: ["t1"] }, rulings: { i1: "keep" } });
});

test("409 messages are classified by the core's wording", () => {
  assert.equal(confirmConflictKind("方案在提交确认后被修改，请重新评审后再确认"), "plan-modified");
  assert.equal(confirmConflictKind("This project has reached the 200-task limit"), "task-limit");
  assert.equal(confirmConflictKind("Draft changed; reload and retry"), "stale");
});
