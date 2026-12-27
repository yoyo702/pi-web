import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { findProjectFiles } = await jiti.import("./project-file-reference.ts");

test("only a single filename is accepted for project lookup", async () => {
  for (const name of ["", ".", "..", "docs/report.md", "dir\\report.md", "%2Ffile.md", "bad\0.md", "/tmp/file.md"]) {
    assert.equal(await findProjectFiles("", name), null);
  }
});

test("exact matches respect the workspace boundary and prefer a direct regular file", async t => {
  const base = await mkdtemp(path.join(tmpdir(), "project-lookup-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const cwd = path.join(base, "workspace");
  const name = "DEPLOY.local.md";
  for (const dir of ["console", "other", "node_modules"]) await mkdir(path.join(cwd, dir), { recursive: true });
  await writeFile(path.join(base, name), "");
  await symlink(base, path.join(cwd, "linked"), "dir");
  await writeFile(path.join(cwd, "node_modules", name), "");
  await writeFile(path.join(cwd, "console", "old-" + name), "");
  assert.deepEqual(await findProjectFiles(cwd, name), { matches: [], truncated: false });
  await writeFile(path.join(cwd, "console", name), "");
  assert.deepEqual(await findProjectFiles(cwd, name), { matches: ["console/" + name], truncated: false });
  await writeFile(path.join(cwd, "other", name), "");
  assert.deepEqual((await findProjectFiles(cwd, name)).matches.sort(), ["console/" + name, "other/" + name]);
  await symlink(path.join(base, name), path.join(cwd, name));
  assert.deepEqual((await findProjectFiles(cwd, name)).matches, []);
  await rm(path.join(cwd, name));
  await writeFile(path.join(cwd, name), "");
  assert.deepEqual((await findProjectFiles(cwd, name)).matches, [name]);
});

test("file routes validate segments and enforce real roots for ordinary previews", async t => {
  const { GET, POST } = await jiti.import("../app/api/files/[...path]/route.ts");
  const base = await mkdtemp(path.join(tmpdir(), "file-route-"));
  const cwd = path.join(base, "allowed");
  const cache = globalThis.__piAllowedRootsCache;
  t.after(async () => {
    globalThis.__piAllowedRootsCache = cache;
    await rm(base, { recursive: true, force: true });
  });
  globalThis.__piAllowedRootsCache = { roots: new Set([cwd]), expiresAt: Date.now() + 60000 };
  await mkdir(cwd);
  await writeFile(path.join(cwd, "ok.md"), "ok");
  await writeFile(path.join(base, "other.md"), "other");
  await symlink(path.join(base, "other.md"), path.join(cwd, "link.md"));
  const request = { nextUrl: new URL("http://example.com/?type=read&sessionId=550e8400-e29b-41d4-a716-446655440000") };
  const params = (...parts) => ({ params: Promise.resolve({ path: [...cwd.split(path.sep).filter(Boolean), ...parts] }) });
  assert.equal((await GET(request, params("ok.md"))).status, 200);
  assert.equal((await GET(request, params("link.md"))).status, 403);
  for (const handler of [GET, POST]) {
    assert.equal((await handler(request, params("..", "other.md"))).status, 400);
    assert.equal((await handler(request, params("dir/file.md"))).status, 400);
  }
});

test("concurrent lookups share a walk and removed choices invalidate the short cache", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "lookup-cache-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const folder of ["one", "two"]) {
    await mkdir(path.join(root, folder));
    await writeFile(path.join(root, folder, "file.md"), "");
  }
  const find = () => findProjectFiles(root, "file.md");
  const [a, b] = await Promise.all([find(), find()]);
  assert.equal(a, b);
  assert.equal(await find(), a);
  await rm(path.join(root, "two", "file.md"));
  assert.deepEqual(await find(), { matches: ["one/file.md"], truncated: false });
});
