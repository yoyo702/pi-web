import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { addFavoriteConversation, addFavoriteFile, addFavoriteProject, archiveProject, archivedPiSessionIds, archivedProjects, favoriteConversations, favoriteFiles, favoriteProjects, removeFavoriteConversation, removeFavoriteFile, removeFavoriteProject, renameFavoriteFiles, renameFavoriteGroup, restoreProject, setFavoriteGroup, setPiSessionArchived } = await jiti.import("./pi-web-archive.ts");

// test-env.cjs points PI_WEB_ARCHIVE_FILE at a temp file; each test starts empty.
const file = process.env.PI_WEB_ARCHIVE_FILE;
test.beforeEach(() => fs.rmSync(file, { force: true }));

test("never uses the user's archive under tests", () => {
  assert.ok(file.startsWith(os.tmpdir()) || file.startsWith(fs.realpathSync(os.tmpdir())));
  assert.notEqual(file, path.join(os.homedir(), ".pi-web", "archive.json"));
});

test("archives and restores Pi sessions", () => {
  assert.deepEqual([...archivedPiSessionIds()], []);
  setPiSessionArchived("a", true);
  setPiSessionArchived("b", true);
  setPiSessionArchived("a", true);
  assert.deepEqual([...archivedPiSessionIds()], ["a", "b"]);
  setPiSessionArchived("a", false);
  assert.deepEqual([...archivedPiSessionIds()], ["b"]);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).version, 1);
});

test("restoring what is not archived writes nothing", () => {
  setPiSessionArchived("a", false);
  restoreProject("/repo");
  assert.equal(fs.existsSync(file), false);
});

test("archives projects newest first, replacing an older entry, and restores them", () => {
  archiveProject({ path: "/repo/a", cwd: "/repo/a", label: "a" }, 1);
  archiveProject({ path: "/repo/b", cwd: "/repo/b/sub", label: "b" }, 2);
  archiveProject({ path: "/repo/a", cwd: "/repo/a", label: "A" }, 3);
  assert.deepEqual(archivedProjects(), [
    { path: "/repo/a", cwd: "/repo/a", label: "A", archivedAt: 3 },
    { path: "/repo/b", cwd: "/repo/b/sub", label: "b", archivedAt: 2 },
  ]);
  restoreProject("/repo/a");
  assert.deepEqual(archivedProjects().map((project) => project.path), ["/repo/b"]);
  // Sessions and projects share the file without overwriting each other.
  setPiSessionArchived("s", true);
  assert.deepEqual(archivedProjects().map((project) => project.path), ["/repo/b"]);
  assert.deepEqual([...archivedPiSessionIds()], ["s"]);
});

test("stars conversations newest first, keeping the first star time, and unstars them", () => {
  addFavoriteConversation({ kind: "pi", id: "a", title: "First", cwd: "/repo" }, 1);
  addFavoriteConversation({ kind: "codex", id: "a", title: "Thread", cwd: "/repo/wt", projectRoot: "/repo" }, 2);
  addFavoriteConversation({ kind: "pi", id: "a", title: "Renamed", cwd: "/repo" }, 3);
  assert.deepEqual(favoriteConversations(), [
    { kind: "codex", id: "a", title: "Thread", cwd: "/repo/wt", projectRoot: "/repo", favoritedAt: 2 },
    { kind: "pi", id: "a", title: "Renamed", cwd: "/repo", favoritedAt: 1 },
  ]);
  archiveProject({ path: "/repo", cwd: "/repo", label: "repo" }, 4);
  removeFavoriteConversation("pi", "a");
  assert.deepEqual(favoriteConversations().map((favorite) => `${favorite.kind}:${favorite.id}`), ["codex:a"]);
  assert.deepEqual(archivedProjects().map((project) => project.path), ["/repo"]);
});

test("stars projects newest first, apart from archived ones, and unstars them", () => {
  addFavoriteProject({ path: "/repo/a", cwd: "/repo/a", label: "a" }, 1);
  addFavoriteProject({ path: "/repo/b", cwd: "/repo/b", label: "b" }, 2);
  addFavoriteProject({ path: "/repo/a", cwd: "/repo/a/sub", label: "A" }, 3);
  archiveProject({ path: "/repo/a", cwd: "/repo/a", label: "a" }, 4);
  assert.deepEqual(favoriteProjects(), [
    { path: "/repo/b", cwd: "/repo/b", label: "b", favoritedAt: 2 },
    { path: "/repo/a", cwd: "/repo/a/sub", label: "A", favoritedAt: 1 },
  ]);
  removeFavoriteProject("/repo/b");
  removeFavoriteProject("/repo/missing");
  assert.deepEqual(favoriteProjects().map((project) => project.path), ["/repo/a"]);
  assert.deepEqual(archivedProjects().map((project) => project.path), ["/repo/a"]);
  assert.throws(() => addFavoriteProject({ path: "/x", cwd: "", label: "x" }), { status: 400 });
});

