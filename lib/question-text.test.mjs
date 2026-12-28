import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { questionText } = await createJiti(import.meta.url).import("./question-text.ts");

test("a question becomes a title, its consequences and a button that says what happens", () => {
  assert.deepEqual(questionText("Delete “Lead” with its role and folder? This cannot be undone."), { title: "Delete “Lead” with its role and folder?", detail: "This cannot be undone.", action: "Delete", danger: true });
  assert.deepEqual(questionText("You have changes that are not saved. Discard them?"), { title: "You have changes that are not saved.", detail: "Discard them?", action: "Discard", danger: true });
  assert.deepEqual(questionText("\"feat/a.b\" is not fully merged. Force delete?"), { title: "\"feat/a.b\" is not fully merged.", detail: "Force delete?", action: "Force delete", danger: true });
  assert.deepEqual(questionText("Push v1.2 to origin/main?"), { title: "Push v1.2 to origin/main?", detail: "", action: "Push", danger: false });
  assert.deepEqual(questionText("Permanently delete “a”? Its folder goes too."), { title: "Permanently delete “a”?", detail: "Its folder goes too.", action: "Delete", danger: true });
});

test("lines below stay lines, and the machine a question comes from does not hide its verb", () => {
  assert.deepEqual(questionText("Remove skill “x”?\n/a/b.md\nIt is deleted. Others use it."), { title: "Remove skill “x”?", detail: "/a/b.md\nIt is deleted. Others use it.", action: "Remove", danger: true });
  assert.deepEqual(questionText("dev2 — Discard changes?"), { title: "dev2 — Discard changes?", detail: "", action: "Discard", danger: true });
});

test("the word that begins the question decides, not one further on", () => {
  assert.equal(questionText("Restart dev1 after all tasks stop?").action, "Restart");
  assert.equal(questionText("Merge “Remove the old API” into main as one commit? Its checks passed.").action, "Merge");
  assert.equal(questionText("Renaming will discard unsaved changes to an open file. Continue?").action, "Continue");
});

test("a text without a question is only taken note of", () => {
  assert.deepEqual(questionText("Session deleted. Some browser copies could not be cleared."), { title: "Session deleted.", detail: "Some browser copies could not be cleared.", action: "OK", danger: false });
});
