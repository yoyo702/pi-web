import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ops = require("../server/dev-tasks/gitops.cjs");

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).trim();

function makeRepo() {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gitops-")));
  const root = path.join(parent, "repo");
  fs.mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "T");
  git(root, "config", "user.email", "t@example.com");
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  return { parent, root };
}
const cleanup = (p) => fs.rmSync(p, { recursive: true, force: true });
const commitFile = (cwd, file, text, msg) => {
  fs.writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", msg);
};

test("worktree branches from the target branch head", () => {
  const { parent, root } = makeRepo();
  try {
    const head = git(root, "rev-parse", "main");
    const wt = ops.createSpecWorktree({ repoRoot: root, targetBranch: "main", taskId: "t1", specId: "s1" });
    assert.equal(wt.baseSha, head);
    assert.equal(wt.branch, "dev-tasks/t1/s1");
    assert.equal(wt.path, `${root}-worktrees/dev-tasks-t1-s1`);
    assert.equal(git(wt.path, "rev-parse", "HEAD"), head);
    assert.equal(ops.currentBranch(wt.path), "dev-tasks/t1/s1");
    assert.throws(() => ops.createSpecWorktree({ repoRoot: root, targetBranch: "main", taskId: "t1", specId: "s1" }), (e) => e.status === 409);
  } finally { cleanup(parent); }
});

test("dirty target refuses merge and changes nothing", () => {
  const { parent, root } = makeRepo();
  try {
    const wt = ops.createSpecWorktree({ repoRoot: root, targetBranch: "main", taskId: "t", specId: "s" });
    commitFile(wt.path, "b.txt", "b\n", "spec");
    fs.writeFileSync(path.join(root, "dirty.txt"), "x");
    const head = git(root, "rev-parse", "HEAD");
    assert.equal(ops.isClean(root), false);
    assert.throws(() => ops.squashMerge({ targetPath: root, specBranch: wt.branch, message: "m", hiddenRef: "refs/dev-tasks/t/s", expectedBranch: "main" }), (e) => e.status === 409);
    assert.equal(git(root, "rev-parse", "HEAD"), head);
    assert.equal(git(root, "for-each-ref", "refs/dev-tasks"), "");
  } finally { cleanup(parent); }
});

test("squash produces one commit with the trailer and keeps the hidden ref", () => {
  const { parent, root } = makeRepo();
  try {
    const wt = ops.createSpecWorktree({ repoRoot: root, targetBranch: "main", taskId: "t", specId: "s" });
    commitFile(wt.path, "b.txt", "b\n", "c1");
    commitFile(wt.path, "c.txt", "c\n", "c2");
    const base = git(root, "rev-parse", "HEAD");
    const message = "feat: thing\n\nSummary line\n\nDev-Task: t/s";
    const r = ops.squashMerge({ targetPath: root, specBranch: wt.branch, message, hiddenRef: "refs/dev-tasks/t/s", expectedBranch: "main" });
    assert.equal(r.commitSha, git(root, "rev-parse", "HEAD"));
    assert.equal(git(root, "rev-list", "--count", `${base}..HEAD`), "1");
    assert.equal(git(root, "log", "-1", "--format=%B"), message);
    assert.equal(git(root, "rev-parse", "refs/dev-tasks/t/s"), git(wt.path, "rev-parse", "HEAD"));
    assert.ok(fs.existsSync(path.join(root, "c.txt")));
    const again = ops.squashMerge({ targetPath: root, specBranch: wt.branch, message, hiddenRef: "refs/dev-tasks/t/s", expectedBranch: "main" });
    assert.deepEqual(again, { commitSha: r.commitSha, empty: true });
    assert.equal(ops.isClean(root), true);
  } finally { cleanup(parent); }
});

