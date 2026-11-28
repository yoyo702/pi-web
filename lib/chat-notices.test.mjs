import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { noticeReducer, noticesText, MAX_CHAT_NOTICES } = await createJiti(import.meta.url).import("./chat-notices.ts");
const add = (id, message, type = "error") => ({ type: "add", notice: { id, message, type } });

test("long multiline errors retain their original text for both individual and grouped copy", () => {
  const message = `  EPERM: operation not permitted\n${"/long_path".repeat(1000)}\n    at readFile\n`;
  const state = noticeReducer([], add("one", message));
  assert.equal(state[0].message, message);
  assert.equal(noticesText(state), `[Error]\n${message}`);
  assert.deepEqual(noticeReducer(state, { type: "remove", id: "one" }), []);
});

test("duplicate errors share one stable card, show a count and move to the most recent position", () => {
  let state = noticeReducer([], add("one", "Failure"));
  state = noticeReducer(state, add("two", "Other error"));
  state = noticeReducer(state, add("three", "Failure"));
  assert.deepEqual(state.map((notice) => [notice.id, notice.count]), [["one", 2], ["two", 1]]);
  assert.equal(noticesText(state), "[Error ×2]\nFailure\n\n[Error]\nOther error");
  state = noticeReducer(state, add("four", "Failure", "warning"));
  assert.equal(state.length, 3);
  assert.equal(state[0].type, "warning");
});

test("a burst keeps a bounded recent list with no hidden unbounded pending queue", () => {
  let state = [];
  for (let i = 0; i < 1000; i++) state = noticeReducer(state, add(String(i), `Failure ${i}`));
  assert.equal(state.length, MAX_CHAT_NOTICES);
  assert.equal(state[0].message, "Failure 999");
  assert.equal(state.at(-1).message, `Failure ${1000 - MAX_CHAT_NOTICES}`);
  assert.deepEqual(noticeReducer(state, { type: "clear" }), []);
});

test("a reused event id cannot create duplicate React keys or lose the newest message", () => {
  let state = noticeReducer([], add("same", "Old"));
  state = noticeReducer(state, add("same", "New"));
  assert.equal(state.length, 1);
  assert.equal(state[0].message, "New");
});
