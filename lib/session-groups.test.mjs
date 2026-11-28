import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { SessionManager } from "@earendil-works/pi-coding-agent";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET, PATCH } = await jiti.import("../app/api/session-groups/route.ts");
const { sessionGroups, saveSessionGroup, assignSessionGroup, deleteSessionGroup, addFavoriteConversation, favoriteConversations, setPiSessionArchived, archivedPiSessionIds, inheritSessionGroup } = await jiti.import("./pi-web-archive.ts");
const { sessionGroupFor, sessionForkSubtree, sessionGroupActivity } = await jiti.import("./session-groups.ts");
const { createGroupedSession, inheritForkSessionGroup } = await jiti.import("./session-group-session.ts");
const { POST: createSession } = await jiti.import("../app/api/sessions/new/route.ts");
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
const oldSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
let dir, root, otherRoot, sessions;

test.beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-web-session-groups-"));
  root = join(dir, "app"); otherRoot = join(dir, "other");
  // Accessible real directories; session discovery itself uses this isolated
  // read-only cache so no personal session/config directories are scanned.
  mkdirSync(root); mkdirSync(otherRoot);
  process.env.PI_WEB_ARCHIVE_FILE = join(dir, "archive.json");
  process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
  process.env.PI_CODING_AGENT_SESSION_DIR = join(dir, "sessions");
  sessions = [
    { id: "a", cwd: root, projectRoot: root },
    { id: "b", cwd: join(root, "worktree"), projectRoot: root },
    { id: "c", cwd: otherRoot, projectRoot: otherRoot },
  ];
  globalThis.__piSessionListCache = { data: sessions, ts: Date.now() };
  globalThis.__piAllowedRootsCache = { roots: new Set([root, otherRoot]), expiresAt: Date.now() + 60_000 };
});
test.afterEach(() => {
  delete globalThis.__piSessionListCache;
  delete globalThis.__piAllowedRootsCache;
  if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  if (oldSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR; else process.env.PI_CODING_AGENT_SESSION_DIR = oldSessionDir;
  rmSync(dir, { recursive: true, force: true });
});
const patch = (body) => PATCH(new Request("http://localhost/api/session-groups", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
async function change(body) { const response = await patch(body); assert.equal(response.status, 200, JSON.stringify(await response.clone().json())); return (await response.json()).groups; }
const create = (name, sessionIds = [], projectRoot = root) => change({ action: "save", name, sessionIds, projectRoot });

test("groups multiple conversations and worktrees under one project, persisting apart from session files and favorites", async () => {
  const transcript = join(root, "session.jsonl");
  writeFileSync(transcript, "original transcript\n");
  addFavoriteConversation({ kind: "pi", id: "a", title: "A", cwd: root });
  setPiSessionArchived("b", true);
  const [group] = await create("  Sign-in   redesign  ", ["a", "b", "a"]);
  assert.equal(group.name, "Sign-in redesign");
  assert.deepEqual(group.sessionIds, ["a", "b"]);
  assert.equal(group.revision, 1);
  assert.equal((await GET()).status, 200);
  assert.deepEqual((await (await GET()).json()).groups, [group]);
  assert.deepEqual(JSON.parse(readFileSync(process.env.PI_WEB_ARCHIVE_FILE)).sessionGroups, [group]);
  assert.equal(statSync(process.env.PI_WEB_ARCHIVE_FILE).mode & 0o777, 0o600);
  assert.equal(readFileSync(transcript, "utf8"), "original transcript\n");
  assert.equal(favoriteConversations()[0].id, "a");
  assert.deepEqual([...archivedPiSessionIds()], ["b"]);
  addFavoriteConversation({ kind: "pi", id: "b", title: "B", cwd: root });
  setPiSessionArchived("b", false);
  assert.deepEqual(sessionGroups(), [group]);
  assert.equal(sessionGroupFor(sessions[1], [group]).id, group.id);
  assert.equal(sessionGroupFor({ ...sessions[0], projectRoot: otherRoot }, [group]), undefined);
});

test("moves a session between groups, preserves unrelated projects and guards against stale group edits", async () => {
  const [first] = await create("Feature", ["a", "b"]);
  const second = (await create("Tests", []))[1];
  const foreign = (await create("Feature", ["c"], otherRoot))[2];
  const moved = await change({ action: "assign", sessionId: "b", groupId: second.id });
  assert.deepEqual(moved.find((group) => group.id === first.id).sessionIds, ["a"]);
  assert.deepEqual(moved.find((group) => group.id === second.id).sessionIds, ["b"]);
  assert.deepEqual(moved.find((group) => group.id === foreign.id), foreign);
  const stale = await patch({ action: "save", ...first, name: "Stale edit" });
  assert.equal(stale.status, 409);
  assert.deepEqual(sessionGroups(), moved);
  await change({ action: "assign", sessionId: "b", groupId: null });
  assert.equal(sessionGroupFor(sessions[1], sessionGroups()), undefined);
  const current = sessionGroups().find((group) => group.id === second.id);
  await change({ action: "save", ...current, name: "Verification", sessionIds: ["a", "b"] });
  assert.deepEqual(sessionGroups().find((group) => group.id === first.id).sessionIds, []);
  const edited = sessionGroups().find((group) => group.id === second.id);
  await change({ action: "delete", id: edited.id, revision: edited.revision });
  assert.equal(sessionGroupFor(sessions[0], sessionGroups()), undefined);
  assert.deepEqual(sessionGroups().find((group) => group.id === foreign.id), foreign);
});

test("rejects missing sessions, cross-project members, duplicate names and invalid input without altering groups", async () => {
  const [group] = await create("Feature", ["a"]);
  for (const [body, status] of [
    [{ action: "save", projectRoot: root, name: "Feature", sessionIds: [] }, 409],
    [{ action: "save", projectRoot: root, name: "Other", sessionIds: ["c"] }, 400],
    [{ action: "save", projectRoot: root, name: "Other", sessionIds: ["missing"] }, 404],
    [{ action: "save", projectRoot: root, name: " ", sessionIds: [] }, 400],
    [{ action: "save", projectRoot: root, name: "x".repeat(61), sessionIds: [] }, 400],
    [{ action: "save", projectRoot: root, name: "Other", sessionIds: "a" }, 400],
    [{ action: "save", ...group, projectRoot: otherRoot, sessionIds: [] }, 400],
    [{ action: "assign", sessionId: "c", groupId: group.id }, 400],
    [{ action: "assign", sessionId: "missing", groupId: group.id }, 404],
    [{ action: "assign", sessionId: "a", groupId: "missing" }, 404],
    [{ action: "delete", id: group.id, revision: 0 }, 409],
    [{ action: "delete", id: group.id }, 400],
    [null, 400],
  ]) {
    assert.equal((await patch(body)).status, status, JSON.stringify(body));
    assert.deepEqual(sessionGroups(), [group]);
  }
  const malformed = await PATCH(new Request("http://localhost/api/session-groups", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: "{" }));
  assert.equal(malformed.status, 400);
});

test("legacy archive files gain groups without losing older metadata; deletion cleanup keeps empty groups", () => {
  writeFileSync(process.env.PI_WEB_ARCHIVE_FILE, JSON.stringify({ piSessions: ["old"], projects: [], favorites: [] }));
  assert.deepEqual(sessionGroups(), []);
  saveSessionGroup({ name: "Work", projectRoot: root, sessionIds: ["a"] });
  assignSessionGroup("a", "", null);
  assert.deepEqual(sessionGroups()[0].sessionIds, []);
  assert.deepEqual([...archivedPiSessionIds()], ["old"]);
  deleteSessionGroup(sessionGroups()[0].id, sessionGroups()[0].revision);
  assert.deepEqual(sessionGroups(), []);
});

test("new grouped conversations persist as empty SDK sessions without starting a runtime", async () => {
  const [group] = await create("Feature");
  const before = globalThis.__piSessions?.size ?? 0;
  const response = await createSession(new Request("http://localhost/api/sessions/new", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cwd: root, groupId: group.id }) }));
  assert.equal(response.status, 200);
  const { session: created } = await response.json();
  assert.ok(created.path.startsWith(dir));
  assert.equal(statSync(created.path).mode & 0o777, 0o600);
  const opened = SessionManager.open(created.path);
  assert.equal(opened.getSessionId(), created.id);
  assert.equal(opened.getCwd(), root);
  assert.equal(opened.getEntries().length, 0);
  assert.equal(created.messageCount, 0);
  assert.equal(sessionGroups()[0].sessionIds[0], created.id);
  assert.equal(globalThis.__piSessions?.size ?? 0, before);
  await assert.rejects(createGroupedSession(otherRoot, group.id, join(dir, "wrong")), (error) => error.status === 400);
  assert.equal(existsSync(join(dir, "wrong")), false);
  deleteSessionGroup(group.id, sessionGroups()[0].revision);
  await assert.rejects(createGroupedSession(root, group.id, join(dir, "missing")), (error) => error.status === 404);
  assert.equal(existsSync(join(dir, "missing")), false);
});

