import test from "node:test";
import assert from "node:assert/strict";
import { compareDraft, contextRange, editDraft, newDraft, restoreBlock } from "./file-draft.ts";

test("reverting a single edit preserves separate changes and final newline", () => {
  const draft = "one\nnew\nkeep\nextra\n";
  const old = "one\nold\nkeep\n";
  const { blocks, added, removed } = compareDraft(old, draft);
  assert.deepEqual([added, removed, blocks.length], [2, 1, 2]);
  assert.equal(restoreBlock(draft, blocks[0]), old + "extra\n");
  assert.equal(restoreBlock(draft, blocks[1]), "one\nnew\nkeep\n");
  for (const [before, after] of [["x", "x\n"], ["\n", ""], ["", "🦊"], ["甲\n乙\n", "乙\n"]]) {
    assert.equal(restoreBlock(after, compareDraft(before, after).blocks[0]), before);
  }
});

test("typing is grouped, a new edit clears redo, and undo history is bounded", () => {
  const change = (state, text, time = 0) => editDraft(state, { kind: "edit", text, cursor: text.length, input: "insertText", time });
  const state = change(change(newDraft(""), "a"), "ab", 50);
  const undone = editDraft(state, { kind: "undo" });
  assert.equal(undone.text, "");
  assert.equal(editDraft(undone, { kind: "redo" }).text, "ab");
  let next = change(undone, "c");
  assert.equal(next.future.length, 0);
  for (let i = 1; i < 120; i++) next = change(next, "x".repeat(i), i * 1000);
  assert.equal(next.past.length, 80);
});

test("neighboring changes share context with no duplicate lines", () => {
  assert.deepEqual(contextRange(10, false, true), { head: 0, tail: 3, hidden: 7 });
  assert.deepEqual(contextRange(10, true, false), { head: 3, tail: 0, hidden: 7 });
  assert.deepEqual(contextRange(5, true, true), { head: 3, tail: 2, hidden: 0 });
  assert.deepEqual(contextRange(7, true, true), { head: 3, tail: 3, hidden: 1 });
  const result = compareDraft("A\nB\nC\nD\nE", "A\nB1\nB2\nC\nE");
  assert.deepEqual(result.segments.filter(s => s.kind === "context").map(s => [s.text, s.oldLine, s.newLine]),
    [["A\n", 1, 1], ["C\n", 3, 4], ["E", 5, 5]]);
  assert.equal(restoreBlock("A\nB1\nB2\nC\nE", result.blocks[1]), "A\nB1\nB2\nC\nD\nE");
});

test("native undo and redo share toolbar history even if browser grouping differs", () => {
  const input = (input, text) => ({ kind: "edit", input, text, time: 1, cursor: text.length });
  const edited = editDraft(newDraft("原文"), input("insertCompositionText", "原文输入"));
  const undone = editDraft(edited, input("historyUndo", "原文输"));
  assert.equal(undone.text, "原文");
  assert.equal(undone.past.length, 0);
  assert.equal(editDraft(undone, input("historyRedo", "原文输")).text, edited.text);
  assert.equal(editDraft(undone, { kind: "redo" }).text, edited.text);
});
