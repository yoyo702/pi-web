import test from "node:test";
import assert from "node:assert/strict";
import { filterSessionsByQuery, getSessionDisplayTitle, resolveSessionLineage, sortSessionsByRecent, withSessionSearchAncestors } from "./session-list.ts";

function session(id, modified, parentSessionId, name) {
  return {
    id,
    path: `/sessions/${id}.jsonl`,
    cwd: "/workspace",
    created: modified,
    modified,
    messageCount: 1,
    firstMessage: `message ${id}`,
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(name ? { name } : {}),
  };
}

test("search keeps the ancestor path but excludes siblings, other groups and unavailable parents", () => {
  const root = session("root", "2026-09-20");
  const child = session("child", "2026-09-21", "root");
  const leaf = session("leaf", "2026-09-22", "child");
  const sibling = session("sibling", "2026-09-23", "root");
  const all = [leaf, sibling, root, child];
  assert.deepEqual(withSessionSearchAncestors(all, [leaf], () => "same").map((item) => item.id), ["leaf", "root", "child"]);
  assert.deepEqual(withSessionSearchAncestors(all, [leaf], (item) => item.id === "root" ? "another-group" : "same").map((item) => item.id), ["leaf", "child"]);
  assert.deepEqual(withSessionSearchAncestors([leaf, root], [leaf], () => "same"), [leaf]);
  assert.deepEqual(withSessionSearchAncestors(all, [], () => "same"), []);
});

test("search ancestor traversal terminates on malformed cyclic ancestry", () => {
  const a = session("a", "2026-09-20", "b");
  const b = session("b", "2026-09-21", "a");
  assert.deepEqual(withSessionSearchAncestors([a, b], [a], () => "same"), [a, b]);
});

test("sorts the flat session list by latest activity with deterministic ties", () => {
  const sessions = [
    session("b", "2026-09-23T08:00:00.000Z"),
    session("c", "2026-09-23T09:00:00.000Z"),
    session("a", "2026-09-23T08:00:00.000Z"),
  ];
  assert.deepEqual(sortSessionsByRecent(sessions).map((item) => item.id), ["c", "a", "b"]);
  assert.deepEqual(sessions.map((item) => item.id), ["b", "c", "a"]);
});

test("resolves both the direct fork source and the original root", () => {
  const root = session("root", "2026-09-20T08:00:00.000Z", undefined, "Original task");
  const child = session("child", "2026-09-21T08:00:00.000Z", "root", "First fork");
  const leaf = session("leaf", "2026-09-22T08:00:00.000Z", "child", "Second fork");
  const lineage = resolveSessionLineage(leaf, [leaf, root, child]);
  assert.equal(lineage.parent?.id, "child");
  assert.equal(lineage.root.id, "root");
  assert.equal(lineage.depth, 2);
  assert.equal(lineage.missingParent, false);
  assert.equal(lineage.lineageComplete, true);
});

test("keeps a fork visible when its parent session is unavailable", () => {
  const fork = session("fork", "2026-09-22T08:00:00.000Z", "deleted-parent");
  const lineage = resolveSessionLineage(fork, [fork]);
  assert.equal(lineage.isFork, true);
  assert.equal(lineage.parent, null);
  assert.equal(lineage.missingParent, true);
  assert.equal(lineage.lineageComplete, false);
});

test("marks a lineage incomplete when an older ancestor is unavailable", () => {
  const child = session("child", "2026-09-21T08:00:00.000Z", "missing-root", "Available parent");
  const leaf = session("leaf", "2026-09-22T08:00:00.000Z", "child", "Fork");
  const lineage = resolveSessionLineage(leaf, [leaf, child]);
  assert.equal(lineage.parent?.id, "child");
  assert.equal(lineage.root.id, "child");
  assert.equal(lineage.missingParent, false);
  assert.equal(lineage.lineageComplete, false);
});

test("uses the explicit name before message and id fallbacks", () => {
  assert.equal(getSessionDisplayTitle(session("named", "2026-09-22T08:00:00.000Z", undefined, "Named session")), "Named session");
  assert.equal(getSessionDisplayTitle(session("plain", "2026-09-22T08:00:00.000Z")), "message plain");
});

test("filterSessionsByQuery: empty query returns all sessions unchanged", () => {
  const sessions = [session("a", "2026-09-22T08:00:00.000Z"), session("b", "2026-09-22T08:00:00.000Z")];
  assert.equal(filterSessionsByQuery(sessions, ""), sessions);
  assert.equal(filterSessionsByQuery(sessions, "   "), sessions);
});

test("filterSessionsByQuery: matches by display title (session.name)", () => {
  const match = session("a", "2026-09-22T08:00:00.000Z", undefined, "Refactor auth flow");
  const other = session("b", "2026-09-22T08:00:00.000Z", undefined, "Update docs");
  assert.deepEqual(filterSessionsByQuery([match, other], "auth"), [match]);
});

test("filterSessionsByQuery: matches by first message when there is no name", () => {
  const match = { ...session("a", "2026-09-22T08:00:00.000Z"), firstMessage: "Please add rate limiting to the API" };
  const other = { ...session("b", "2026-09-22T08:00:00.000Z"), firstMessage: "Fix the flaky CI job" };
  assert.deepEqual(filterSessionsByQuery([match, other], "rate limiting"), [match]);
});

test("filterSessionsByQuery: is case-insensitive", () => {
  const match = session("a", "2026-09-22T08:00:00.000Z", undefined, "Add DARK MODE toggle");
  assert.deepEqual(filterSessionsByQuery([match], "dark mode"), [match]);
});
