import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { getGitOverview, getRailGitOverview, parseGitOverviewStatus } = await jiti.import("./git-overview.ts");

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function tempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeRepo(t) {
  const repo = tempDir(t, "pi-web-git-overview-");
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Test"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  fs.writeFileSync(path.join(repo, "b.txt"), "b\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "--no-verify", "-m", "init"]);
  return repo;
}

test("parses branch, upstream, ahead/behind and change counts, skipping rename sources", () => {
  const output = [
    "# branch.oid 0123",
    "# branch.head feat/x",
    "# branch.upstream origin/feat/x",
    "# branch.ab +2 -1",
    "1 .M N... 100644 100644 100644 0123 0123 a.txt",
    "2 R. N... 100644 100644 100644 0123 0123 R100 new name.txt",
    "old name.txt",
    "u UU N... 100644 100644 100644 100644 0123 0123 0123 c.txt",
    "? notes.md",
    "! ignored.log",
    "",
  ].join("\0");
  assert.deepEqual(parseGitOverviewStatus(output), { branch: "feat/x", upstream: "origin/feat/x", ahead: 2, behind: 1, changed: 3, untracked: 1, conflicted: 1 });
  assert.deepEqual(parseGitOverviewStatus("# branch.oid 0123\0# branch.head (detached)\0# branch.upstream origin/gone\0"), { branch: null, upstream: null, ahead: null, behind: null, changed: 0, untracked: 0, conflicted: 0 });
});

test("reports each directory's branch, local changes and unpushed commits, in order", async (t) => {
  const remote = tempDir(t, "pi-web-git-overview-remote-");
  git(remote, ["init", "-q", "--bare", "-b", "main"]);
  const repo = makeRepo(t);
  git(repo, ["remote", "add", "origin", remote]);
  git(repo, ["push", "-q", "-u", "origin", "main"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "changed\n");
  git(repo, ["commit", "-q", "--no-verify", "-am", "local"]);
  fs.writeFileSync(path.join(repo, "b.txt"), "dirty\n");
  fs.writeFileSync(path.join(repo, "new.txt"), "new\n");

  const clean = makeRepo(t);
  const plain = tempDir(t, "pi-web-git-overview-plain-");

  const [dirty, noUpstream, notGit] = await getGitOverview([repo, clean, plain]);
  assert.deepEqual(dirty, { cwd: repo, isGitRepository: true, branch: "main", upstream: "origin/main", ahead: 1, behind: 0, changed: 1, untracked: 1, conflicted: 0 });
  assert.deepEqual(noUpstream, { cwd: clean, isGitRepository: true, branch: "main", upstream: null, ahead: null, behind: null, changed: 0, untracked: 0, conflicted: 0 });
  assert.equal(notGit.isGitRepository, false);
  assert.equal(notGit.error, undefined);
});

test("a project folder that is not a repository lists the repositories inside it", async (t) => {
  const workspace = tempDir(t, "pi-web-git-overview-workspace-");
  for (const name of ["web", "api"]) {
    const repo = makeRepo(t);
    fs.renameSync(repo, path.join(workspace, name));
  }
  fs.mkdirSync(path.join(workspace, "docs"));
  fs.writeFileSync(path.join(workspace, "web", "new.txt"), "new\n");

  const [entry] = await getGitOverview([workspace]);
  assert.equal(entry.isGitRepository, false);
  assert.deepEqual(entry.nested.map((nested) => [nested.relativePath, nested.cwd, nested.isGitRepository, nested.branch, nested.untracked]), [
    ["api", path.join(workspace, "api"), true, "main", 0],
    ["web", path.join(workspace, "web"), true, "main", 1],
  ]);
});

test("a rail read after a change gets fresh Git state", async (t) => {
  const repo = makeRepo(t);
  const [initial] = await getRailGitOverview([repo]);
  fs.writeFileSync(path.join(repo, "a.txt"), "changed\n");
  const [fresh] = await getRailGitOverview([repo]);
  assert.equal(initial.changed, 0);
  assert.equal(fresh.changed, 1);
});

test("rail reads share in-flight work and count only files in the workspace", async (t) => {
  const repo = makeRepo(t);
  const cwd = path.join(repo, "subfolder");
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(repo, "a.txt"), "outside this workspace\n");
  fs.mkdirSync(path.join(cwd, "new"));
  fs.writeFileSync(path.join(cwd, "new", "one.txt"), "one\n");
  fs.writeFileSync(path.join(cwd, "new", "two.txt"), "two\n");
  const [[first], [second]] = await Promise.all([getRailGitOverview([cwd]), getRailGitOverview([cwd])]);
  assert.equal(first, second);
  assert.equal(first.branch, "main");
  assert.equal(first.changed, 0);
  assert.equal(first.untracked, 2);
});

test("rail reads do not scan nested repositories in a non-Git workspace", async (t) => {
  const workspace = tempDir(t, "pi-web-rail-workspace-");
  fs.renameSync(makeRepo(t), path.join(workspace, "repo"));
  const [entry] = await getRailGitOverview([workspace]);
  assert.equal(entry.isGitRepository, false);
  assert.equal(entry.nested, undefined);
});

test("summarizes a row most urgent first and orders repositories by what needs attention", async () => {
  const { gitOverviewBadges, sortGitOverview } = await jiti.import("./git-overview-summary.ts");
  const base = { isGitRepository: true, branch: "main", upstream: "origin/main", ahead: 0, behind: 0, changed: 0, untracked: 0, conflicted: 0 };
  assert.deepEqual(gitOverviewBadges({ ...base, cwd: "/a", changed: 3, conflicted: 1, untracked: 1, ahead: 2, behind: 1 }).map((badge) => badge.label), ["1 conflict", "2 changed", "1 new", "↑2", "↓1"]);
  assert.deepEqual(gitOverviewBadges({ ...base, cwd: "/a", upstream: null, ahead: null, behind: null }).map((badge) => badge.label), ["No upstream"]);
  assert.deepEqual(gitOverviewBadges({ ...base, cwd: "/a" }), []);
  assert.equal(gitOverviewBadges({ ...base, cwd: "/a", error: "boom" })[0].title, "boom");
  const rows = [
    { id: "clean", entry: { ...base, cwd: "/clean" } },
    { id: "plain", entry: { ...base, cwd: "/plain", isGitRepository: false } },
    { id: "ahead", entry: { ...base, cwd: "/ahead", ahead: 1 } },
    { id: "dirty", entry: { ...base, cwd: "/dirty", untracked: 2 } },
    { id: "conflict", entry: { ...base, cwd: "/conflict", changed: 1, conflicted: 1 } },
  ];
  assert.deepEqual(sortGitOverview(rows).map((row) => row.id), ["conflict", "dirty", "ahead", "clean"]);
});
