import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { conversationState, hideConversation, HIDDEN_CONVERSATION_LIMIT, loadRecentConversations, matchConversations, mergeRecentConversations, piConversation } = await jiti.import("./recent-conversations.ts");

const at = (minute) => new Date(Date.UTC(2026, 8, 28, 10, minute)).toISOString();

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
    // Every project's sessions, open in the rail or not.
    "/api/claude/sessions": { sessions: [
      { id: "k1", title: "Review", firstMessage: null, cwd: "/a", projectRoot: "/a", updatedAt: at(25), runtime: { owner: "terminal", state: "running" } },
      { id: "k2", title: "No folder", firstMessage: null, cwd: null, updatedAt: at(28) },
    ] },
  });
  const result = await loadRecentConversations({ fetchImpl, limit: 3 });
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.conversations.map((conversation) => `${conversation.key} ${conversation.title} ${conversation.cwd}`), [
    "pi:p1 Plan /a",
    "claude:k1 Review /a",
    "codex:c1 Refactor /b-worktrees/x",
  ]);
  assert.equal(result.conversations[2].projectRoot, "/b");
  assert.equal(conversationState(result.conversations[2], { runningSessionIds: [], codexRuntimes: [], claudeRuntimes: [] }), "working");
  assert.deepEqual(calls.filter((url) => url.startsWith("/api/claude")).map((url) => Object.fromEntries(new URL(url, "http://x").searchParams)), [{ all: "true", limit: "53" }]);
  assert.equal(result.conversations[1].target.kind, "claude");
  assert.equal(conversationState(result.conversations[1], { runningSessionIds: [], codexRuntimes: [], claudeRuntimes: [] }), "working");

  // Per kind: the newest of each, not of all together.
  const perKind = await loadRecentConversations({ fetchImpl, limit: 1, perKind: true });
  assert.deepEqual(perKind.conversations.map((conversation) => conversation.key), ["pi:p1", "claude:k1", "codex:c1"]);
});

test("leaves out archived Pi sessions and the conversations of archived projects", async () => {
  const { fetchImpl } = fakeFetch({
    "/api/sessions": { sessions: [
      { id: "p1", path: "/s/p1", cwd: "/a", created: at(0), modified: at(30), messageCount: 1, firstMessage: "archived", archived: true },
      { id: "p2", path: "/s/p2", cwd: "/a", created: at(0), modified: at(20), messageCount: 1, firstMessage: "kept" },
      { id: "p3", path: "/s/p3", cwd: "/old-worktrees/x", projectRoot: "/old", created: at(0), modified: at(25), messageCount: 1, firstMessage: "archived project" },
    ] },
    "/api/codex/sessions": { sessions: [{ id: "c1", name: "Old", cwd: "/old", updatedAt: at(29) }] },
    "/api/claude/sessions": { sessions: [{ id: "k1", title: "Kept", firstMessage: null, cwd: "/b", updatedAt: at(10) }] },
  });
  const result = await loadRecentConversations({ fetchImpl, archivedProjects: new Set(["/old"]) });
  assert.deepEqual(result.conversations.map((conversation) => conversation.key), ["pi:p2", "claude:k1"]);
});

test("returns starred conversations apart, archived or old ones too, most recently active first", async () => {
  const { fetchImpl, calls } = fakeFetch({
    "/api/sessions": { sessions: [
      { id: "p1", path: "/s/p1", cwd: "/a", created: at(0), modified: at(30), messageCount: 1, firstMessage: "recent" },
      { id: "p2", path: "/s/p2", cwd: "/a", created: at(0), modified: at(10), messageCount: 1, firstMessage: "starred and archived", archived: true },
    ] },
    "/api/codex/sessions": { sessions: [{ id: "c1", name: "Starred", cwd: "/old", updatedAt: at(20) }] },
    "/api/claude/sessions": { sessions: [] },
  });
  const favorites = [
    { kind: "pi", id: "p2", title: "", cwd: "/a", favoritedAt: 1 },
    { kind: "codex", id: "c1", title: "Starred", cwd: "/old", favoritedAt: 2 },
    // Beyond the fetched window: listed from its snapshot.
    { kind: "claude", id: "k9", title: "Old review", cwd: "/b", projectRoot: "/b", favoritedAt: 3 },
    // Deleted: Pi returns every session, so it is gone.
    { kind: "pi", id: "gone", title: "Gone", cwd: "/a", favoritedAt: 4 },
  ];
  const result = await loadRecentConversations({ fetchImpl, favorites, archivedProjects: new Set(["/old"]) });
  assert.deepEqual(result.conversations.map((conversation) => conversation.key), ["pi:p1"]);
  assert.deepEqual(result.favorites.map((conversation) => `${conversation.key} ${conversation.title}`), ["codex:c1 Starred", "pi:p2 starred and archived", "claude:k9 Old review"]);
  assert.deepEqual(result.favorites[2].target, { kind: "claude", id: "k9", cwd: "/b", title: "Old review" });
  assert.equal(result.favorites[1].target.session.id, "p2");
  assert.ok(calls.some((url) => url.includes("limit=200")));

  // A source that fails drops its favorites too; they can't be confirmed.
  const failing = fakeFetch({ "/api/sessions": { sessions: [] }, "/api/codex/sessions": new Response("{}", { status: 500 }), "/api/claude/sessions": { sessions: [] } });
  assert.deepEqual((await loadRecentConversations({ fetchImpl: failing.fetchImpl, favorites })).favorites.map((conversation) => conversation.key), ["claude:k9"]);
});

