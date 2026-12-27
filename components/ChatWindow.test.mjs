import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { createJiti } from "jiti";

// ChatWindow now pulls in CSS modules (dev-task card, dock); Node cannot load them, so stub as class-name proxies.
registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".css")) return nextLoad(url, context);
    return {
      format: "module",
      shortCircuit: true,
      source: "export default new Proxy({}, { get: (_, key) => String(key) });",
    };
  },
});

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { emptyCompletedReply, stableMessageKey, turnAnswerIndices } = await jiti.import("./ChatWindow.tsx");

test("keys a persisted message by its entry id", () => {
  assert.equal(stableMessageKey(0, ["user-1", "assistant-1"]), "user-1");
  assert.equal(stableMessageKey(1, ["user-1", "assistant-1"]), "assistant-1");
});

test("keys a pending (not-yet-persisted) message by its offset past the known entry ids", () => {
  const entryIds = ["user-1", "assistant-1"];
  // messages[2] and messages[3] are still in-flight for the active turn
  // (e.g. the optimistic user bubble and a message_end-appended assistant
  // reply) and have no entry id yet.
  assert.equal(stableMessageKey(2, entryIds), "pending-0");
  assert.equal(stableMessageKey(3, entryIds), "pending-1");
});

test("a pending message's key survives loadOlderMessages prepending older entries", () => {
  // Before: 2 persisted messages, then 2 pending (in-flight) ones.
  const entryIdsBefore = ["user-1", "assistant-1"];
  const pendingIdx = 3; // the second in-flight message
  const keyBefore = stableMessageKey(pendingIdx, entryIdsBefore);

  // loadOlderMessages prepends N older entries to both `messages` and
  // `entryIds` together (see hooks/useAgentSession.ts), so the same pending
  // message now sits N indices further into `messages`, and `entryIds` grew
  // by the same N at its front.
  const olderEntryIds = ["older-user", "older-assistant"];
  const entryIdsAfter = [...olderEntryIds, ...entryIdsBefore];
  const pendingIdxAfter = pendingIdx + olderEntryIds.length;
  const keyAfter = stableMessageKey(pendingIdxAfter, entryIdsAfter);

  assert.equal(keyAfter, keyBefore);
});

test("a persisted message's key is unaffected by a prepend (it just changes which entry id it resolves to, keyed by identity not position)", () => {
  // Persisted messages are keyed directly by their (stable, content-addressed)
  // entry id, so prepending older entries in front of them never changes
  // their key regardless of index shift.
  assert.equal(stableMessageKey(0, ["user-1", "assistant-1"]), "user-1");
  assert.equal(stableMessageKey(2, ["older-user", "older-assistant", "user-1", "assistant-1"]), "user-1");
});

test("a hidden extension follow-up keeps both answers outside process details", () => {
  const answer = { role: "assistant", stopReason: "stop", content: [
    { type: "thinking", thinking: "reasoning" }, { type: "text", text: "Answer" },
  ] };
  const tool = { role: "assistant", stopReason: "toolUse", content: [
    { type: "text", text: "Checking" }, { type: "toolCall" },
  ] };
  const messages = [
    { role: "user" }, tool, { role: "toolResult" }, answer,
    { role: "custom", display: false }, tool, { role: "toolResult" }, answer,
    { role: "user" }, answer,
  ];
  assert.deepEqual(turnAnswerIndices(messages, 0, 8), [3, 7]);
});

test("keeps an earlier answer visible across retries and a terminal failure", () => {
  const error = { role: "assistant", content: [], errorMessage: "failed" };
  const messages = [
    { role: "custom", customType: "compaction" },
    { role: "assistant", content: [{ type: "image" }] }, error, error,
  ];
  assert.deepEqual(turnAnswerIndices(messages, 0, 4), [1, 3]);
});

test("only a completed turn without any visible answer offers the empty reply hint", () => {
  const user = { role: "user" };
  const empty = { role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "..." }] };
  assert.equal(emptyCompletedReply([user, empty], 0), true);
  for (const item of [{ ...empty, stopReason: "aborted" }, { ...empty, errorMessage: "failed" },
    { ...empty, content: [{ type: "image" }] }]) assert.equal(emptyCompletedReply([user, item], 0), false);
  const reply = { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "Already answered" }] };
  assert.equal(emptyCompletedReply([user, reply, empty], 0), false);
});
