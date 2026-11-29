import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { collectTurnChanges, patchLineCounts } = await jiti.import("./turn-changes.ts");
const { readTurnChanges } = await jiti.import("./turn-changes-session.ts");
const patch = "--- a/file.ts\n+++ b/file.ts\n@@ -1,2 +1,2 @@\n keep\n-old\n+new\n";
const call = (id, path = "file.ts", name = "edit") => ({ role: "assistant", content: [{ type: "toolCall", toolCallId: id, toolName: name, input: { path } }] });
const result = (id, extra = {}) => ({ role: "toolResult", toolCallId: id, content: [], details: { patch }, ...extra });

test("groups paired successful edits, normalizes paths and never includes failed or read-only tools", () => {
  const messages = [call("a"), result("a"), result("a"), call("b", "/project/./file.ts"), result("b"), call("bad"), result("bad", { isError: true }), call("read", "secret.ts", "read"), result("read"), result("orphan")];
  const files = collectTurnChanges(messages, "/project");
  assert.equal(files.length, 1);
  assert.equal(files[0].path, "/project/file.ts");
  assert.equal(files[0].additions, 2);
  assert.equal(files[0].deletions, 2);
  assert.equal(files[0].edits.length, 2);
});

test("hunk contents resembling patch headers are still counted", () => {
  assert.deepEqual(patchLineCounts("--- a/f\n+++ b/f\n@@ -1 +1 @@\n--- old\n+++ new\n"), { additions: 1, deletions: 1 });
});

test("historical writes remain explicit when no preimage exists; no-op writes disappear", () => {
  const files = collectTurnChanges([call("old", "old.ts", "write"), result("old", { details: undefined }), call("same", "same.ts", "write"), result("same", { details: { piWebChange: { version: 1, path: "/project/same.ts", kind: "modified", unchanged: true } } })], "/project");
  assert.equal(files.length, 1);
  assert.equal(files[0].additions, null);
  assert.equal(files[0].edits[0].unavailable, "not-recorded");
});

test("a saved reply reads only its branch, and incomplete/cyclic context cannot borrow another turn", () => {
  const entry = (id, parentId, message) => ({ type: "message", id, parentId, timestamp: "2026-11-29T00:00:00Z", message });
  const entries = [entry("u", null, { role: "user", content: "Change it" }), entry("a", "u", call("tool-a")), entry("r", "a", result("tool-a")), entry("answer-a", "r", { role: "assistant", content: [] }), entry("b", "u", call("tool-b", "other.ts")), entry("rb", "b", result("tool-b")), entry("answer-b", "rb", { role: "assistant", content: [] })];
  assert.deepEqual(readTurnChanges(entries, "answer-a", "/project").map((file) => file.path), ["/project/file.ts"]);
  assert.deepEqual(readTurnChanges(entries, "answer-b", "/project").map((file) => file.path), ["/project/other.ts"]);
  assert.equal(readTurnChanges(entries.filter((entry) => entry.id !== "u"), "answer-a", "/project"), null);
  assert.equal(readTurnChanges([entry("loop", "loop", { role: "assistant", content: [] })], "loop", "/project"), null);
});