test("second conflicting spec reports conflict and leaves target clean", () => {
  const { parent, root } = makeRepo();
  try {
    const w1 = ops.createSpecWorktree({ repoRoot: root, targetBranch: "main", taskId: "t", specId: "s1" });
    const w2 = ops.createSpecWorktree({ repoRoot: root, targetBranch: "main", taskId: "t", specId: "s2" });
    commitFile(w1.path, "a.txt", "from one\n", "s1");
    commitFile(w2.path, "a.txt", "from two\n", "s2");
    ops.squashMerge({ targetPath: root, specBranch: w1.branch, message: "feat: one", hiddenRef: "refs/dev-tasks/t/s1", expectedBranch: "main" });
    const head = git(root, "rev-parse", "HEAD");
    const r = ops.squashMerge({ targetPath: root, specBranch: w2.branch, message: "feat: two", hiddenRef: "refs/dev-tasks/t/s2", expectedBranch: "main" });
    assert.equal(r.conflict, true);
    assert.deepEqual(r.files, ["a.txt"]);
    assert.equal(git(root, "rev-parse", "HEAD"), head);
    assert.equal(git(root, "status", "--porcelain"), "");
    assert.ok(!fs.existsSync(path.join(root, ".git", "MERGE_HEAD")));
    assert.ok(!fs.existsSync(path.join(root, ".git", "SQUASH_MSG")));
    assert.equal(ops.isClean(root), true);
  } finally { cleanup(parent); }
});

test("rollback restores the pre-merge head", () => {
  const { parent, root } = makeRepo();
  try {
    const wt = ops.createSpecWorktree({ repoRoot: root, targetBranch: "main", taskId: "t", specId: "s" });
    commitFile(wt.path, "b.txt", "b\n", "c1");
    const pre = git(root, "rev-parse", "HEAD");
    ops.squashMerge({ targetPath: root, specBranch: wt.branch, message: "feat: x", hiddenRef: "refs/dev-tasks/t/s", expectedBranch: "main" });
    ops.rollbackTo(root, pre);
    assert.equal(git(root, "rev-parse", "HEAD"), pre);
    assert.ok(!fs.existsSync(path.join(root, "b.txt")));
  } finally { cleanup(parent); }
});

test("remove deletes worktree and branch", () => {
  const { parent, root } = makeRepo();
  try {
    const wt = ops.createSpecWorktree({ repoRoot: root, targetBranch: "main", taskId: "t", specId: "s" });
    ops.removeSpecWorktree({ repoRoot: root, path: wt.path, branch: wt.branch });
    assert.ok(!fs.existsSync(wt.path));
    assert.equal(git(root, "branch", "--list", wt.branch), "");
    assert.throws(() => ops.removeSpecWorktree({ repoRoot: root, path: wt.path, branch: wt.branch }), /not a working tree|is not|No such|fatal/i);
  } finally { cleanup(parent); }
});

test("diffPackage writes log, stat and diff", () => {
  const { parent, root } = makeRepo();
  try {
    const base = git(root, "rev-parse", "HEAD");
    commitFile(root, "b.txt", "bee\n", "add b");
    const out = path.join(parent, "pkg.diff");
    const r = ops.diffPackage({ cwd: root, baseSha: base, head: "HEAD", outFile: out });
    const text = fs.readFileSync(out, "utf8");
    assert.equal(r.file, out);
    assert.equal(r.bytes, Buffer.byteLength(text));
    assert.equal(r.commits, 1);
    assert.match(text, /add b/);
    assert.match(text, /b\.txt/);
    assert.match(text, /\+bee/);
  } finally { cleanup(parent); }
});

test("squashInPlace squashes own commits and keeps commits when foreign commits interleave", () => {
  const { parent, root } = makeRepo();
  try {
    const trailer = "Dev-Task: t/s";
    const base = git(root, "rev-parse", "HEAD");
    commitFile(root, "b.txt", "b\n", `one\n\n${trailer}`);
    commitFile(root, "c.txt", "c\n", `two\n\n${trailer}`);
    const r = ops.squashInPlace({ cwd: root, baseSha: base, trailer, message: `feat: both\n\n${trailer}` });
    assert.equal(git(root, "rev-list", "--count", `${base}..HEAD`), "1");
    assert.equal(r.commitSha, git(root, "rev-parse", "HEAD"));
    assert.ok(fs.existsSync(path.join(root, "c.txt")));

    const base2 = git(root, "rev-parse", "HEAD");
    commitFile(root, "d.txt", "d\n", `three\n\n${trailer}`);
    commitFile(root, "e.txt", "e\n", "foreign");
    const k = ops.squashInPlace({ cwd: root, baseSha: base2, trailer, message: "x" });
    assert.equal(k.kept, true);
    assert.ok(k.reason);
    assert.equal(git(root, "rev-list", "--count", `${base2}..HEAD`), "2");

    git(root, "checkout", "-q", "-b", "other", base);
    const k2 = ops.squashInPlace({ cwd: root, baseSha: base2, trailer, message: "x" });
    assert.equal(k2.kept, true);
  } finally { cleanup(parent); }
});

