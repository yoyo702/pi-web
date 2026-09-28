import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { addRecentFile, parseRecentFiles, projectRelativePath, removeFilePaths, renameFilePaths } = await jiti.import("./recent-files.ts");

const entry = (path, openedAt = 1) => ({ path, projectRoot: "/repo", openedAt });

test("keeps recent files newest first, once each, up to the limit", () => {
  let files = [];
  files = addRecentFile(files, entry("/repo/a.ts", 1));
  files = addRecentFile(files, entry("/repo/b.ts", 2));
  files = addRecentFile(files, entry("/repo/a.ts", 3));
  assert.deepEqual(files.map((file) => `${file.path}@${file.openedAt}`), ["/repo/a.ts@3", "/repo/b.ts@2"]);
  assert.deepEqual(addRecentFile(files, entry("/repo/c.ts"), 2).map((file) => file.path), ["/repo/c.ts", "/repo/a.ts"]);
});

test("reads only well-formed stored entries", () => {
  assert.deepEqual(parseRecentFiles(null), []);
  assert.deepEqual(parseRecentFiles("{bad"), []);
  assert.deepEqual(parseRecentFiles(JSON.stringify({ path: "/x" })), []);
  assert.deepEqual(parseRecentFiles(JSON.stringify([entry("/repo/a.ts"), { path: "", projectRoot: "/repo", openedAt: 1 }, { path: "/b" }])), [entry("/repo/a.ts")]);
});

test("follows renames and deletes of a file or a folder, and nothing else", () => {
  const files = [entry("/repo/src/a.ts"), entry("/repo/src-old/b.ts"), entry("/repo/src")];
  assert.deepEqual(renameFilePaths(files, "/repo/src", "/repo/lib").map((file) => file.path), ["/repo/lib/a.ts", "/repo/src-old/b.ts", "/repo/lib"]);
  assert.equal(renameFilePaths(files, "/repo/none", "/repo/x"), files);
  assert.deepEqual(removeFilePaths(files, "/repo/src").map((file) => file.path), ["/repo/src-old/b.ts"]);
  assert.equal(removeFilePaths(files, "/repo/none"), files);
});

test("shows a file relative to its project", () => {
  assert.equal(projectRelativePath("/repo/src/a.ts", "/repo"), "src/a.ts");
  assert.equal(projectRelativePath("/elsewhere/a.ts", "/repo"), "/elsewhere/a.ts");
});
