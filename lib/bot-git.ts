// Git side of a Bot's work: a worktree and branch of its own, what changed in it, and the merge or
// discard the user chose. The merge is made beside the user's checkout (merge-tree, commit-tree) and
// reaches it as a fast-forward, which Git refuses when it would touch a file the user has changed: other
// uncommitted changes stay as they are. Never pushes, never resets.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { allowFileRoot } from "./allowed-roots";
import { GIT_LONG_TIMEOUT_MS, GIT_TIMEOUT_MS, runGit } from "./git-exec";
import { conflict } from "./http-error";
import type { BotWork, BotWorkChange, BotWorktree } from "./bot-types";

const git = (cwd: string, args: string[], timeout = GIT_TIMEOUT_MS) => runGit(args, { cwd, timeout, maxBuffer: 16 * 1024 * 1024 });
const lines = (output: string) => output.split("\n").filter(Boolean);
const sha = async (cwd: string, ref: string) => (await git(cwd, ["rev-parse", "--verify", `${ref}^{commit}`])).trim();
const reason = (error: unknown) => String((error as { stderr?: string })?.stderr || (error instanceof Error ? error.message : error)).trim();

/** The repository a folder lies in; null outside Git. */
async function repositoryOf(folder: string): Promise<string | null> {
  try { return (await git(folder, ["rev-parse", "--show-toplevel"])).trim() || null; } catch { return null; }
}

/**
 * What tests need and Git does not carry: node_modules (as a copy-on-write clone, which costs neither time
 * nor space on APFS, Btrfs or XFS) and local .env files. Without clones, dependencies are left to the work.
 */