test("linkDependencies links only with identical lockfiles", () => {
  const { parent, root } = makeRepo();
  try {
    fs.writeFileSync(path.join(root, "package-lock.json"), "{}");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "lock");
    fs.mkdirSync(path.join(root, "node_modules"));
    fs.writeFileSync(path.join(root, "node_modules", "m.txt"), "m");
    const w1 = ops.createSpecWorktree({ repoRoot: root, targetBranch: "main", taskId: "t", specId: "s1" });
    assert.equal(ops.linkDependencies({ repoRoot: root, worktree: w1.path }), "linked");
    assert.ok(fs.lstatSync(path.join(w1.path, "node_modules")).isSymbolicLink());
    assert.ok(fs.existsSync(path.join(w1.path, "node_modules", "m.txt")));
    assert.equal(ops.linkDependencies({ repoRoot: root, worktree: w1.path }), "skipped");

    const w2 = ops.createSpecWorktree({ repoRoot: root, targetBranch: "main", taskId: "t", specId: "s2" });
    fs.writeFileSync(path.join(w2.path, "package-lock.json"), "{\"x\":1}");
    assert.equal(ops.linkDependencies({ repoRoot: root, worktree: w2.path }), "skipped");
    assert.ok(!fs.existsSync(path.join(w2.path, "node_modules")));
  } finally { cleanup(parent); }
});

test("linkDependencies never links a Next.js project or when disabled, also in a subfolder", () => {
  const { parent, root } = makeRepo();
  try {
    for (const folder of [root, path.join(root, "app")]) {
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, "package-lock.json"), "{}");
      fs.writeFileSync(path.join(folder, "package.json"), JSON.stringify({ devDependencies: { next: "16" } }));
    }
    fs.writeFileSync(path.join(root, "app", "package.json"), JSON.stringify({ dependencies: {} }));
    git(root, "add", "-A");
    git(root, "commit", "-qm", "projects");
    for (const folder of [root, path.join(root, "app")]) fs.mkdirSync(path.join(folder, "node_modules"));
    const wt = ops.createSpecWorktree({ repoRoot: root, targetBranch: "main", taskId: "t", specId: "s" });
    assert.equal(ops.linkDependencies({ repoRoot: root, worktree: wt.path }), "next");
    assert.equal(ops.linkDependencies({ repoRoot: root, worktree: wt.path, relative: "app", enabled: false }), "disabled");
    assert.ok(!fs.existsSync(path.join(wt.path, "node_modules")) && !fs.existsSync(path.join(wt.path, "app", "node_modules")));
    assert.equal(ops.linkDependencies({ repoRoot: root, worktree: wt.path, relative: "app" }), "linked");
    assert.ok(fs.lstatSync(path.join(wt.path, "app", "node_modules")).isSymbolicLink());
  } finally { cleanup(parent); }
});

test("trackedChanges, restoreTracked and dirtyPaths use repository-relative paths, also from a subfolder", () => {
  const { parent, root } = makeRepo();
  try {
    fs.mkdirSync(path.join(root, "sub"));
    fs.writeFileSync(path.join(root, "sub", "b.txt"), "b\n");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "sub");
    const sub = path.join(root, "sub");
    fs.writeFileSync(path.join(root, "a.txt"), "changed\n");
    fs.writeFileSync(path.join(sub, "b.txt"), "changed\n");
    git(root, "add", "sub/b.txt");
    fs.writeFileSync(path.join(sub, "new.txt"), "untracked\n");
    assert.deepEqual([...ops.trackedChanges(sub).keys()].sort(), ["a.txt", "sub/b.txt"]);
    assert.deepEqual(ops.dirtyPaths(sub).sort(), ["a.txt", "sub/b.txt", "sub/new.txt"]);
    assert.deepEqual(ops.restoreTracked(sub, ["a.txt", "sub/b.txt"]).sort(), ["a.txt", "sub/b.txt"]);
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "one\n");
    assert.equal(fs.readFileSync(path.join(sub, "b.txt"), "utf8"), "b\n");
    assert.equal(fs.readFileSync(path.join(sub, "new.txt"), "utf8"), "untracked\n", "untracked files are never touched");
  } finally { cleanup(parent); }
});

