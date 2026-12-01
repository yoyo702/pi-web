import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { createRequire } from "node:module";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { reduceCodexEvent } = await jiti.import("./agents/codex-conversation.ts");
const { claudeConversationItems } = await jiti.import("./agents/claude-conversation.ts");
const { agentTurnSummaries } = await jiti.import("./agents/turn-changes.ts");
const { codexTurnChanges, claudeTurnChanges } = await jiti.import("./agent-changes-reader.ts");
const { compactRecord } = createRequire(import.meta.url)("../server/agents/claude-sessions.cjs");
const user = (id = "u", turnId) => ({ kind: "message", id, role: "user", text: "Update files", ...(turnId ? { turnId } : {}) });
const reply = (id = "reply") => ({ kind: "message", id, role: "assistant", text: "Done" });
const patch = "@@ -1,1 +1,1 @@\n-old\n+saved\n";
const native = (changes, extra = {}) => ({ id: "change", type: "fileChange", status: "completed", changes, ...extra });
const reduce = (item) => reduceCodexEvent([], { method: "item/completed", params: { item } })[0];
const a = (id, content) => ({ type: "assistant", message: { id, content }, piBlockIndex: 0 });
const result = (id, extra = {}) => ({ type: "user", uuid: `result-${id}`, message: { content: [{ type: "tool_result", tool_use_id: id, content: "success" }] }, ...extra });
const tool = (id, name = "Edit", input = {}) => a(`call-${id}`, [{ type: "tool_use", id, name, input: { file_path: "/repo/file.ts", old_string: "old", new_string: "saved", ...input } }]);

test("Codex file changes are split per file, including creates/deletes/renames, and failed changes are excluded", () => {
  const change = reduce(native([
    { path: "file.ts", kind: { type: "update" }, diff: patch },
    { path: "new.ts", kind: { type: "add" }, diff: "new\nline\n" },
    { path: "old.ts", kind: { type: "delete" }, diff: "gone\n" },
    { path: "from.ts", kind: { type: "update", move_path: "to.ts" }, diff: patch },
  ]));
  const failed = reduce(native([{ path: "failed.ts", kind: { type: "update" }, diff: patch }], { id: "failed", status: "failed" }));
  const files = agentTurnSummaries([user(), change, failed, reply()], "/repo").get("reply");
  assert.equal(files.length, 4);
  assert.deepEqual(files.map((file) => [file.path, file.kind, file.additions, file.deletions]), [["/repo/file.ts", "modified", 1, 1], ["/repo/new.ts", "added", 2, 0], ["/repo/old.ts", "deleted", 0, 1], ["/repo/to.ts", "renamed", 1, 1]]);
  assert.equal(files[3].oldPath, "/repo/from.ts");
  assert.equal(files[0].edits[0].patch.includes("new.ts"), false);
});

test("running/partial histories have no completed summary, prior turns remain, and Codex steers stay in their turn", () => {
  const change = reduce(native([{ path: "file.ts", kind: { type: "update" }, diff: patch }]));
  assert.equal(agentTurnSummaries([change, reply()], "/repo").size, 0);
  assert.equal(agentTurnSummaries([user(), change, reply()], "/repo", true).size, 0);
  assert.equal(agentTurnSummaries([user("u", "t"), change, user("steer", "t"), reply()], "/repo").get("reply").length, 1);
  assert.equal(agentTurnSummaries([user(), change, reply("prior"), user("next"), reply()], "/repo", true).has("prior"), true);
  assert.equal(agentTurnSummaries([user(), change, { kind: "notice", id: "c", text: "Conversation compacted" }, reply()], "/repo").size, 0);
});

test("Claude counts actual structured results and marks input-only edits as fragments; Write preimages stay unknown", () => {
  const nativeResult = compactRecord({ ...result("edit"), toolUseResult: { filePath: "/repo/file.ts", structuredPatch: [{ oldStart: 20, oldLines: 2, newStart: 20, newLines: 3, lines: [" keep", "-old", "+saved", "+another"] }] } });
  const records = [{ type: "user", uuid: "u", message: { content: "Update" } }, tool("edit"), nativeResult, tool("legacy"), result("legacy"), tool("write", "Write", { file_path: "/repo/write.ts", content: "new content" }), result("write"), a("final", [{ type: "text", text: "Done" }])];
  const files = agentTurnSummaries(claudeConversationItems(records), "/repo").get("final:0");
  assert.equal(files[0].additions, null, "a later fragment makes aggregate counts unknown");
  assert.equal(files[0].edits.length, 2);
  assert.match(files[0].edits[0].patch, /@@ -20,2 \+20,3 @@/);
  assert.equal(files[0].edits[1].fragment, true);
  assert.equal(files[1].kind, "written");
  assert.equal(files[1].edits[0].patch, undefined);
  assert.equal(files[1].additions, null);
});

test("Claude cancellation, failed calls, sub-agent records and unmatched results do not become successful edits", () => {
  const records = [{ type: "user", uuid: "u", message: { content: "Update" } }, tool("pending"), tool("failed"), { ...result("failed"), message: { content: [{ type: "tool_result", tool_use_id: "failed", is_error: true, content: "failed" }] } }, { ...tool("child"), parentToolUseId: "agent" }, { ...result("child"), parentToolUseId: "agent" }, result("orphan"), a("final", [{ type: "text", text: "Stopped" }]), { type: "pi/stopped" }];
  assert.equal(agentTurnSummaries(claudeConversationItems(records), "/repo").size, 0);
});

test("native Codex turn lookup is exact and cannot borrow another turn's files", () => {
  const items = [{ type: "userMessage", id: "u", content: [{ type: "text", text: "Update" }] }, native([{ path: "file.ts", kind: { type: "update" }, diff: patch }]), { type: "agentMessage", id: "reply", text: "Done" }];
  const thread = { turns: [{ id: "t", status: "completed", items }, { id: "other", items: [{ type: "agentMessage", id: "other-reply", text: "Nothing" }] }] };
  assert.equal(codexTurnChanges(thread, "reply", "/repo")[0].path, "/repo/file.ts");
  assert.equal(codexTurnChanges(thread, "missing", "/repo"), null);
  assert.equal(codexTurnChanges(thread, "other-reply", "/repo"), null);
  assert.equal(codexTurnChanges({ turns: [{ ...thread.turns[0], status: "inProgress" }] }, "reply", "/repo"), null);
});

test("Claude selected-turn reads page back to the real user prompt and stop at bounded/incomplete history", () => {
  const pages = [
    { records: [result("edit"), a("final", [{ type: "text", text: "Done" }])], cursor: "100" },
    { records: [{ type: "user", uuid: "u", message: { content: "Update" } }, tool("edit")], cursor: null },
  ];
  let count = 0;
  const files = claudeTurnChanges(() => pages[count++], 1000, "final:0", "/repo");
  assert.equal(count, 2);
  assert.equal(files[0].edits[0].fragment, true);
  assert.equal(claudeTurnChanges(() => ({ records: pages[0].records, cursor: null }), 1000, "final:0", "/repo"), null);
  count = 0;
  assert.equal(claudeTurnChanges(() => { count++; return { records: [], cursor: String(100 - count) }; }, 100, "missing", "/repo"), null);
  assert.equal(count, 32);
});
