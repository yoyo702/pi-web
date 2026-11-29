"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict");
const test = require("node:test");
const { recordedChange } = require("./claude-recorded-change.cjs");
const record = (result, failed = false) => ({ type: "user", toolUseResult: result, message: { content: [{ type: "tool_result", tool_use_id: "call", is_error: failed }] } });

test("native structured patches retain their real line numbers, without full originalFile data", () => {
  const result = recordedChange(record({ filePath: "/repo/a", originalFile: "PRIVATE", structuredPatch: [{ oldStart: 5, oldLines: 1, newStart: 5, newLines: 1, lines: ["-old", "+new"] }] }));
  assert.match(result.patch, /@@ -5,1 \+5,1 @@/);
  assert.equal(JSON.stringify(result).includes("PRIVATE"), false);
});
test("create results supply a known empty preimage; large/malformed/failed results do not invent a patch", () => {
  assert.match(recordedChange(record({ type: "create", filePath: "/repo/a", content: "one\ntwo\n" })).patch, /@@ -0,0 \+1,2 @@/);
  assert.equal(recordedChange(record({ type: "create", filePath: "/repo/a", content: "" })).patch, "");
  assert.equal(recordedChange(record({ type: "create", filePath: "/repo/a", content: "x".repeat(150000) })).unavailable, "large-file");
  assert.equal(recordedChange(record({ filePath: "/repo/a", structuredPatch: [{ oldStart: 1, oldLines: 5, newStart: 1, newLines: 1, lines: ["-old", "+new"] }] })), null);
  assert.equal(recordedChange(record({ type: "create", filePath: "/repo/a", content: "new" }, true)), null);
  assert.equal(recordedChange(record({ type: "update", filePath: "/repo/a", content: "new" })), null);
});