test("stars files newest first, keeping the first star time, and unstars them", () => {
  addFavoriteFile({ path: "/repo/a/x.ts", projectRoot: "/repo/a" }, 1);
  addFavoriteFile({ path: "/repo/b/y.ts", projectRoot: "/repo/b" }, 2);
  addFavoriteFile({ path: "/repo/a/x.ts", projectRoot: "/repo/a" }, 3);
  assert.deepEqual(favoriteFiles(), [
    { path: "/repo/b/y.ts", projectRoot: "/repo/b", favoritedAt: 2 },
    { path: "/repo/a/x.ts", projectRoot: "/repo/a", favoritedAt: 1 },
  ]);
  removeFavoriteFile("/repo/b/y.ts");
  removeFavoriteFile("/repo/missing");
  assert.deepEqual(favoriteFiles().map((entry) => entry.path), ["/repo/a/x.ts"]);
  assert.throws(() => addFavoriteFile({ path: "/x", projectRoot: "" }), { status: 400 });

  // Renames and deletes of a folder carry the files under it.
  addFavoriteFile({ path: "/repo/a/src/y.ts", projectRoot: "/repo/a" }, 4);
  renameFavoriteFiles("/repo/a/src", "/repo/a/lib");
  assert.deepEqual(favoriteFiles().map((entry) => `${entry.path}@${entry.favoritedAt}`), ["/repo/a/lib/y.ts@4", "/repo/a/x.ts@1"]);
  removeFavoriteFile("/repo/a/lib");
  assert.deepEqual(favoriteFiles().map((entry) => entry.path), ["/repo/a/x.ts"]);
});

test("groups favorites of every kind, keeping the group when starred again, and renames or ungroups them", () => {
  addFavoriteConversation({ kind: "claude", id: "c1", title: "Chat", cwd: "/repo" }, 1);
  addFavoriteProject({ path: "/repo", cwd: "/repo", label: "repo" }, 2);
  addFavoriteFile({ path: "/repo/a.ts", projectRoot: "/repo" }, 3);
  setFavoriteGroup({ type: "conversation", kind: "claude", id: "c1" }, "  Work ");
  setFavoriteGroup({ type: "project", path: "/repo" }, "Work");
  setFavoriteGroup({ type: "file", path: "/repo/a.ts" }, "Docs");
  // Not starred: nothing to group.
  setFavoriteGroup({ type: "file", path: "/repo/missing.ts" }, "Docs");
  assert.equal(favoriteConversations()[0].group, "Work");
  assert.equal(favoriteProjects()[0].group, "Work");
  assert.deepEqual(favoriteFiles().map((item) => item.path), ["/repo/a.ts"]);

  addFavoriteConversation({ kind: "claude", id: "c1", title: "Renamed chat", cwd: "/repo" }, 9);
  assert.equal(favoriteConversations()[0].group, "Work");

  renameFavoriteGroup("  Work ", "Docs");
  assert.deepEqual([favoriteConversations()[0].group, favoriteProjects()[0].group, favoriteFiles()[0].group], ["Docs", "Docs", "Docs"]);
  renameFavoriteGroup("Docs", "");
  assert.deepEqual([favoriteConversations()[0], favoriteProjects()[0], favoriteFiles()[0]].map((item) => "group" in item), [false, false, false]);
  setFavoriteGroup({ type: "file", path: "/repo/a.ts" }, null);
  assert.equal("group" in favoriteFiles()[0], false);
});

test("rejects a favorite of an unknown kind or without an id or folder", () => {
  assert.throws(() => addFavoriteConversation({ kind: "shell", id: "a", title: "x", cwd: "/x" }), { status: 400 });
  assert.throws(() => addFavoriteConversation({ kind: "pi", id: "", title: "x", cwd: "/x" }), { status: 400 });
  assert.throws(() => addFavoriteConversation({ kind: "pi", id: "a", title: "x", cwd: "" }), { status: 400 });
  removeFavoriteConversation("pi", "missing");
  assert.equal(fs.existsSync(file), false);
});

test("rejects a project without a path, folder or name", () => {
  assert.throws(() => archiveProject({ path: "", cwd: "/x", label: "x" }), { status: 400 });
  assert.throws(() => archiveProject({ path: "/x", cwd: "/x", label: "" }), { status: 400 });
});

test("moves an unreadable file aside instead of overwriting it", () => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{not json");
  assert.deepEqual([...archivedPiSessionIds()], []);
  setPiSessionArchived("a", true);
  assert.deepEqual([...archivedPiSessionIds()], ["a"]);
  const aside = fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith(`${path.basename(file)}.corrupt-`));
  assert.equal(aside.length, 1);
  assert.equal(fs.readFileSync(path.join(path.dirname(file), aside[0]), "utf8"), "{not json");
  for (const name of aside) fs.rmSync(path.join(path.dirname(file), name));
});
