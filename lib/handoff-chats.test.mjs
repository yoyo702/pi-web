import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { handoffChatsFor } = await createJiti(import.meta.url).import("./handoff-chats.ts");
const scopeOver = (saved) => ({ workspaceStorage: { getItem: (key) => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) } });

test("jobs of a new chat go with it when it gets its id, also after a reload", () => {
  const saved = new Map(), chats = handoffChatsFor(scopeOver(saved));
  let changes = 0;
  const off = chats.subscribe(() => { changes++; });
  chats.note("h-1", "new:/repo");
  chats.note("h-2", "claude:new-1");
  chats.move("new:/other", "session-0");
  assert.equal(changes, 2, "nothing of it moved");
  chats.move("new:/repo", "session-1");
  off();
  assert.deepEqual(chats.current(), { "h-1": "session-1", "h-2": "claude:new-1" });
  assert.deepEqual(handoffChatsFor(scopeOver(saved)).current(), { "h-1": "session-1", "h-2": "claude:new-1" });
});

test("damaged or refused storage is no error, and old jobs are forgotten", () => {
  const chats = handoffChatsFor({ workspaceStorage: { getItem: () => "{", setItem: () => { throw new Error("full"); } } });
  for (let index = 0; index < 120; index++) chats.note(`h-${index}`, "chat");
  assert.equal(Object.keys(chats.current()).length, 100);
  assert.equal(chats.current()["h-119"], "chat");
});