test("conflict, resolve in the spec worktree, retry succeeds and hidden ref follows the new tip", () => {
  const { parent, root } = makeRepo();
  try {
    const w1 = ops.createSpecWorktree({ repoRoot: root, targetBranch: "main", taskId: "t", specId: "s1" });
    const w2 = ops.createSpecWorktree({ repoRoot: root, targetBranch: "main", taskId: "t", specId: "s2" });
    commitFile(w1.path, "a.txt", "from one\n", "s1");
    commitFile(w2.path, "a.txt", "from two\n", "s2");
    const args = (w) => ({ targetPath: root, specBranch: w.branch, message: "feat: x", hiddenRef: `refs/dev-tasks/t/${w.branch.split("/")[2]}`, expectedBranch: "main" });
    ops.squashMerge(args(w1));
    assert.equal(ops.squashMerge(args(w2)).conflict, true);
    const stale = git(root, "rev-parse", "refs/dev-tasks/t/s2");
    try { git(w2.path, "merge", "main"); } catch { /* conflict expected */ }
    fs.writeFileSync(path.join(w2.path, "a.txt"), "resolved\n");
    git(w2.path, "add", "-A");
    git(w2.path, "commit", "-qm", "resolve");
    const r = ops.squashMerge(args(w2));
    assert.equal(r.conflict, undefined);
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "resolved\n");
    const tip = git(w2.path, "rev-parse", "HEAD");
    assert.notEqual(stale, tip);
    assert.equal(git(root, "rev-parse", "refs/dev-tasks/t/s2"), tip);
  } finally { cleanup(parent); }
});

test("squashMerge refuses a wrong or detached branch and a bad hidden ref", () => {
  const { parent, root } = makeRepo();
  try {
    const wt = ops.createSpecWorktree({ repoRoot: root, targetBranch: "main", taskId: "t", specId: "s" });
    commitFile(wt.path, "b.txt", "b\n", "c1");
    const base = { targetPath: root, specBranch: wt.branch, message: "m", hiddenRef: "refs/dev-tasks/t/s" };
    const head = git(root, "rev-parse", "HEAD");
    assert.throws(() => ops.squashMerge({ ...base, expectedBranch: "other" }), (e) => e.status === 409);
    assert.throws(() => ops.squashMerge(base), (e) => e.status === 400);
    assert.throws(() => ops.squashMerge({ ...base, expectedBranch: "main", hiddenRef: "refs/heads/x" }), (e) => e.status === 400);
    git(root, "checkout", "-q", "--detach");
    assert.throws(() => ops.squashMerge({ ...base, expectedBranch: "main" }), (e) => e.status === 409);
    assert.equal(git(root, "rev-parse", "HEAD"), head);
    assert.equal(git(root, "for-each-ref", "refs/dev-tasks"), "");
  } finally { cleanup(parent); }
});

test("invalid or glob ids create nothing", () => {
  const { parent, root } = makeRepo();
  try {
    for (const specId of ["bad id", "a..b", "x*"]) {
      assert.throws(() => ops.createSpecWorktree({ repoRoot: root, targetBranch: "main", taskId: "t", specId }), (e) => e.status === 400);
    }
    assert.ok(!fs.existsSync(`${root}-worktrees`));
    ops.createSpecWorktree({ repoRoot: root, targetBranch: "main", taskId: "t", specId: "s10" });
    assert.throws(() => ops.createSpecWorktree({ repoRoot: root, targetBranch: "main", taskId: "t", specId: "s1*" }), (e) => e.status === 400);
  } finally { cleanup(parent); }
});

test("non-conflict merge failure keeps git's message", () => {
  const { parent, root } = makeRepo();
  try {
    git(root, "checkout", "-q", "--orphan", "unrelated");
    git(root, "rm", "-rqf", ".");
    commitFile(root, "z.txt", "z\n", "root2");
    git(root, "checkout", "-q", "main");
    assert.throws(() => ops.squashMerge({ targetPath: root, specBranch: "unrelated", message: "m", hiddenRef: "refs/dev-tasks/t/n", expectedBranch: "main" }), /unrelated histories/);
    assert.equal(ops.isClean(root), true);
  } finally { cleanup(parent); }
});

const rejectHook = (root) => {
  const hook = path.join(root, ".git", "hooks", "commit-msg");
  fs.writeFileSync(hook, "#!/bin/sh\necho rejected >&2\nexit 1\n", { mode: 0o755 });
};

