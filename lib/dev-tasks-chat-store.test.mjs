import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const store = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./dev-tasks-chat-store.ts");

test("a card unmounting clears only the list it published", () => {
  const key = store.devTaskChatKey("/p", "s1");
  const first = { tasks: [], drafts: [], id: "a" };
  const second = { tasks: [], drafts: [], id: "b" };
  store.publishDevTaskChatList(key, first);
  store.publishDevTaskChatList(key, second); // a second card for the same chat
  store.releaseDevTaskChatList(key, first); // the first card unmounts: the second one's list stays
  assert.equal(store.getDevTaskChatList(key), second);
  store.releaseDevTaskChatList(key, null);
  store.releaseDevTaskChatList("", second);
  assert.equal(store.getDevTaskChatList(key), second);
  store.releaseDevTaskChatList(key, second);
  assert.equal(store.getDevTaskChatList(key), null);
  store.releaseDevTaskChatList(key, second); // repeated release is a no-op
});
