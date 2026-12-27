import { test } from "node:test";
import assert from "node:assert/strict";
import { finishedStep, step, workSummary } from "./work-summary.ts";

test("counts distinct paths and preserves operation counts", () => {
  const read = step("Read", { file_path: "file.ts" });
  assert.equal(workSummary([read, read, step("Grep"), step("Glob"), step("Bash"), step("edit", { path: "file.ts" })]),
    "Read 1 file · 2 searches · Edited 1 file · 1 command");
});

test("only confirmed, successful steps can be folded into a tool summary", () => {
  for (const item of [
    { kind: "message", role: "assistant", text: "answer" }, { kind: "notice", tone: "error" },
    { kind: "command", done: true, exitCode: 1 }, { kind: "command", done: true, exitCode: null },
    { kind: "toolCall", toolName: "AskUserQuestion", done: true },
    { kind: "toolCall", toolName: "Edit", done: true, isError: true },
    { kind: "fileChange", files: ["a"], done: false },
  ]) assert.equal(finishedStep(item), null);
});