test("moving a whole fork tree is atomic, includes archived/differently grouped descendants and respects project boundaries", async () => {
  sessions[1].parentSessionId = "a";
  sessions[2].parentSessionId = "a"; // cross-project edge must be ignored
  sessions.push({ id: "d", parentSessionId: "b", cwd: root, projectRoot: root, archived: true });
  sessions.push({ id: "e", cwd: root, projectRoot: root });
  const [first] = await create("First", ["a", "b", "e"]);
  const second = (await create("Second", ["d"]))[1];
  const foreign = (await create("Foreign", ["c"], otherRoot))[2];
  const destination = (await create("Destination"))[3];
  assert.deepEqual(sessionForkSubtree(sessions, "a").map((item) => item.id), ["a", "b", "d"]);
  await change({ action: "assign", sessionId: "a", groupId: destination.id, includeDescendants: true });
  assert.deepEqual(sessionGroups().find((group) => group.id === destination.id).sessionIds, ["a", "b", "d"]);
  assert.deepEqual(sessionGroups().find((group) => group.id === first.id).sessionIds, ["e"]);
  assert.deepEqual(sessionGroups().find((group) => group.id === second.id).sessionIds, []);
  assert.deepEqual(sessionGroups().find((group) => group.id === foreign.id), foreign);
  const snapshot = sessionGroups();
  assert.equal((await patch({ action: "assign", sessionId: "a", groupId: foreign.id, includeDescendants: true })).status, 400);
  assert.deepEqual(sessionGroups(), snapshot);
  await change({ action: "assign", sessionId: "a", groupId: null, includeDescendants: true });
  assert.deepEqual(sessionGroups().find((group) => group.id === destination.id).sessionIds, []);
  assert.equal((await patch({ action: "assign", sessionId: "a", groupId: null, includeDescendants: "yes" })).status, 400);
  sessions[0].parentSessionId = "d";
  assert.deepEqual(sessionForkSubtree(sessions, "a").map((item) => item.id), ["a", "b", "d"]);
});

