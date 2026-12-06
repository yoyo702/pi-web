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
  if (Buffer.byteLength(text) > DIFF_LIMIT) {
    const note = "\n[truncated: diff package exceeded 4 MiB]\n";
    text = Buffer.from(text).subarray(0, DIFF_LIMIT - Buffer.byteLength(note)).toString("utf8") + note;
  }
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, text);
  return { file: outFile, bytes: Buffer.byteLength(text), commits };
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

function rollbackTo(targetPath, sha) {
  run(targetPath, ["reset", "--hard", sha], { timeout: LONG });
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
  squashMerge, rollbackTo, removeSpecWorktree, squashInPlace, trackedChanges, dirtyPaths, restoreTracked, mergeBase, deleteHiddenRefs,
};
