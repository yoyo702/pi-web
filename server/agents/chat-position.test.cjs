/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { chatPosition } = require("./chat-position.cjs");

test("a replay gap counts completed records once and excludes deltas and tools", () => {
  const item = { id: "answer", type: "agentMessage" };
  const state = { runtimeId: "now", nextEventSeq: 8, droppedThrough: 1, events: [
    { piSeq: 2, method: "item/agentMessage/delta" },
    { piSeq: 3, method: "item/completed", params: { item } },
    { piSeq: 4, method: "item/completed", params: { item } },
    { piSeq: 5, type: "user", message: { content: [{type: "tool_result"}] } },
    { piSeq: 6, type: "assistant", uuid: "record", message: { content: [{ type: "text", text: "private" }] } },
    { piSeq: 7, type: "stream_event" },
  ] };
  assert.deepEqual(chatPosition(state, "now:1"), { runtimeId: "now", lastEventSeq: 7, missingMessages: 2 });
  assert.equal(chatPosition(state, "now:7").missingMessages, 0);
  assert.deepEqual(chatPosition(state, "now:0"), { runtimeId: "now", lastEventSeq: 7, expired: true });
  for (const cursor of ["old:1", "now:", "now:8", "now:-1"]) {
    assert.deepEqual(chatPosition(state, cursor), { runtimeId: "now", lastEventSeq: 7 });
  }
});
