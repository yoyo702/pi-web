import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { conversationState, hideConversation, HIDDEN_CONVERSATION_LIMIT, loadRecentConversations, mergeRecentConversations, piConversation } = await jiti.import("./recent-conversations.ts");

const at = (minute) => new Date(Date.UTC(2026, 8, 28, 10, minute)).toISOString();
const workspace = (root, cwd = root) => ({ id: root, projectRoot: root, cwd, label: root.split("/").at(-1), sessionId: null, lastActive: 0 });

function fakeFetch(routes) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const route = Object.entries(routes).find(([prefix]) => url.startsWith(prefix));
    if (!route) return new Response("{}", { status: 404 });
    const body = typeof route[1] === "function" ? route[1](url) : route[1];
    return body instanceof Response ? body : Response.json(body);
  };
  return { fetchImpl, calls };
}

test("merges the three kinds newest first and keeps the limit", async () => {
  const { fetchImpl, calls } = fakeFetch({
    "/api/sessions": { sessions: [
      { id: "p1", path: "/s/p1", cwd: "/a", name: "Plan", created: at(0), modified: at(30), messageCount: 2, firstMessage: "hi" },
      { id: "p2", path: "/s/p2", cwd: "/b", created: at(0), modified: at(5), messageCount: 1, firstMessage: "fix the bug\nplease" },
    ] },
    "/api/codex/sessions": { sessions: [
      { id: "c1", name: "Refactor", cwd: "/b-worktrees/x", projectRoot: "/b", updatedAt: at(20), runtime: { owner: "terminal", state: "running" } },
      { id: "c2", name: "No folder", cwd: null, updatedAt: at(29) },
    ] },
    "/api/claude/sessions": (url) => {
      const cwd = new URL(url, "http://x").searchParams.get("cwd");
      return { sessions: cwd === "/a" ? [{ id: "k1", title: "Review", firstMessage: null, cwd: null, updatedAt: at(25), runtime: { owner: "terminal", state: "running" } }] : [] };
    },
  });
  const result = await loadRecentConversations([workspace("/a"), workspace("/a", "/a-worktrees/x")], { fetchImpl, limit: 3 });
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.conversations.map((conversation) => `${conversation.key} ${conversation.title} ${conversation.cwd}`), [
    "pi:p1 Plan /a",
    "claude:k1 Review /a",
    "codex:c1 Refactor /b-worktrees/x",
  ]);
  assert.equal(result.conversations[2].projectRoot, "/b");
  assert.equal(conversationState(result.conversations[2], { runningSessionIds: [], codexRuntimes: [], claudeRuntimes: [] }), "working");
  assert.deepEqual(calls.filter((url) => url.startsWith("/api/claude")).map((url) => new URL(url, "http://x").searchParams.get("cwd")), ["/a", "/a-worktrees/x"]);
  assert.equal(result.conversations[1].target.kind, "claude");
  assert.equal(conversationState(result.conversations[1], { runningSessionIds: [], codexRuntimes: [], claudeRuntimes: [] }), "working");
});

test("leaves out a source that fails", async () => {
  const { fetchImpl } = fakeFetch({
    "/api/sessions": new Response("{}", { status: 500 }),
    "/api/codex/sessions": { sessions: [{ id: "c1", name: "Thread", cwd: "/b", updatedAt: at(1) }] },
    "/api/claude/sessions": new Response("{}", { status: 403 }),
  });
  const result = await loadRecentConversations([workspace("/a")], { fetchImpl });
  assert.deepEqual(result.failed, ["pi", "claude"]);
  assert.deepEqual(result.conversations.map((conversation) => conversation.key), ["codex:c1"]);
});

test("reads live state from the status stream", () => {
  const pi = piConversation({ id: "p1", path: "", cwd: "/a", created: "", modified: at(1), messageCount: 0, firstMessage: "" });
  assert.equal(pi.title, "Untitled session");
  const snapshot = { runningSessionIds: ["p1"], codexRuntimes: [{ threadId: "c1", cwd: "/b", state: "approval" }], claudeRuntimes: null };
  assert.equal(conversationState(pi, snapshot), "working");
  const [codex] = mergeRecentConversations([[{ key: "codex:c1", kind: "codex", id: "c1", title: "T", cwd: "/b", updatedAt: 1, target: { kind: "codex", id: "c1", cwd: "/b" } }]]);
  assert.equal(conversationState(codex, snapshot), "approval");
  assert.equal(conversationState(pi, { runningSessionIds: null, codexRuntimes: null, claudeRuntimes: null }), null);
});

test("leaves out removed conversations until they have newer activity and still fills the list", async () => {
  const codex = (id, minute) => ({ id, name: id, cwd: "/b", updatedAt: at(minute) });
  const { fetchImpl, calls } = fakeFetch({
    "/api/sessions": { sessions: [] },
    "/api/codex/sessions": { sessions: [codex("c1", 3), codex("c2", 2), codex("c3", 1)] },
  });
  const [c1, c2] = (await loadRecentConversations([], { fetchImpl })).conversations;
  const hidden = hideConversation(hideConversation({}, c1), { ...c2, updatedAt: c2.updatedAt - 1 });
  const result = await loadRecentConversations([], { fetchImpl, limit: 2, hidden });
  // c2 was active after it was removed.
  assert.deepEqual(result.conversations.map((conversation) => conversation.key), ["codex:c2", "codex:c3"]);
  assert.equal(new URL(calls.at(-1), "http://x").searchParams.get("limit"), "4");

  let many = {};
  for (let index = 0; index <= HIDDEN_CONVERSATION_LIMIT; index += 1) many = hideConversation(many, { key: `pi:${index}`, updatedAt: index });
  assert.equal(Object.keys(many).length, HIDDEN_CONVERSATION_LIMIT);
  assert.equal(many["pi:0"], undefined);
});
