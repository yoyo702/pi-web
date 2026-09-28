import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { archiveProject, archivedPiSessionIds, archivedProjects, restoreProject, setPiSessionArchived } = await jiti.import("./pi-web-archive.ts");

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
