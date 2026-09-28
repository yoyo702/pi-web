import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { diagnoseSessionContent } = await jiti.import("./session-diagnosis.ts");

const header = JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-09-28T00:00:00.000Z", cwd: "/tmp/p" });
const entry = (id, parentId, text = id) => JSON.stringify({ type: "message", id, parentId, timestamp: "2026-09-28T00:00:01.000Z", message: { role: "user", content: text } });
const file = (...lines) => lines.join("\n") + "\n";

test("a healthy file has no issues and nothing to repair", () => {
  const result = diagnoseSessionContent(file(header, entry("a", null), entry("b", "a")));
  assert.deepEqual(result, { entries: 3, issues: [], repairable: false, repaired: null });
});

test("drops a torn last write and malformed lines", () => {
  const content = file(header, entry("a", null), "{not json", entry("b", "a")) + '{"type":"message","id":"c","par';
  const result = diagnoseSessionContent(content);
  assert.deepEqual(result.issues.map((issue) => [issue.kind, issue.count, issue.lines]), [
    ["truncated-last-line", 1, [5]],
    ["malformed-line", 1, [3]],
  ]);
  assert.equal(result.entries, 3);
  assert.equal(result.repaired, file(header, entry("a", null), entry("b", "a")));
});

test("an unterminated last entry is not a problem (Pi adds the newline itself) but repair ends the file cleanly", () => {
  const content = file(header, entry("a", null), "{bad") + entry("b", "a");
  const result = diagnoseSessionContent(content);
  assert.deepEqual(result.issues.map((issue) => issue.kind), ["malformed-line"]);
  assert.equal(result.repaired, file(header, entry("a", null), entry("b", "a")));
  assert.deepEqual(diagnoseSessionContent(file(header) + entry("a", null)).issues, []);
});

test("drops verbatim duplicates but only reports conflicting IDs", () => {
  const result = diagnoseSessionContent(file(header, entry("a", null), entry("a", null), entry("b", "a"), entry("b", "a", "other")));
  assert.deepEqual(result.issues.map((issue) => [issue.kind, issue.lines, issue.fixable]), [
    ["duplicate-entry", [3], true],
    ["conflicting-id", [5], false],
  ]);
  assert.equal(result.repaired, file(header, entry("a", null), entry("b", "a"), entry("b", "a", "other")));
});

test("re-links an entry whose parent is gone to the entry before it", () => {
  const result = diagnoseSessionContent(file(header, entry("a", null), entry("c", "missing"), entry("d", "c")));
  assert.deepEqual(result.issues.map((issue) => [issue.kind, issue.lines]), [["broken-parent", [3]]]);
  const repaired = result.repaired.trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.equal(repaired[2].parentId, "a");
  assert.equal(repaired[2].message.content, "c");
  assert.equal(repaired[3].parentId, "c");
});

test("entries that shared a lost parent stay siblings instead of being chained across branches", () => {
  // e3 was the discarded reply; Regenerate branched e4 from e2, which is now unreadable.
  const result = diagnoseSessionContent(file(header, entry("e1", null), "{torn e2", entry("e3", "e2"), entry("e4", "e2"), entry("e5", "e4")));
  assert.deepEqual(result.issues.map((issue) => [issue.kind, issue.count, issue.lines]), [
    ["malformed-line", 1, [3]],
    ["broken-parent", 2, [4, 5]],
  ]);
  const parents = Object.fromEntries(result.repaired.trimEnd().split("\n").slice(1).map((line) => JSON.parse(line)).map((e) => [e.id, e.parentId]));
  assert.deepEqual(parents, { e1: null, e3: "e1", e4: "e1", e5: "e4" });
});

test("a lost parent at the start becomes a root", () => {
  const result = diagnoseSessionContent(file(header, entry("a", "gone"), entry("b", "a")));
  assert.equal(JSON.parse(result.repaired.split("\n")[1]).parentId, null);
});

test("version 1 files are not checked for parent links", () => {
  const v1 = JSON.stringify({ type: "session", id: "s1", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp/p" });
  const result = diagnoseSessionContent(file(v1, JSON.stringify({ type: "message", timestamp: "x", message: { role: "user", content: "hi" } })));
  assert.deepEqual(result.issues, []);
});

test("without a session header nothing is repairable", () => {
  const result = diagnoseSessionContent(file("{broken", entry("a", null), entry("b", "a")));
  assert.deepEqual(result.issues.map((issue) => issue.kind), ["missing-header", "malformed-line"]);
  assert.equal(result.repairable, false);
  assert.equal(result.repaired, null);
  assert.match(result.issues[0].message, /refuses to open it\. Repair cannot fix this/);
  const noId = JSON.stringify({ type: "session", version: 3, cwd: "/tmp/p" });
  assert.deepEqual(diagnoseSessionContent(file(noId, entry("a", null))).issues.map((issue) => issue.kind), ["missing-header"]);
});

test("line samples are capped while the count stays exact", () => {
  const bad = Array.from({ length: 8 }, () => "garbage");
  const result = diagnoseSessionContent(file(header, ...bad, entry("a", null)));
  assert.equal(result.issues[0].count, 8);
  assert.deepEqual(result.issues[0].lines, [2, 3, 4, 5, 6]);
  assert.match(result.issues[0].message, /^8 lines are not valid JSON/);
});
