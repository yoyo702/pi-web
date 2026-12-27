import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { convertToLlm, estimateTokens } from "@earendil-works/pi-coding-agent";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";

const jiti = createJiti(import.meta.url);
const { readSessionUsage } = await jiti.import("./session-usage-reader.ts");
const message = (id, parentId, message) => ({ type: "message", id, parentId, timestamp: "2026-11-29T00:00:00Z", message });
const user = (id = "u", parentId = null) => message(id, parentId, { role: "user", content: "Do the task", timestamp: 1 });
const assistant = (id, parentId, overrides = {}) => message(id, parentId, {
  role: "assistant", content: [{ type: "text", text: "Done" }], provider: "test", model: "model", stopReason: "stop", timestamp: 2,
  usage: { input: 100, output: 20, cacheRead: 300, cacheWrite: 100, totalTokens: 520 },
  piWebUsage: { version: 1, requestMs: 2000, contextWindow: 10000 }, ...overrides,
});

test("context occupancy uses the last request, while turn totals include every tool-loop request", () => {
  const entries = [user(), assistant("a", "u"), message("r", "a", { role: "toolResult", content: [{ type: "text", text: "ok" }], toolCallId: "t", timestamp: 3 }), assistant("b", "r")];
  const result = readSessionUsage(entries, "b");
  assert.equal(result.context.tokens, 520);
  assert.equal(result.context.source, "usage");
  assert.equal(result.context.contextWindow, 10000);
  assert.equal(result.context.windowSource, "recorded");
  assert.equal(result.lastRequest.cacheHitPercent, 60);
  assert.equal(result.lastRequest.outputPerSecond, 10);
  assert.deepEqual(result.lastTurn, { requests: 2, measuredRequests: 2, input: 200, output: 40, cacheRead: 600, cacheWrite: 200, requestMs: 4000 });
});

test("historical branch reads ignore neighboring replies and later user turns", () => {
  const entries = [user(), assistant("a", "u"), assistant("other", "u", { usage: { input: 9000, output: 100, cacheRead: 0, cacheWrite: 0 } }), user("u2", "other"), assistant("tip", "u2")];
  const result = readSessionUsage(entries, "a");
  assert.equal(result.context.tokens, 520);
  assert.equal(result.lastTurn.requests, 1);
  assert.equal(readSessionUsage(entries, "tip").lastTurn.requests, 1);
  assert.equal(readSessionUsage(entries, "missing"), null);
  assert.equal(readSessionUsage([user("u", "missing")], "u"), null);
  assert.equal(readSessionUsage([user("u", "a"), assistant("a", "u")], "a"), null);
});

test("trailing tool results increase estimated occupancy without adding their old usage again", () => {
  const tool = message("r", "a", { role: "toolResult", content: [{ type: "text", text: "a long result from a tool" }], toolCallId: "t", timestamp: 3 });
  const result = readSessionUsage([user(), assistant("a", "u"), tool], "r");
  assert.equal(result.context.tokens, 520 + estimateTokens(tool.message));
});

test("compaction invalidates old usage and retains its own saved before/after measurements", () => {
  const compaction = { type: "compaction", id: "c", parentId: "a", timestamp: "2026-11-29T00:00:00Z", summary: "A short summary", firstKeptEntryId: "c", tokensBefore: 520 };
  const record = { type: "custom", id: "receipt", parentId: "c", customType: "pi-web-compaction-usage", data: { version: 1, compactionId: "c", estimatedTokensAfter: 42 } };
  const entries = [user(), assistant("a", "u"), compaction, record];
  const result = readSessionUsage(entries, "receipt");
  assert.equal(result.context.source, "estimate");
  assert.notEqual(result.context.tokens, 520);
  assert.deepEqual(result.compaction, { tokensBefore: 520, estimatedTokensAfter: 42 });
  assert.equal(readSessionUsage(entries, "c").compaction.estimatedTokensAfter, null);
  const after = readSessionUsage([...entries, assistant("new", "receipt")], "new");
  assert.equal(after.context.tokens, 520);
  assert.equal(after.context.source, "usage");
});

test("context edits invalidate earlier provider usage", () => {
  const entries = [user(), assistant("a", "u"), { type: "context_edit", id: "edit", parentId: "a", targetId: "u", replacement: { content: "Shorter" }, timestamp: "2026-11-29T00:00:00Z" }];
  const result = readSessionUsage(entries, "edit");
  assert.equal(result.context.source, "estimate");
  assert.notEqual(result.context.tokens, 520);
});

test("legacy, failed and zero-usage requests do not fabricate timing or speed", () => {
  const legacy = readSessionUsage([user(), assistant("a", "u", { piWebUsage: undefined })], "a");
  assert.equal(legacy.lastRequest.requestMs, null);
  assert.equal(legacy.lastRequest.outputPerSecond, null);
  assert.equal(legacy.context.contextWindow, null);
  const failed = readSessionUsage([user(), assistant("a", "u", { stopReason: "error" })], "a");
  assert.equal(failed.context.source, "estimate");
  assert.equal(failed.lastRequest.outputPerSecond, null);
  const empty = assistant("b", "a", { usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, piWebUsage: undefined });
  const result = readSessionUsage([user(), assistant("a", "u"), empty], "b");
  assert.equal(result.lastRequest.input, null);
  assert.equal(result.lastRequest.cacheHitPercent, null);
  assert.equal(result.lastTurn.input, null);
  assert.equal(result.lastTurn.measuredRequests, 1);
  assert.equal(result.lastTurn.requestMs, null);
});

