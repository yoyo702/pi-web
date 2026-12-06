import assert from "node:assert/strict";
import test from "node:test";
import { linkSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { isInsideWriteRoot, assertInsideWriteRoot, resolveScopedPath, writeScopeMessage, inputPaths, schemaHasPathField } = await jiti.import("./write-scope.ts");

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-write-scope-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "worktree"), outside = join(dir, "outside");
  mkdirSync(join(root, "src"), { recursive: true }); mkdirSync(outside);
  writeFileSync(join(root, "src", "a.txt"), "a"); writeFileSync(join(outside, "secret.txt"), "s");
  return { dir, root, outside };
}

test("an absolute path outside the root is refused", async (t) => {
  const { root, outside } = fixture(t);
  assert.equal(await isInsideWriteRoot(root, join(outside, "secret.txt")), false);
  assert.equal(await isInsideWriteRoot(root, join(outside, "new.txt")), false);
  await assert.rejects(assertInsideWriteRoot(root, join(outside, "secret.txt")), { message: `只能修改 ${root} 内的文件` });
  assert.equal(writeScopeMessage(root), `只能修改 ${root} 内的文件`);
});

test("a ../ escape and a sibling with the root as a name prefix are refused", async (t) => {
  const { root, dir } = fixture(t);
  assert.equal(await isInsideWriteRoot(root, resolveScopedPath(join(root, "src"), "../../outside/secret.txt")), false);
  mkdirSync(`${root}-other`);
  assert.equal(await isInsideWriteRoot(root, join(`${root}-other`, "x.txt")), false);
  assert.equal(await isInsideWriteRoot(root, dir), false);
});

test("a symlink inside the root pointing outside is refused, for files and directories", async (t) => {
  const { root, outside } = fixture(t);
  symlinkSync(outside, join(root, "linkdir"));
  symlinkSync(join(outside, "secret.txt"), join(root, "linkfile"));
  symlinkSync(join(outside, "missing.txt"), join(root, "dangling"));
  assert.equal(await isInsideWriteRoot(root, join(root, "linkdir", "secret.txt")), false);
  assert.equal(await isInsideWriteRoot(root, join(root, "linkdir", "new", "deep.txt")), false);
  assert.equal(await isInsideWriteRoot(root, join(root, "linkfile")), false);
  assert.equal(await isInsideWriteRoot(root, join(root, "dangling")), false);
});

test("existing files, the root itself and new files in new subfolders inside the root are allowed", async (t) => {
  const { root } = fixture(t);
  assert.equal(await isInsideWriteRoot(root, join(root, "src", "a.txt")), true);
  assert.equal(await isInsideWriteRoot(root, root), true);
  assert.equal(await isInsideWriteRoot(root, resolveScopedPath(root, "new/sub/folder/file.ts")), true);
  assert.equal(await isInsideWriteRoot(root, resolveScopedPath(root, "@src/../src/b.txt")), true);
  // A root reached through a symlink still contains its own files.
  const alias = `${root}-alias`; symlinkSync(root, alias);
  assert.equal(await isInsideWriteRoot(alias, join(root, "src", "a.txt")), true);
  assert.equal(await isInsideWriteRoot(root, join(alias, "src", "new.txt")), true);
  await assertInsideWriteRoot(root, join(root, "src", "c.txt"));
});

test("an existing hard-linked file inside the root is refused", async (t) => {
  const { root, outside } = fixture(t);
  linkSync(join(outside, "secret.txt"), join(root, "hard.txt"));
  await assert.rejects(assertInsideWriteRoot(root, join(root, "hard.txt")), (error) => error.message.startsWith(`只能修改 ${root} 内的文件`) && error.message.includes("硬链接"));
  await assertInsideWriteRoot(root, join(root, "src"));
});

test("input paths are read from known fields and array entries; schemas without them are unconfinable", () => {
  assert.deepEqual(inputPaths({ path: "a" }), ["a"]);
  assert.deepEqual(inputPaths({ file_path: "a", edits: [{ filePath: "b" }, { file: "c" }, "x"] }), ["a", "b", "c"]);
  assert.equal(inputPaths({ patch: "*** Update File: a" }), null);
  assert.equal(inputPaths(null), null);
  assert.equal(schemaHasPathField({ type: "object", properties: { path: { type: "string" } } }), true);
  assert.equal(schemaHasPathField({ type: "object", properties: { files: { type: "array", items: { type: "object", properties: { file_path: {} } } } } }), true);
  assert.equal(schemaHasPathField({ type: "object", properties: { patch: { type: "string" } } }), false);
});
