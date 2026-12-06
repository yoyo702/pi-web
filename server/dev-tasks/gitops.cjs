"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */
// Git operations for spec worktrees, diff packages and squash merges. Copied into projects'
// dev-tasks/tool/, so it requires only Node built-ins. Never pushes and never touches global config.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const SHORT = 10_000;
const LONG = 5 * 60_000;
const DIFF_LIMIT = 4 * 1024 * 1024;

function fail(message, status) {
  const error = new Error(message);
  if (status) error.status = status;
  return error;
}

let lastStderr = "";

function run(cwd, args, { timeout = SHORT, readOnly = false, allowFail = false } = {}) {
  const full = readOnly ? ["--no-optional-locks", ...args] : args;
  try {
    return execFileSync("git", full, {
      cwd,
      encoding: "utf8",
      timeout,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
    });
  } catch (error) {
    const detail = String((error.stderr || error.stdout || error.message || "")).trim();
    lastStderr = detail;
    if (allowFail) return null;
    throw fail(`git ${args[0]} failed: ${detail}`);
  }
}

const read = (cwd, args, opts) => run(cwd, args, { readOnly: true, ...opts });

function gitDir(cwd) {
  return path.resolve(cwd, read(cwd, ["rev-parse", "--git-dir"]).trim());
}

function isClean(cwd) {
  if (read(cwd, ["status", "--porcelain"]).trim() !== "") return false;
  const dir = gitDir(cwd);
  return !["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD"].some((name) => fs.existsSync(path.join(dir, name)));
}