test("squashMerge commit rejected by a hook: no merge commit, changes stay staged, error says so", () => {
  const { parent, root } = makeRepo();
  try {
    const wt = ops.createSpecWorktree({ repoRoot: root, targetBranch: "main", taskId: "t", specId: "s" });
    commitFile(wt.path, "b.txt", "b\n", "s");
    const pre = git(root, "rev-parse", "HEAD");
    rejectHook(root);
    assert.throws(() => ops.squashMerge({ targetPath: root, specBranch: wt.branch, message: "m", hiddenRef: "refs/dev-tasks/t/s", expectedBranch: "main" }),
      (e) => e.commitFailed === true && /暂存区/.test(e.message) && !/revert/.test(e.message));
    assert.equal(git(root, "rev-parse", "HEAD"), pre);
    assert.match(git(root, "status", "--porcelain"), /A  b\.txt/);
  } finally { cleanup(parent); }
});

test("squashInPlace commit rejected by a hook: HEAD is back at baseSha with changes staged", () => {
  const { parent, root } = makeRepo();
  try {
    const trailer = "Dev-Task: t/s";
    const base = git(root, "rev-parse", "HEAD");
    commitFile(root, "b.txt", "b\n", `one\n\n${trailer}`);
    rejectHook(root);
    assert.throws(() => ops.squashInPlace({ cwd: root, baseSha: base, trailer, message: "m" }), (e) => e.commitFailed === true && /暂存区/.test(e.message));
    assert.equal(git(root, "rev-parse", "HEAD"), base);
    assert.match(git(root, "status", "--porcelain"), /A  b\.txt/);
  } finally { cleanup(parent); }
});

test("conflict cleanup keeps a user's ignored file and never uses reset --hard", () => {
  const { parent, root } = makeRepo();
  try {
    const w1 = ops.createSpecWorktree({ repoRoot: root, targetBranch: "main", taskId: "t", specId: "s1" });
    const w2 = ops.createSpecWorktree({ repoRoot: root, targetBranch: "main", taskId: "t", specId: "s2" });
    commitFile(w1.path, "a.txt", "from one\n", "s1");
    commitFile(w2.path, "a.txt", "from two\n", "s2");
    ops.squashMerge({ targetPath: root, specBranch: w1.branch, message: "feat: one", hiddenRef: "refs/dev-tasks/t/s1", expectedBranch: "main" });
    fs.mkdirSync(path.join(root, ".git", "info"), { recursive: true });
    fs.appendFileSync(path.join(root, ".git", "info", "exclude"), "notes.txt\n");
    fs.writeFileSync(path.join(root, "notes.txt"), "mine\n");
    const r = ops.squashMerge({ targetPath: root, specBranch: w2.branch, message: "feat: two", hiddenRef: "refs/dev-tasks/t/s2", expectedBranch: "main" });
    assert.equal(r.conflict, true);
    assert.equal(fs.readFileSync(path.join(root, "notes.txt"), "utf8"), "mine\n");
    assert.equal(git(root, "status", "--porcelain"), "");
  } finally { cleanup(parent); }
});

test("squashMerge merges exactly expectedSha and refuses with 409 when the branch moved", () => {
  const { parent, root } = makeRepo();
  try {
    const wt = ops.createSpecWorktree({ repoRoot: root, targetBranch: "main", taskId: "t", specId: "s" });
    commitFile(wt.path, "b.txt", "b\n", "s");
    const observed = git(root, "rev-parse", `refs/heads/${wt.branch}`);
    commitFile(wt.path, "c.txt", "c\n", "late");
    const pre = git(root, "rev-parse", "HEAD");
    const args = { targetPath: root, specBranch: wt.branch, message: "m", hiddenRef: "refs/dev-tasks/t/s", expectedBranch: "main" };
    assert.throws(() => ops.squashMerge({ ...args, expectedSha: observed }), (e) => e.status === 409);
    assert.equal(git(root, "rev-parse", "HEAD"), pre);
    assert.equal(git(root, "status", "--porcelain"), "");
    const tip = git(root, "rev-parse", `refs/heads/${wt.branch}`);
    const r = ops.squashMerge({ ...args, expectedSha: tip });
    assert.equal(r.commitSha, git(root, "rev-parse", "HEAD"));
    assert.equal(git(root, "rev-parse", "refs/dev-tasks/t/s"), tip);
  } finally { cleanup(parent); }
});
