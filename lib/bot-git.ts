// Git side of a Bot's work: a worktree and branch of its own, what changed in it, and the merge or
// discard the user chose. The merge is made beside the user's checkout (merge-tree, commit-tree) and
// reaches it as a fast-forward, which Git refuses when it would touch a file the user has changed: other
// uncommitted changes stay as they are. Never pushes, never resets.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { allowFileRoot } from "./allowed-roots";
import { GIT_LONG_TIMEOUT_MS, GIT_TIMEOUT_MS, runGit } from "./git-exec";
import { diffArgs, previewPatch, snapshot, workView } from "./bot-git-snapshot";
import { conflict } from "./http-error";
import { workConflict } from "./bot-work-access";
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
async function bringLocalFiles(from: string, to: string, repoRoot: string): Promise<string[]> {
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
    } catch (error) {
      // Where files cannot be cloned (ext4), cp leaves them all behind empty.
      rmSync(join(to, "node_modules"), { recursive: true, force: true });
      console.warn(`[bots] dependencies were not copied to ${to}: ${reason(error).slice(0, 300)}`);
    }
  }
  // Copied files must never be committed. Those the project does not ignore are excluded by their exact
  // path, so that nothing else of the user's is ignored from now on.
  const top = await repositoryOf(to) ?? to, exposed: string[] = [], local = brought.map((name) => [relative(top, realpathSync(to)), name].filter(Boolean).join("/"));
  for (const path of local) if (!await git(top, ["check-ignore", "-q", "--", path]).then(() => true, () => false)) exposed.push(`/${path}`);
  if (!exposed.length) return local;
  const file = join(resolve(repoRoot, (await git(repoRoot, ["rev-parse", "--git-common-dir"])).trim()), "info", "exclude");
  let current = "";
  try { current = readFileSync(file, "utf8"); } catch { /* Not written yet. */ }
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${current && !current.endsWith("\n") ? "\n" : ""}${exposed.join("\n")}\n`);
  return local;
}

/**
 * Cuts a worktree for `work` from the project's current commit. Null when the project is not in Git:
 * its work then runs in the project folder. `uncommitted` counts the user's changes it does not contain.
 */
export async function createBotWorktree(projectRoot: string, workId: string): Promise<{ worktree: BotWorktree; cwd: string; uncommitted: number } | null> {
  // A failed Git command is not permission to write directly in the user's checkout.
  let repoRoot: string;
  try { repoRoot = (await git(projectRoot, ["rev-parse", "--show-toplevel"])).trim(); }
  catch (error) {
    if (/^fatal: not a git repository(?: |$)/i.test(reason(error))) return null;
    throw workConflict("Git could not inspect the project directory", { code: "preflightGit" });
  }
  if (!repoRoot) throw workConflict("Missing Git root", { code: "preflightGit" });
  let baseSha: string;
  try { baseSha = await sha(repoRoot, "HEAD"); }
  catch { throw conflict("这个 Git 项目还没有提交，不能创建工作树：先提交一次，或在 Bot 设置里改成直接在项目目录里改"); }
  const base = (await git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  if (base === "HEAD") throw conflict("项目当前不在任何分支上（detached HEAD），不能创建工作树：先切换到一个分支");
  const branch = `bot/${workId}`, path = join(`${repoRoot}-worktrees`, `bot-${workId}`);
  mkdirSync(dirname(path), { recursive: true });
  // What an attempt that was cut short left behind: no session ever ran there.
  await dropUnused(repoRoot, path, branch);
  try { await git(repoRoot, ["worktree", "add", "-b", branch, "--", path, baseSha], GIT_LONG_TIMEOUT_MS); }
  catch (error) { await dropUnused(repoRoot, path, branch); throw error; }
  const inside = relative(repoRoot, realpathSync(projectRoot)), cwd = inside ? join(path, inside) : path;
  let local: string[] = [];
  try { local = await bringLocalFiles(projectRoot, cwd, repoRoot); } catch (error) { console.warn(`[bots] local files of ${projectRoot} were not copied: ${reason(error)}`); }
  allowFileRoot(path);
  return { worktree: { path, branch, base, baseSha, repoRoot, ...(local.length ? { local } : {}) }, cwd, uncommitted: lines(await git(repoRoot, ["status", "--porcelain"])).length };
}

/** Lines of new files, which a diff leaves out. Binary ones count none, and it stops where counting would take long. */
async function linesOf(files: string[]): Promise<number> {
  let left = 4 * 1024 * 1024, lines = 0;
  for (const file of files) try {
    const { size } = await stat(file);
    if (size > left) break;
    left -= size;
    const text = await readFile(file, "utf8");
    if (text && !text.includes("\0")) lines += text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  } catch { /* It is gone, or a link to nothing. */ }
  return lines;
}
/** What the work changed since it was cut, committed or not. */
export async function readBotChange({ path, baseSha }: BotWorktree): Promise<BotWorkChange> {
  // The base moves when the work merges newer commits of its base branch into itself.
  const from = await git(path, ["merge-base", baseSha, "HEAD"]).then((value) => value.trim(), () => baseSha);
  const [summary, untracked] = await Promise.all([
    git(path, ["--no-optional-locks", "diff", "--shortstat", from]),
    git(path, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);
  const number = (pattern: RegExp) => Number(summary.match(pattern)?.[1] ?? 0);
  const fresh = untracked.split("\0").filter(Boolean);
  return { files: number(/(\d+) files? changed/) + fresh.length, added: number(/(\d+) insertion/) + await linesOf(fresh.slice(0, 200).map((file) => join(path, file))), removed: number(/(\d+) deletion/) };
}

/** Tells one state of a folder's files from another; undefined outside Git. */
export async function readBotState(folder: string): Promise<string | undefined> {
  try {
    const [head, diff, untracked] = await Promise.all([git(folder, ["rev-parse", "HEAD"]), git(folder, ["diff", "HEAD"]), git(folder, ["ls-files", "--others", "--exclude-standard"])]);
    const names = lines(untracked), contents = names.length ? await git(folder, ["hash-object", "--", ...names]) : "";
    return createHash("sha256").update([head, diff, untracked, contents].join("\0")).digest("hex");
  } catch { return undefined; }
}

const afterTab = (line: string) => line.slice(line.indexOf("\t") + 1);
const listed = (paths: string[]) => [...new Set(paths)].slice(0, 10).join("、");
const raw = (cwd: string, args: string[]) => git(cwd, ["-c", "core.quotePath=false", "diff", "--raw", "--no-renames", ...args]).then(lines);
/** Repositories inside the worktree that a diff adds as a bare link, without their files. */
const nested = (diff: string[]) => diff.filter((line) => /^:(?!160000)\d+ 160000 /.test(line)).map(afterTab);
const refuseNested = (paths: string[]) => { if (paths.length) throw conflict(`没有合并：${listed(paths)} 是工作树里另外的 Git 仓库，合并只会留下一个空链接。让这个活删掉里面的 .git，或把它移出工作树，再合并`); };
const isLocal = ({ local = [] }: BotWorktree) => (path: string) => local.some((name) => path === name || path.startsWith(`${name}/`));

/** Without what the user set up for commits of their own. */
const PLAIN = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", "-c", "merge.autoStash=false"];
/** Commits what the work left uncommitted, so that nothing it did is missing from the merge. Returns the tip of its branch. */
async function commitRest({ path, branch, local = [], conflicts = [] }: BotWorktree, title: string): Promise<string> {
  const on = await git(path, ["symbolic-ref", "-q", "--short", "HEAD"]).then((value) => value.trim(), () => "");
  if (on !== branch) throw conflict(`没有合并：它的工作树现在${on ? `在分支 ${on} 上` : "不在任何分支上"}，那里的提交不会被合并。让这个活回到 ${branch}，把提交带过来，再合并`);
  const unresolved = lines(await git(path, ["-c", "core.quotePath=false", "ls-files", "-u"])).map(afterTab);
  if (unresolved.length) throw conflict(`没有合并：它的工作树里还有没解决的冲突：${listed(unresolved)}。让这个活解决完，再合并`);
  const marked = conflicts.filter((file) => { try { return /^(?:<{7}|>{7})(?: |$)/m.test(readFileSync(join(path, file), "utf8")); } catch { return false; } });
  if (marked.length) throw conflict(`没有合并：这些文件里还有冲突标记：${listed(marked)}。让这个活解决完，再合并`);
  if (lines(await git(path, ["status", "--porcelain"])).length) {
    await git(path, ["add", "-A"]);
    // Files brought along for tests stay out, also when the work changed what the project ignores.
    if (local.length) await git(path, ["rm", "-r", "-q", "-f", "--cached", "--ignore-unmatch", "--", ...local]);
    const staged = await raw(path, ["--cached", "HEAD"]), inside = nested(staged);
    if (inside.length) await git(path, ["rm", "-q", "-f", "--cached", "--", ...inside]);
    refuseNested(inside);
    const merging = existsSync(resolve(path, (await git(path, ["rev-parse", "--git-path", "MERGE_HEAD"])).trim()));
    // The user's hooks and signature are for their own commits; the project's checks already ran.
    if (staged.length || merging) await git(path, [...PLAIN, "commit", "-q", "--no-verify", "-m", title], GIT_LONG_TIMEOUT_MS);
  }
  return sha(path, "HEAD");
}

/**
 * Brings the newest of the base branch into the work's worktree. The server does it, since a session in a
 * sandbox can change files but not Git; conflicts are committed with their markers, for the session to resolve.
 */
export async function updateBotWork(work: BotWork): Promise<BotWorktree> {
  const worktree = work.worktree!, { path, base, repoRoot } = worktree;
  if (!existsSync(path)) throw conflict("它的工作树已经不在了");
  await commitRest(worktree, work.title);
  const target = await sha(repoRoot, `refs/heads/${base}`), conflicts: string[] = [];
  try { await git(path, [...PLAIN, "merge", "-q", "--no-edit", target], GIT_LONG_TIMEOUT_MS); }
  catch (error) {
    conflicts.push(...new Set(lines(await git(path, ["-c", "core.quotePath=false", "ls-files", "-u"])).map(afterTab)));
    if (!conflicts.length) throw conflict(`不能把 ${base} 合并进它的工作树：${reason(error)}`);
    await git(path, ["add", "-A", "--", ...conflicts]);
    await git(path, [...PLAIN, "commit", "-q", "--no-verify", "-m", `Merge ${base}`], GIT_LONG_TIMEOUT_MS);
  }
  return { ...worktree, baseSha: target, conflicts: conflicts.length ? conflicts : undefined };
}

/** One squashed commit of the work on its base branch, then the worktree and branch are removed. */
export async function mergeBotWork(work: BotWork, botName: string, version: string): Promise<{ commitSha?: string; retained?: true }> {
  const worktree = work.worktree!, { repoRoot, base } = worktree;
  const approved = await snapshot(work, "merge");
  if (approved.version !== version) throw changed();
  const { target, tree: content, source: tip } = approved;
  // No add/commit in the live checkout. Even if another process writes there
  // during the merge, only the reviewed immutable tree can reach the target.
  if (approved.stagedOnly) throw conflict("The index contains separate changes. Commit or unstage them before merging.");
  const marked = (worktree.conflicts ?? []).filter(file => {
    try { return /^(?:<{7}|>{7})(?: |$)/m.test(readFileSync(join(worktree.path, file), "utf8")); } catch { return false; }
  });
  if (marked.length) throw conflict(`工作树里还有冲突标记：${listed(marked)}`);
  const committed = (await raw(repoRoot, ["--diff-filter=A", `${target}...${tip}`])).map(afterTab).filter(isLocal(worktree));
  if (committed.length) throw conflict(`没有合并：它提交了只为测试带过去的本地文件：${listed(committed)}`);
  const source = (await git(repoRoot, [...PLAIN, "commit-tree", content, "-p", tip, "-m", work.title])).trim();
  const added = await raw(repoRoot, ["--diff-filter=A", `${target}...${source}`]);
  refuseNested(nested(added));
  const carried = added.map(afterTab).filter(isLocal(worktree));
  if (carried.length) throw conflict(`没有合并：它提交了只为测试带过去的本地文件：${listed(carried)}。让这个活把它们从提交里去掉，再合并`);
  let tree: string;
  try { tree = lines(await git(repoRoot, ["merge-tree", "--write-tree", "--name-only", "--no-messages", target, source]))[0]; }
  catch (error) {
    const output = String((error as { stdout?: string }).stdout ?? "");
    if ((error as { code?: unknown }).code !== 1 || !output) throw conflict(`没有合并：${reason(error)}`);
    const files = [...new Set(lines(output).slice(1))];
    throw conflict(`和 ${base} 有冲突，没有合并：${files.slice(0, 10).join("、")}。让 Bot 先更新这个活、解决冲突，再合并`);
  }
  let commitSha: string | undefined;
  if (tree !== (await git(repoRoot, ["rev-parse", `${target}^{tree}`])).trim()) {
    commitSha = (await git(repoRoot, [...PLAIN, "commit-tree", tree, "-p", target, "-m", work.title, "-m", `Bot: ${botName}\nBot-Work: ${work.id}`])).trim();
    if ((await snapshot(work)).version !== version) throw changed();
    const listed = await git(repoRoot, ["worktree", "list", "--porcelain"]);
    const current = (await git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    if (await sha(repoRoot, "refs/heads/" + base) !== target) throw changed();
    try {
      if (current === base) await git(repoRoot, ["-c", "merge.autoStash=false", "merge", "--ff-only", "-q", commitSha], GIT_LONG_TIMEOUT_MS);
      else if (listed.split("\n").includes(`branch refs/heads/${base}`)) throw new Error(`${base} 在另一个工作树里打开着`);
      else await git(repoRoot, ["update-ref", `refs/heads/${base}`, commitSha, target]);
    } catch (error) {
      const files = [...reason(error).matchAll(/^\t(.+)$/gm)].map((match) => match[1]);
      throw conflict(files.length ? `没有合并：这些文件你也改了，还没有提交：${files.slice(0, 10).join("、")}。先提交或放弃你的改动，再合并` : `没有合并：${reason(error)}`);
    }
  }
  try {
    // Something may still have written there: only what was merged is deleted.
    const after = await snapshot(work);
    if (after.fingerprint !== approved.fingerprint || after.target !== (commitSha ?? target)) throw changed();
    await removeWorktree(worktree, tip);
  } catch (error) {
    console.warn(`[bots] merged ${work.id}, but cleanup was skipped: ${reason(error)}`);
    return { commitSha, retained: true };
  }
  return commitSha ? { commitSha } : {};
}

const changed = () => conflict("Worktree or base changed. Review the diff and confirm again.");

async function removeWorktree({ repoRoot, path, branch }: BotWorktree, tip: string): Promise<void> {
  if (existsSync(path)) await git(repoRoot, ["worktree", "remove", "--force", path], GIT_LONG_TIMEOUT_MS);
  else await git(repoRoot, ["worktree", "prune"]);
  // Without a tip the branch was gone already.
  if (tip) await git(repoRoot, ["update-ref", "-d", "refs/heads/" + branch, tip]);
}

/** Clears away a worktree no session has used yet, however far it got. */
async function dropUnused(repoRoot: string, path: string, branch: string): Promise<void> {
  const quietly = (args: string[]) => git(repoRoot, args, GIT_LONG_TIMEOUT_MS).catch(() => undefined);
  // Forced twice: an unfinished one is still locked.
  if (existsSync(path)) await quietly(["worktree", "remove", "--force", "--force", path]);
  await quietly(["worktree", "prune"]);
  await quietly(["branch", "-q", "-D", branch]);
}

/** Deletes the work's worktree and branch with everything in them, also when they could not be merged. */
export async function discardBotWork(work: BotWork, version: string) {
  const current = await workView(work);
  if (version !== current.version) throw changed();
  await removeWorktree(work.worktree!, current.source);
}

/** Compare only complete text previews. The full snapshot still gates every mutation. */
export function reviewedFiles(patch: string) {
  if (patch.length > 500_000 || /^Binary files |^GIT binary patch/m.test(patch)) return;
  const parts = patch.split(/(?=^diff --git )/m).filter(Boolean);
  if (parts.length > 256) return;
  return parts.map(part => createHash("sha256").update(part).digest("hex"));
}

/** Require the same repository-relative project directory in the task checkout. */
export function validCheckoutDirectory(work: BotWork): boolean {
  if (!work.worktree || !work.cwd) return false;
  try {
    const sub = relative(realpathSync(work.worktree.repoRoot), realpathSync(work.projectRoot));
    if (isAbsolute(sub) || sub === ".." || sub.startsWith(".." + sep)) return false;
    return realpathSync(work.cwd) === join(realpathSync(work.worktree.path), sub);
  } catch { return false; }
}

/** Review the task's own checkout. Never change the index, even for untracked files. */
export async function botDiff(work: BotWork, since = false) {
  // A project may be a subdirectory. Merge includes the entire task branch.
  const cwd = work.worktree?.path ?? work.cwd;
  if (work.delivery || !cwd || !existsSync(cwd)) throw conflict("Checkout removed. The work report is still available.");
  if (work.worktree) {
    if (!validCheckoutDirectory(work)) throw conflict("The task branch has changed");
    const view = since ? { ...await snapshot(work, "since"), blocked: undefined } : { blocked: undefined, ...await workView(work, true) };
    const previous = !since && work.reviewedFiles && new Set(work.reviewedFiles);
    const changes = previous ? reviewedFiles(view.patch)?.map(hash => !previous.has(hash)) : undefined;
    const { version, change, checksCurrent, stagedOnly, blocked } = view;
    return { version, change, checksCurrent, stagedOnly, blocked, changes, hasPrior: !!work.reviewedTree, since, base: work.worktree.base, from: view.from, patch: view.patch.slice(0,500_000), truncated: view.patch.length > 500_000 };
  }
  let patch = await previewPatch(cwd, [...diffArgs, "HEAD", "--", "."]);
  const files = (await git(cwd, ["ls-files", "--others", "--exclude-standard", "-z", "--", "."])).split("\0").filter(Boolean);
  for (const file of files.slice(0, 80)) {
    if (patch.length > 500_000) break;
    patch += await previewPatch(cwd, [...diffArgs, "--no-index", "--", "/dev/null", file], undefined, 500_000 - patch.length);
  }
  return { version: undefined, base: "HEAD (shared checkout)", from:"HEAD", patch: patch.slice(0, 500_000), truncated: patch.length > 500_000 || files.length > 80 };
}

export async function unusedCheckout(work: BotWork) {
  const tree = work.worktree;
  if (!tree || !existsSync(tree.path)) return false;
  try {
    return (await git(tree.path,["branch","--show-current"])).trim() === tree.branch &&
      await sha(tree.path,"HEAD") === tree.baseSha &&
      !(await git(tree.path,["status","--porcelain","-z","--untracked-files=all"]));
  } catch { return false; }
}
