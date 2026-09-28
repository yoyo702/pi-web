import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createSharedTasks, listWithGit, listWithWalk } = await jiti.import("./file-index-listing.ts");

function tempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function tree(root) {
  fs.mkdirSync(path.join(root, "src", "deep"), { recursive: true });
  fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
  fs.mkdirSync(path.join(root, "dist"));
  fs.writeFileSync(path.join(root, "a.txt"), "a");
  fs.writeFileSync(path.join(root, "src", "b.ts"), "b");
  fs.writeFileSync(path.join(root, "src", "deep", "c.ts"), "c");
  fs.writeFileSync(path.join(root, "node_modules", "pkg", "index.js"), "x");
  fs.writeFileSync(path.join(root, "dist", "out.js"), "x");
  fs.writeFileSync(path.join(root, "._a.txt"), "mac");
}

test("walks shallow files first, skipping node_modules and, unless asked, ignored output", async (t) => {
  const root = tempDir(t, "pi-web-index-walk-");
  tree(root);
  const progress = [];
  const listing = await listWithWalk(root, false, { onProgress: (files) => progress.push(files) });
  assert.deepEqual(listing, { files: ["a.txt", "src/b.ts", "src/deep/c.ts"], hardTruncated: false });
  assert.equal(progress.at(-1), 3);
  assert.deepEqual((await listWithWalk(root, true)).files.sort(), ["a.txt", "dist/out.js", "src/b.ts", "src/deep/c.ts"]);
});

test("a canceled walk stops with an AbortError", async (t) => {
  const root = tempDir(t, "pi-web-index-walk-abort-");
  tree(root);
  const controller = new AbortController();
  const walk = listWithWalk(root, false, { signal: controller.signal, onProgress: () => controller.abort() });
  await assert.rejects(walk, { name: "AbortError" });
});

test("lists a Git repository's tracked and untracked files, honouring .gitignore", async (t) => {
  const root = tempDir(t, "pi-web-index-git-");
  tree(root);
  fs.writeFileSync(path.join(root, ".gitignore"), "dist/\nnode_modules/\n");
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "a.txt", ".gitignore"], { cwd: root });
  let reported = 0;
  const listing = await listWithGit(root, { onProgress: (files) => { reported = files; } });
  assert.deepEqual(listing.files.sort(), [".gitignore", "a.txt", "src/b.ts", "src/deep/c.ts"]);
  assert.equal(listing.hardTruncated, false);
  assert.equal(reported, 4);
});

test("a folder outside any Git repository lists as null", async (t) => {
  const root = tempDir(t, "pi-web-index-nogit-");
  fs.writeFileSync(path.join(root, "a.txt"), "a");
  // GIT_CEILING_DIRECTORIES keeps git from finding a repository above the temp folder.
  process.env.GIT_CEILING_DIRECTORIES = path.dirname(root);
  t.after(() => { delete process.env.GIT_CEILING_DIRECTORIES; });
  assert.equal(await listWithGit(root), null);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(listWithGit(root, { signal: controller.signal }), { name: "AbortError" });
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("shared tasks run once per key and report progress while running", async () => {
  const tasks = createSharedTasks();
  const gate = deferred();
  let starts = 0;
  const start = async (_signal, report) => { starts += 1; report(42); return gate.promise; };
  const first = tasks.run("repo", start);
  const second = tasks.run("repo", start);
  assert.equal(starts, 1);
  assert.equal(tasks.progress("repo"), 42);
  gate.resolve("listing");
  assert.deepEqual(await Promise.all([first, second]), ["listing", "listing"]);
  assert.equal(tasks.progress("repo"), null);
});

test("a shared task is canceled only once every caller has left", async () => {
  const tasks = createSharedTasks();
  let taskSignal;
  const start = (signal) => new Promise((resolve, reject) => {
    taskSignal = signal;
    signal.addEventListener("abort", () => reject(signal.reason));
  });
  const a = new AbortController();
  const b = new AbortController();
  const first = tasks.run("repo", start, a.signal);
  const second = tasks.run("repo", start, b.signal);
  a.abort();
  await assert.rejects(first, { name: "AbortError" });
  assert.equal(taskSignal.aborted, false);
  b.abort();
  await assert.rejects(second, { name: "AbortError" });
  assert.equal(taskSignal.aborted, true);
  assert.equal(tasks.progress("repo"), null);
  // The next caller starts afresh.
  const again = tasks.run("repo", async () => "fresh");
  assert.equal(await again, "fresh");
});

test("a failed shared task is cleared so the next caller retries", async () => {
  const tasks = createSharedTasks();
  await assert.rejects(tasks.run("repo", async () => { throw new Error("disk gone"); }), /disk gone/);
  assert.equal(tasks.progress("repo"), null);
  assert.equal(await tasks.run("repo", async () => "retried"), "retried");
});
