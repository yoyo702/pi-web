// How a development task of this folder will be carried out. The spec pipeline (sub-agents in their own
// worktrees, parallel specs, reviewed squash merges) needs a Git branch to lock as the merge target; a
// folder without one falls back to the main agent working in the main workspace. That fallback used to be
// silent, so the plan view and draft_start now say it up front. Read-only: a few short git calls.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { classifyTargetFailure, targetFailureMessage } from "./dev-tasks-target";
import type { ImplementationTarget } from "./dev-tasks-implementation-notice";

const git = (cwd: string, args: string[]) => execFileSync("git", ["--no-optional-locks", "-C", cwd, ...args], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "pipe"] }).trim();
const MAX_LISTED = 8;

function nestedRepositories(cwd: string): string[] {
  try {
    return readdirSync(cwd, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules" && existsSync(join(cwd, entry.name, ".git")))
      .map((entry) => entry.name).sort().slice(0, MAX_LISTED);
  } catch { return []; }
}

export function implementationTarget(cwd: string): ImplementationTarget {
  let branch = "";
  try { branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]); }
  catch (error) {
    // The same rule the confirmation applies (lib/dev-tasks-target.ts): only "not a repository" and "no commits" confirm without a target.
    if (classifyTargetFailure(error) === "error") return { mode: "main", reason: "Could not read Git status. Details will appear at confirmation." };
    const noCommits = /ambiguous argument 'HEAD'/i.test(String((error as { stderr?: unknown }).stderr ?? ""));
    return { mode: "main", reason: noCommits ? "This Git repository has no commits" : "This directory is outside a Git repository", ...(noCommits ? {} : { repositories: nestedRepositories(cwd) }) };
  }
  if (!branch || branch === "HEAD") return { mode: "detached", reason: "Detached HEAD. No branch to lock for merging" };
  return { mode: "pipeline", branch };
}

/**
 * The merge target a plan confirmation would lock for a chat working in `cwd`: the current branch, the real path
 * and its path inside the repository (the same facts the confirm route reads); `{}` outside Git or before the first
 * commit. Throws for a detached HEAD or a Git failure, like the route does (server only: runs git).
 */
export function lockedTarget(cwd: string): { targetBranch?: string; targetPath?: string; targetRelative?: string } {
  const actual = realpathSync(cwd);
  let branch = "", prefix = "";
  try {
    branch = git(actual, ["rev-parse", "--abbrev-ref", "HEAD"]);
    prefix = git(actual, ["rev-parse", "--show-prefix"]);
  } catch (error) {
    if (classifyTargetFailure(error) === "none") return {};
    throw new Error(targetFailureMessage(error));
  }
  if (!branch || branch === "HEAD") throw new Error("Detached HEAD. Switch to the target branch to lock it for merging.");
  return { targetBranch: branch, targetPath: actual, targetRelative: prefix.replace(/\/+$/, "") };
}