async function bringLocalFiles(from: string, to: string, repoRoot: string): Promise<void> {
  const brought: string[] = [];
  for (const name of readdirSync(from)) {
    if (/^\.env(\..+)?$/.test(name) && !existsSync(join(to, name))) {
      try { copyFileSync(join(from, name), join(to, name), constants.COPYFILE_EXCL); brought.push(name); } catch { /* A folder, or already there. */ }
    }
  }
  if (existsSync(join(from, "node_modules")) && !existsSync(join(to, "node_modules"))) {
    const clone = process.platform === "darwin" ? ["-cR"] : process.platform === "linux" ? ["-a", "--reflink=always"] : null;
    try {
      if (clone) { await promisify(execFile)("cp", [...clone, join(from, "node_modules"), join(to, "node_modules")], { timeout: 10 * 60_000 }); brought.push("node_modules"); }
    } catch (error) { console.warn(`[bots] dependencies were not copied to ${to}: ${reason(error)}`); }
  }
  // Copied files must never be committed. Those the project does not ignore are excluded by their exact
  // path, so that nothing else of the user's is ignored from now on.
  const top = await repositoryOf(to) ?? to, exposed: string[] = [];
  for (const name of brought) {
    const ignored = await git(to, ["check-ignore", "-q", "--", name]).then(() => true, () => false);
    if (!ignored) exposed.push(`/${[relative(top, realpathSync(to)), name].filter(Boolean).join("/")}`);
  }
  if (!exposed.length) return;
  const file = join(resolve(repoRoot, (await git(repoRoot, ["rev-parse", "--git-common-dir"])).trim()), "info", "exclude");
  let current = "";
  try { current = readFileSync(file, "utf8"); } catch { /* Not written yet. */ }
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${current && !current.endsWith("\n") ? "\n" : ""}${exposed.join("\n")}\n`);
}

/**
 * Cuts a worktree for `work` from the project's current commit. Null when the project is not in Git:
 * its work then runs in the project folder. `uncommitted` counts the user's changes it does not contain.
 */
export async function createBotWorktree(projectRoot: string, workId: string): Promise<{ worktree: BotWorktree; cwd: string; uncommitted: number } | null> {
  const repoRoot = await repositoryOf(projectRoot);
  if (!repoRoot) return null;
  let baseSha: string;
  try { baseSha = await sha(repoRoot, "HEAD"); }
  catch { throw conflict("这个 Git 项目还没有提交，不能创建工作树：先提交一次，或在 Bot 设置里改成直接在项目目录里改"); }
  const base = (await git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  if (base === "HEAD") throw conflict("项目当前不在任何分支上（detached HEAD），不能创建工作树：先切换到一个分支");
  const branch = `bot/${workId}`, path = join(`${repoRoot}-worktrees`, `bot-${workId}`);
  mkdirSync(dirname(path), { recursive: true });
  await git(repoRoot, ["worktree", "add", "-b", branch, "--", path, baseSha], GIT_LONG_TIMEOUT_MS);
  const inside = relative(repoRoot, realpathSync(projectRoot)), cwd = inside ? join(path, inside) : path;
  try { await bringLocalFiles(projectRoot, cwd, repoRoot); } catch (error) { console.warn(`[bots] local files of ${projectRoot} were not copied: ${reason(error)}`); }
  allowFileRoot(path);
  return { worktree: { path, branch, base, baseSha, repoRoot }, cwd, uncommitted: lines(await git(repoRoot, ["status", "--porcelain"])).length };
}

/** What the work changed since it was cut, committed or not. */
export async function readBotChange({ path, baseSha }: BotWorktree): Promise<BotWorkChange> {
  // The base moves when the work merges newer commits of its base branch into itself.
  const from = await git(path, ["merge-base", baseSha, "HEAD"]).then((value) => value.trim(), () => baseSha);
  const [stat, untracked] = await Promise.all([
    git(path, ["--no-optional-locks", "diff", "--shortstat", from]),
    git(path, ["ls-files", "--others", "--exclude-standard"]),
  ]);
  const number = (pattern: RegExp) => Number(stat.match(pattern)?.[1] ?? 0);
  return { files: number(/(\d+) files? changed/) + lines(untracked).length, added: number(/(\d+) insertion/), removed: number(/(\d+) deletion/) };
}

/** Tells one state of a folder's files from another; undefined outside Git. */
export async function readBotState(folder: string): Promise<string | undefined> {
  try {
    const [head, diff, untracked] = await Promise.all([git(folder, ["rev-parse", "HEAD"]), git(folder, ["diff", "HEAD"]), git(folder, ["ls-files", "--others", "--exclude-standard"])]);
    const names = lines(untracked), contents = names.length ? await git(folder, ["hash-object", "--", ...names]) : "";
    return createHash("sha256").update([head, diff, untracked, contents].join("\0")).digest("hex");
  } catch { return undefined; }
}

/** Commits what the work left uncommitted, so that nothing it did is missing from the merge. */
async function commitRest({ path }: BotWorktree, title: string): Promise<void> {
  if (!lines(await git(path, ["status", "--porcelain"])).length) return;
  await git(path, ["add", "-A"]);
  // The user's hooks are for their own commits; the project's checks already ran.
  await git(path, ["-c", "core.hooksPath=/dev/null", "commit", "-q", "--no-verify", "-m", title], GIT_LONG_TIMEOUT_MS);
}

/** One squashed commit of the work on its base branch, then the worktree and branch are removed. */
export async function mergeBotWork(work: BotWork, botName: string): Promise<{ commitSha?: string }> {
  const worktree = work.worktree!, { repoRoot, branch, base } = worktree;
  await commitRest(worktree, work.title);
  const [target, source] = [await sha(repoRoot, `refs/heads/${base}`), await sha(repoRoot, `refs/heads/${branch}`)];
  let tree: string;
  try { tree = lines(await git(repoRoot, ["merge-tree", "--write-tree", "--name-only", "--no-messages", target, source]))[0]; }
  catch (error) {
    const output = String((error as { stdout?: string }).stdout ?? "");
    if ((error as { code?: unknown }).code !== 1 || !output) throw conflict(`没有合并：${reason(error)}`);
    const files = [...new Set(lines(output).slice(1))];
    throw conflict(`和 ${base} 有冲突，没有合并：${files.slice(0, 10).join("、")}。可以让这个活把 ${base} 合并进自己的分支、解决冲突，再合并`);
  }
  let commitSha: string | undefined;
  if (tree !== (await git(repoRoot, ["rev-parse", `${target}^{tree}`])).trim()) {
    commitSha = (await git(repoRoot, ["commit-tree", tree, "-p", target, "-m", work.title, "-m", `Bot: ${botName}\nBot-Work: ${work.id}`])).trim();
    const current = (await git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    const listed = await git(repoRoot, ["worktree", "list", "--porcelain"]);
    try {
      if (current === base) await git(repoRoot, ["merge", "--ff-only", "-q", commitSha], GIT_LONG_TIMEOUT_MS);
      else if (listed.split("\n").includes(`branch refs/heads/${base}`)) throw new Error(`${base} 在另一个工作树里打开着`);
      else await git(repoRoot, ["update-ref", `refs/heads/${base}`, commitSha, target]);
    } catch (error) {
      const files = [...reason(error).matchAll(/^\t(.+)$/gm)].map((match) => match[1]);
      throw conflict(files.length ? `没有合并：这些文件你也改了，还没有提交：${files.slice(0, 10).join("、")}。先提交或放弃你的改动，再合并` : `没有合并：${reason(error)}`);
    }
  }
  try { await removeWorktree(worktree); } catch (error) { console.warn(`[bots] merged ${work.id}, but its worktree is still there: ${reason(error)}`); }
  return commitSha ? { commitSha } : {};
}

async function removeWorktree({ repoRoot, path, branch }: BotWorktree): Promise<void> {
  if (existsSync(path)) await git(repoRoot, ["worktree", "remove", "--force", path], GIT_LONG_TIMEOUT_MS);
  else await git(repoRoot, ["worktree", "prune"]);
  await git(repoRoot, ["branch", "-D", branch]);
}

/** Deletes the work's worktree and branch with everything in them. */
export const discardBotWork = (work: BotWork): Promise<void> => removeWorktree(work.worktree!);