function currentBranch(cwd) {
  const out = read(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  return out;
}

const sanitize = (branch) => branch.replace(/[\/\\:*?"<>|\s]/g, "-");

function createSpecWorktree({ repoRoot, targetBranch, taskId, specId }) {
  const branch = `dev-tasks/${String(taskId).slice(0, 40)}/${specId}`;
  if (run(repoRoot, ["check-ref-format", "--branch", branch], { readOnly: true, allowFail: true }) === null) {
    throw fail(`Invalid task or spec id for a branch name: ${branch}`, 400);
  }
  const wtPath = path.join(`${repoRoot}-worktrees`, sanitize(branch));
  if (fs.existsSync(wtPath)) throw fail(`Worktree directory already exists: ${wtPath}`, 409);
  if (run(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { readOnly: true, allowFail: true }) !== null) {
    throw fail(`Branch already exists: ${branch}`, 409);
  }
  const baseSha = (run(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${targetBranch}^{commit}`], { readOnly: true, allowFail: true })
    || read(repoRoot, ["rev-parse", "--verify", `${targetBranch}^{commit}`])).trim();
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  run(repoRoot, ["worktree", "add", "-b", branch, wtPath, baseSha], { timeout: LONG });
  return { path: wtPath, branch, baseSha };
}

function sameBytes(a, b) {
  try {
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
}

// Next.js (Turbopack) rejects a node_modules symlink that points outside the project root.
function usesNext(folder) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(folder, "package.json"), "utf8"));
    return ["dependencies", "devDependencies"].some((key) => pkg && pkg[key] && typeof pkg[key] === "object" && Object.hasOwn(pkg[key], "next"));
  } catch { return false; }
}

/**
 * Links the main checkout's node_modules into a spec worktree when the lockfiles match. `relative`
 * is the project folder inside the repository. Returns "linked" or "skipped", or why linking is
 * not allowed: "next" (the project uses Next.js) or "disabled" (checks.linkDependencies false);
 * then the caller installs dependencies instead.
 */
function linkDependencies({ repoRoot, worktree, relative = "", enabled = true }) {
  const from = path.join(repoRoot, relative), to = path.join(worktree, relative);
  if (enabled === false) return "disabled";
  if (usesNext(to)) return "next";
  const source = path.join(from, "node_modules");
  const target = path.join(to, "node_modules");
  if (!sameBytes(path.join(from, "package-lock.json"), path.join(to, "package-lock.json"))) return "skipped";
  if (!fs.existsSync(source)) return "skipped";
  try {
    fs.lstatSync(target);
    return "skipped";
  } catch {}
  fs.symlinkSync(source, target, process.platform === "win32" ? "junction" : "dir");
  return "linked";
}

function diffPackage({ cwd, baseSha, head = "HEAD", outFile }) {
  const range = `${baseSha}..${head}`;
  const log = read(cwd, ["log", "--oneline", range]);
  const commits = log.split("\n").filter(Boolean).length;
  const stat = read(cwd, ["diff", "--stat", range]);
  const diff = read(cwd, ["diff", "-U10", range]);
  let text = `# Commits (${range})\n${log}\n# Stat\n${stat}\n# Diff\n${diff}`;
  const truncated = Buffer.byteLength(text) > DIFF_LIMIT;
  if (truncated) {
    const note = "\n[truncated: diff package exceeded 4 MiB]\n";
    text = Buffer.from(text).subarray(0, DIFF_LIMIT - Buffer.byteLength(note)).toString("utf8") + note;
  }
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, text);
  return { file: outFile, bytes: Buffer.byteLength(text), commits, truncated };
}

function commitWithMessage(cwd, message) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dev-tasks-msg-"));
  const file = path.join(dir, "message.txt");
  try {
    fs.writeFileSync(file, message.endsWith("\n") ? message : `${message}\n`);
    run(cwd, ["commit", "-F", file], { timeout: LONG });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return read(cwd, ["rev-parse", "HEAD"]).trim();
}

// A rejected commit (e.g. a user hook): no commit exists, the changes stay staged in the checkout.
function commitStaged(cwd, message) {
  try {
    return commitWithMessage(cwd, message);
  } catch (error) {
    const wrapped = fail(`提交未完成，没有产生合并提交；子 Spec 的改动留在目标工作区的暂存区/工作区中（${error.message}）`);
    wrapped.commitFailed = true;
    throw wrapped;
  }
}

// Undoes a conflicted/empty squash without `reset --hard`: `merge --abort` when a merge is in progress,
// else `reset --merge` (keeps unrelated local changes and untracked files). Throws a blocking error otherwise.
function cleanupSquash(cwd, preHead) {
  const inMerge = fs.existsSync(path.join(gitDir(cwd), "MERGE_HEAD"));
  const done = inMerge
    ? run(cwd, ["merge", "--abort"], { timeout: LONG, allowFail: true })
    : run(cwd, ["reset", "--merge", preHead], { timeout: LONG, allowFail: true });
  if (done === null) {
    const error = fail(`清理失败，目标工作区可能仍处于合并状态，需要你处理：${lastStderr}`, 409);
    error.cleanupFailed = true;
    throw error;
  }
}

function squashMerge({ targetPath, specBranch, message, hiddenRef, expectedBranch, expectedSha }) {
  if (!expectedBranch) throw fail("expectedBranch is required", 400);
  const branch = currentBranch(targetPath);
  if (branch !== expectedBranch) throw fail(`Target workspace is on ${branch === "HEAD" ? "a detached HEAD" : branch}, expected ${expectedBranch}`, 409);
  if (!hiddenRef || !hiddenRef.startsWith("refs/dev-tasks/") || run(targetPath, ["check-ref-format", hiddenRef], { readOnly: true, allowFail: true }) === null) {
    throw fail(`Invalid hidden ref: ${hiddenRef}`, 400);
  }
  if (!isClean(targetPath)) throw fail("Target workspace is not clean", 409);
  // Resolve by full name once: a short name could match the hidden ref (refs/<name>) first.
  const specSha = read(targetPath, ["rev-parse", "--verify", `refs/heads/${specBranch}^{commit}`]).trim();
  if (expectedSha && specSha !== expectedSha) throw fail(`分支 ${specBranch} 在检查之后移动了（${specSha.slice(0, 10)} ≠ ${String(expectedSha).slice(0, 10)}），没有合并`, 409);
  const preHead = read(targetPath, ["rev-parse", "HEAD"]).trim();
  run(targetPath, ["update-ref", hiddenRef, specSha]);
  const merged = run(targetPath, ["merge", "--squash", specSha], { timeout: LONG, allowFail: true });
  const mergeError = lastStderr;
  if (merged === null) {
    const files = read(targetPath, ["diff", "--name-only", "--diff-filter=U"]).split("\n").filter(Boolean);
    cleanupSquash(targetPath, preHead);
    if (files.length === 0) throw fail(`git merge --squash failed: ${mergeError}`);
    return { conflict: true, files };
  }
  if (run(targetPath, ["diff", "--cached", "--quiet"], { readOnly: true, allowFail: true }) !== null) {
    cleanupSquash(targetPath, preHead);
    return { commitSha: preHead, empty: true };
  }
  return { commitSha: commitStaged(targetPath, message) };
}

const FULL_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const hasLine = (message, line) => message.split("\n").some((item) => item.trim() === line);
/**
 * The commits a merged spec landed on the target, newest first: the commits in `baseSha..sha`
 * (first parent) whose message carries the spec's `trailer` line — one squash commit, or the original
 * commits a small task kept. Only `sha` when the base is missing or not its ancestor. Empty when
 * `sha` itself does not carry the trailer (an empty merge recorded the previous HEAD) or is unknown.
 */
function specCommits({ cwd, sha, baseSha, trailer }) {
  if (!FULL_SHA.test(String(sha))) return [];
  const message = run(cwd, ["log", "-1", "--format=%B", `${sha}^{commit}`], { readOnly: true, allowFail: true });
  if (message === null || !hasLine(message, trailer)) return [];
  const ancestor = FULL_SHA.test(String(baseSha ?? "")) && run(cwd, ["merge-base", "--is-ancestor", baseSha, sha], { readOnly: true, allowFail: true }) !== null;
  if (!ancestor) return [sha];
  const log = read(cwd, ["log", "--first-parent", "--format=%H%x00%B%x01", `${baseSha}..${sha}`]);
  return log.split("\x01").map((entry) => entry.trim()).filter(Boolean)
    .map((entry) => entry.split("\0")).filter(([, body]) => hasLine(body ?? "", trailer)).map(([hash]) => hash);
}
/**
 * An existing revert of `sha` on HEAD (git's "This reverts commit <sha>." line), or null. Edge case:
 * when that revert was itself reverted later (the change re-applied by hand), it is still found and
 * `sha` reported `already` reverted although its change is back; the user handles that by hand.
 */
function existingRevert(cwd, sha) {
  const out = read(cwd, ["log", "--format=%H%x00%B%x01", `${sha}..HEAD`]);
  for (const entry of out.split("\x01").map((item) => item.trim()).filter(Boolean)) {
    const [hash, body] = entry.split("\0");
    if (hasLine(body ?? "", `This reverts commit ${sha}.`)) return hash;
  }
  return null;
}
/**
 * Reverts commits on the target branch one by one, in the given order (`git revert --no-edit`), each
 * its own commit. Requires a clean target on `expectedBranch` (409). A commit already reverted on HEAD
 * is reported with that revert (`already`). Stops at the first commit that cannot be reverted: a
 * conflict is undone with `git revert --abort` (verified clean afterwards), a merge commit or an
 * unknown commit is not attempted. Never pushes, never resets.
 * → `{ reverted: [{sha, revertSha, already?}], stopped?: {sha, files, message} }`
 */
function revertCommits({ targetPath, expectedBranch, shas }) {
  if (!expectedBranch) throw fail("expectedBranch is required", 400);
  if (!Array.isArray(shas) || shas.some((sha) => !FULL_SHA.test(String(sha)))) throw fail("Invalid commits to revert", 400);
  const branch = currentBranch(targetPath);
  if (branch !== expectedBranch) throw fail(`目标工作区当前在 ${branch === "HEAD" ? "分离的 HEAD" : branch}，不是任务的目标分支 ${expectedBranch}：请先切换回去再撤回`, 409);
  if (!isClean(targetPath)) throw fail("目标工作区有未提交的改动或未完成的 Git 操作：请先提交或清理后再撤回", 409);
  const reverted = [];
  for (const sha of shas) {
    const parents = run(targetPath, ["rev-list", "--parents", "-n", "1", `${sha}^{commit}`], { readOnly: true, allowFail: true });
    if (parents === null) return { reverted, stopped: { sha, files: [], message: `找不到提交 ${sha.slice(0, 10)}` } };
    if (parents.trim().split(/\s+/).length !== 2) return { reverted, stopped: { sha, files: [], message: `提交 ${sha.slice(0, 10)} 有多个父提交（合并提交），不能自动撤回` } };
    const existing = existingRevert(targetPath, sha);
    if (existing) { reverted.push({ sha, revertSha: existing, already: true }); continue; }
    if (run(targetPath, ["revert", "--no-edit", sha], { timeout: LONG, allowFail: true }) !== null) {
      reverted.push({ sha, revertSha: read(targetPath, ["rev-parse", "HEAD"]).trim() });
      continue;
    }
    const message = lastStderr.slice(0, 2000);
    const files = read(targetPath, ["diff", "--name-only", "--diff-filter=U"]).split("\n").filter(Boolean);
    const aborted = run(targetPath, ["revert", "--abort"], { timeout: LONG, allowFail: true });
    if (!isClean(targetPath)) {
      const error = fail(`撤回 ${sha.slice(0, 10)} 失败且 git revert --abort 没能清理目标工作区，需要你处理：${aborted === null ? lastStderr : message}`, 409);
      error.cleanupFailed = true;
      error.reverted = reverted;
      throw error;
    }
    return { reverted, stopped: { sha, files, message } };
  }
  return { reverted };
}

// `git status --porcelain=v1 -z` entries: [XY, path] (a rename's original path is a second entry).
function statusEntries(cwd, untracked) {
  const out = read(cwd, ["status", "--porcelain=v1", "-z", `--untracked-files=${untracked ? "all" : "no"}`]);
  const parts = out.split("\0");
  const entries = [];
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index];
    if (part.length < 4) continue;
    const xy = part.slice(0, 2);
    entries.push([xy, part.slice(3)]);
    if (xy[0] === "R" || xy[0] === "C") entries.push([xy, parts[++index]]);
  }
  return entries.filter(([, file]) => file);
}
/** Tracked paths with changes (worktree or index) mapped to their status code; untracked files are not included. */
function trackedChanges(cwd) {
  return new Map(statusEntries(cwd, false).map(([xy, file]) => [file, xy]));
}
/** Every changed or untracked path (untracked files listed one by one), at most `limit`. */
function dirtyPaths(cwd, limit = 20) {
  return [...new Set(statusEntries(cwd, true).map(([, file]) => file))].slice(0, limit);
}
/**
 * Puts tracked paths back to their committed content (unstaging first when staged). Returns the
 * paths that are clean afterwards; a path that cannot be restored is left as it is.
 */
function restoreTracked(cwd, files) {
  for (const file of files) {
    // Porcelain paths are relative to the repository top level.
    run(cwd, ["restore", "--staged", "--", `:(top,literal)${file}`], { allowFail: true });
    run(cwd, ["checkout", "--", `:(top,literal)${file}`], { allowFail: true });
  }
  const still = trackedChanges(cwd);
  return files.filter((file) => !still.has(file));
}
/** Deletes a completed task's hidden refs (refs/dev-tasks/<taskId>/*); returns the deleted ref names. */
function deleteHiddenRefs(cwd, taskId) {
  if (!/^[a-z0-9][a-z0-9_-]{0,89}$/.test(String(taskId))) throw fail(`Invalid task id: ${taskId}`, 400);
  const refs = read(cwd, ["for-each-ref", "--format=%(refname)", `refs/dev-tasks/${taskId}/`]).split("\n").filter(Boolean);
  for (const ref of refs) run(cwd, ["update-ref", "-d", ref]);
  return refs;
}
/** The merge base of a branch and HEAD in `cwd` (the diff base after the target branch was merged in). */
function mergeBase(cwd, branch) {
  return read(cwd, ["merge-base", `refs/heads/${branch}`, "HEAD"]).trim();
}

// `force` discards the worktree's uncommitted files (used only to undo a failed preparation).
function removeSpecWorktree({ repoRoot, path: wtPath, branch, force = false }) {
  run(repoRoot, ["worktree", "remove", ...(force ? ["--force"] : []), wtPath], { timeout: LONG });
  run(repoRoot, ["branch", "-D", branch], { timeout: LONG });
}

function squashInPlace({ cwd, baseSha, trailer, message }) {
  if (run(cwd, ["merge-base", "--is-ancestor", baseSha, "HEAD"], { readOnly: true, allowFail: true }) === null) {
    return { kept: true, reason: "base commit is no longer an ancestor of HEAD" };
  }
  const bodies = read(cwd, ["log", "--format=%B%x01", `${baseSha}..HEAD`]).split("\x01").map((s) => s.trim()).filter(Boolean);
  if (bodies.length === 0) return { kept: true, reason: "no new commits to squash" };
  const foreign = bodies.some((body) => !body.split("\n").some((line) => line.trim() === trailer));
  if (foreign) return { kept: true, reason: "commits without this spec's Dev-Task trailer are present" };
  if (!isClean(cwd)) return { kept: true, reason: "workspace has uncommitted changes" };
  run(cwd, ["reset", "--soft", baseSha], { timeout: LONG });
  return { commitSha: commitStaged(cwd, message) };
}

module.exports = {
  createSpecWorktree, linkDependencies, diffPackage, isClean, currentBranch,
  squashMerge, revertCommits, specCommits, removeSpecWorktree, squashInPlace, trackedChanges, dirtyPaths, restoreTracked, mergeBase, deleteHiddenRefs,
};
