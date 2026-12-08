// How a development task of this folder will be carried out. The spec pipeline (sub-agents in their own
// worktrees, parallel specs, reviewed squash merges) needs a Git branch to lock as the merge target; a
// folder without one falls back to the main agent working in the main workspace. That fallback used to be
// silent, so the plan view and draft_start now say it up front. Read-only: a few short git calls.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { classifyTargetFailure } from "./dev-tasks-target";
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
    if (classifyTargetFailure(error) === "error") return { mode: "main", reason: "读取 Git 状态失败（确认时会报告具体原因）" };
    const noCommits = /ambiguous argument 'HEAD'/i.test(String((error as { stderr?: unknown }).stderr ?? ""));
    return { mode: "main", reason: noCommits ? "这个 Git 仓库还没有任何提交" : "这个目录不是 Git 仓库", ...(noCommits ? {} : { repositories: nestedRepositories(cwd) }) };
  }
  if (!branch || branch === "HEAD") return { mode: "detached", reason: "当前是分离的 HEAD，没有分支可以锁定为合并目标" };
  return { mode: "pipeline", branch };
}