test("a failed group assignment rolls back only the newly created session or fork file", async () => {
  saveSessionGroup({ name: "Full", projectRoot: root, sessionIds: ["source", ...Array.from({ length: 9999 }, (_, index) => `member-${index}`)] });
  const snapshot = sessionGroups();
  const newSessionDir = join(dir, "new-session");
  await assert.rejects(createGroupedSession(root, snapshot[0].id, newSessionDir), /Too many sessions/);
  assert.deepEqual(readdirSync(newSessionDir), []);
  const source = join(root, "source.jsonl");
  const fork = join(root, "fork.jsonl");
  writeFileSync(source, "preserved source"); writeFileSync(fork, "new fork");
  assert.throws(() => inheritForkSessionGroup("source", "new-fork", fork, root), /Too many sessions/);
  assert.equal(existsSync(fork), false);
  assert.equal(readFileSync(source, "utf8"), "preserved source");
  assert.deepEqual(sessionGroups(), snapshot);
});

test("fork tree activity counts replies independently of read receipts and avoids counting active sessions twice", () => {
  assert.deepEqual(sessionGroupActivity([...sessions, sessions[0]], new Set(["a"]), new Set(["a", "b", "not-a-member"])), { running: 1, replyPending: 1 });
});

test("both RPC fork entry points inherit the source group while preserving source bytes and tree position", async () => {
  for (const kind of ["fork_current", "fork_empty", "fork_history", "fork_running"]) {
    const manager = SessionManager.create(root, join(dir, kind));
    const first = manager.appendMessage({ role: "user", content: "First question", timestamp: 1 });
    manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Answer" }], timestamp: 2, api: "test", provider: "test", model: "test", stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
    const last = manager.appendMessage({ role: "user", content: "Latest question", timestamp: 3 });
    saveSessionGroup({ name: kind, projectRoot: root, sessionIds: [manager.getSessionId()] });
    const sourcePath = manager.getSessionFile();
    const original = readFileSync(sourcePath, "utf8");
    const tip = manager.getLeafId();
    const wrapper = new AgentSessionWrapper({ sessionId: manager.getSessionId(), sessionFile: sourcePath, sessionManager: manager, isStreaming: kind === "fork_running", dispose() {} });
    try {
      const result = await wrapper.send(kind === "fork_current" ? { type: kind } : { type: "fork", entryId: kind === "fork_empty" ? first : last });
      assert.equal(result.cancelled, false);
      const group = sessionGroups().find((group) => group.name === kind);
      assert.deepEqual(group.sessionIds, [manager.getSessionId(), result.newSessionId]);
      assert.equal(manager.getSessionFile(), sourcePath);
      assert.equal(manager.getLeafId(), tip);
      assert.equal(readFileSync(sourcePath, "utf8"), original);
      assert.equal(wrapper.isAlive(), kind === "fork_running");
      inheritSessionGroup(manager.getSessionId(), result.newSessionId, root);
      assert.deepEqual(sessionGroups().find((item) => item.id === group.id), group);
    } finally { await wrapper.destroy(); }
  }
});