test("leaves out a source that fails", async () => {
  const { fetchImpl } = fakeFetch({
    "/api/sessions": new Response("{}", { status: 500 }),
    "/api/codex/sessions": { sessions: [{ id: "c1", name: "Thread", cwd: "/b", updatedAt: at(1) }] },
    "/api/claude/sessions": new Response("{}", { status: 403 }),
  });
  const result = await loadRecentConversations({ fetchImpl });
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
  const [c1, c2] = (await loadRecentConversations({ fetchImpl })).conversations;
  const hidden = hideConversation(hideConversation({}, c1), { ...c2, updatedAt: c2.updatedAt - 1 });
  const result = await loadRecentConversations({ fetchImpl, limit: 2, hidden });
  // c2 was active after it was removed.
  assert.deepEqual(result.conversations.map((conversation) => conversation.key), ["codex:c2", "codex:c3"]);
  assert.equal(new URL(calls.at(-1), "http://x").searchParams.get("limit"), "54", "with room for sessions of Bots");

  let many = {};
  for (let index = 0; index <= HIDDEN_CONVERSATION_LIMIT; index += 1) many = hideConversation(many, { key: `pi:${index}`, updatedAt: index });
  assert.equal(Object.keys(many).length, HIDDEN_CONVERSATION_LIMIT);
  assert.equal(many["pi:0"], undefined);
});

test("matches the active project's conversations, or any project's by title or folder name", () => {
  const conversation = (key, title, cwd, minute, projectRoot) => ({ key, kind: "codex", id: key, title, cwd, ...(projectRoot ? { projectRoot } : {}), updatedAt: minute, target: { kind: "codex", id: key, cwd } });
  const all = [
    conversation("a1", "Fix login", "/w/app", 1),
    conversation("a2", "Tidy docs", "/w/app-worktrees/x", 3, "/w/app"),
    conversation("b1", "288修复", "/w/tols_dark_knight", 2),
  ];
  const keys = (list) => list.map((item) => item.key);
  assert.deepEqual(keys(matchConversations(all, "", { cwd: "/w/app", projectRoot: "/w/app" })), ["a2", "a1"]);
  assert.deepEqual(keys(matchConversations(all, "", { cwd: null, projectRoot: null })), ["a2", "b1", "a1"]);
  assert.deepEqual(keys(matchConversations(all, " 288 ", { cwd: "/w/app", projectRoot: "/w/app" })), ["b1"]);
  assert.deepEqual(keys(matchConversations(all, "DARK", { cwd: "/w/app", projectRoot: "/w/app" })), ["b1"]);
  // The folder name, not the whole path.
  assert.deepEqual(keys(matchConversations(all, "/w/", { cwd: null, projectRoot: null })), []);
  assert.deepEqual(keys(matchConversations(all, "", { cwd: null, projectRoot: null }, 1)), ["a2"]);
});

test("sessions of Bots are not among what the user did last, but a search finds them", async () => {
  const pi = (id, minute, more) => ({ id, path: `/s/${id}`, cwd: "/a", name: id, created: at(0), modified: at(minute), messageCount: 1, firstMessage: "", ...more });
  const { fetchImpl } = fakeFetch({ "/api/sessions": { sessions: [pi("mine", 1), pi("[L7] docs", 9, { bot: { id: "l7", name: "L7" } })] }, "/api/codex/sessions": { sessions: [] }, "/api/claude/sessions": { sessions: [] } });
  const keys = (list) => list.map(({ id }) => id);
  assert.deepEqual(keys((await loadRecentConversations({ fetchImpl })).conversations), ["mine"]);
  const { conversations } = await loadRecentConversations({ fetchImpl, perKind: true });
  assert.deepEqual(keys(matchConversations(conversations, "", { cwd: "/a", projectRoot: "/a" })), ["mine"]);
  assert.deepEqual(keys(matchConversations(conversations, "docs", { cwd: null, projectRoot: null })), ["[L7] docs"]);
});

test("sessions only ever used elsewhere are found by a search but are not among the recent ones", () => {
  const mine = piConversation({ id: "a", path: "/a", cwd: "/repo", created: "", modified: "2026-01-02", messageCount: 1, firstMessage: "Mine", here: true });
  const cli = piConversation({ id: "b", path: "/b", cwd: "/repo", created: "", modified: "2026-01-03", messageCount: 1, firstMessage: "From a terminal", here: false });
  assert.equal(cli.elsewhere, true);
  assert.equal(mine.elsewhere, undefined);
  assert.deepEqual(matchConversations([mine, cli], "", { cwd: "/repo", projectRoot: null }).map(({ id }) => id), ["a"]);
  assert.deepEqual(matchConversations([mine, cli], "terminal", { cwd: "/repo", projectRoot: null }).map(({ id }) => id), ["b"]);
});