test("model changes do not inherit a different model's recorded capacity", () => {
  const entries = [user(), assistant("a", "u"), { type: "model_change", id: "model", parentId: "a", provider: "different", modelId: "different-model", timestamp: "2026-11-29T00:00:00Z" }];
  assert.equal(readSessionUsage(entries, "model").context.contextWindow, null);
});

test("hidden shell output never increases usage-backed or fallback context estimates", () => {
  const hidden = { role: "bashExecution", command: "private command", output: "x".repeat(100000), excludeFromContext: true, timestamp: 3 };
  const base = [user(), assistant("a", "u")];
  assert.equal(readSessionUsage([...base, message("hidden", "a", hidden)], "hidden").context.tokens, readSessionUsage(base, "a").context.tokens);
  const visible = { ...hidden, excludeFromContext: false };
  assert.equal(readSessionUsage([...base, message("visible", "a", visible)], "visible").context.tokens, 520 + estimateTokens(convertToLlm([visible])[0]));
  assert.equal(readSessionUsage([user(), message("hidden", "u", hidden)], "hidden").context.tokens, estimateTokens(user().message));
});

test("fallback estimates replay system section and tool deltas instead of taking the last delta", () => {
  const base = { role: "system", content: "Base instructions ".repeat(250), sections: { retained: "Keep these instructions ".repeat(150), changed: "old", removed: "gone" }, toolsAdded: [
    { name: "retained_tool", description: "Long retained schema ".repeat(150), parameters: { type: "object", properties: {} } },
    { name: "removed_tool", description: "removed", parameters: { type: "object", properties: {} } },
  ], timestamp: 1 };
  const delta = { role: "system", content: "", sections: { changed: "current", removed: null }, toolsRemoved: [{ name: "removed_tool" }], timestamp: 2 };
  const entries = [message("s1", null, base), message("s2", "s1", delta), user("u", "s2")];
  const replayed = getCurrentSystemMessage([base, delta]);
  assert.deepEqual(replayed.toolsAdded.map((tool) => tool.name), ["retained_tool"]);
  const result = readSessionUsage(entries, "u");
  assert.equal(result.context.source, "estimate");
  assert.equal(result.context.tokens, estimateTokens(replayed) + estimateTokens(user().message));
  assert.ok(result.context.tokens > 2000);
});

test("a model/provider change invalidates old usage until a matching model responds", () => {
  for (const model of [{ provider: "test", modelId: "new-model" }, { provider: "new-provider", modelId: "model" }]) {
    const entries = [user(), assistant("a", "u"), { type: "model_change", id: "change", parentId: "a", timestamp: "2026-11-29T00:00:00Z", ...model }];
    const result = readSessionUsage(entries, "change");
    assert.equal(result.context.source, "estimate");
    assert.equal(result.context.tokens, estimateTokens(user().message) + estimateTokens(entries[1].message));
    const after = readSessionUsage([...entries, assistant("new", "change", { provider: model.provider, model: model.modelId })], "new");
    assert.equal(after.context.source, "usage");
    assert.equal(after.context.tokens, 520);
  }
});

test("system instructions and tool deltas after a measurement invalidate it on the exact selected branch", () => {
  for (const delta of [
    { role: "system", content: "New instructions ".repeat(2000), timestamp: 3 },
    { role: "system", content: "", sections: { extra: "New section ".repeat(2000), retained: null }, timestamp: 3 },
    { role: "system", content: "", toolsAdded: [{ name: "new_tool", description: "New schema ".repeat(2000), parameters: { type: "object", properties: {} } }], timestamp: 3 },
  ]) {
    const system = { role: "system", content: "Original instructions", sections: { retained: "Previously retained" }, timestamp: 0 };
    const entries = [message("s", null, system), user("u", "s"), assistant("a", "u"), message("update", "a", delta)];
    const result = readSessionUsage(entries, "update");
    const expected = estimateTokens(getCurrentSystemMessage([system, delta])) + estimateTokens(entries[1].message) + estimateTokens(entries[2].message);
    assert.equal(result.context.source, "estimate");
    assert.equal(result.context.tokens, expected);
    assert.ok(result.context.tokens > 5000);
    assert.equal(readSessionUsage(entries, "a").context.tokens, 520, "an older node must not inherit later system changes");
    const after = readSessionUsage([...entries, assistant("new", "update")], "new");
    assert.equal(after.context.source, "usage");
    assert.equal(after.context.tokens, 520, "the next valid model measurement includes the new system state");
  }
});

test("branch trends exclude siblings and distinguish reported zero cost from missing cost",()=>{
  const entries=[user(),assistant("a","u",{usage:{input:3,output:2,cacheRead:0,cacheWrite:0,cost:{total:0}}}),assistant("sibling","a"),assistant("b","a",{model:"second"})];
  const details=readSessionUsage(entries,"b");
  assert.deepEqual(details.trend,[5,520]);
  assert.deepEqual(details.models.map(r=>r.cost),[0,null]);
});
