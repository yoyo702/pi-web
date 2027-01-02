import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { gitEnvironment, GIT_TIMEOUT_MS, runGit } from "./git-exec";
import { conflict, HttpError } from "./http-error";
import type { BotReview, BotWork, BotWorkChange } from "./bot-types";

const exec = promisify(execFile);
const digest = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
/** A reviewed revision binds both the checkout state and the completed run. */
export const reviewVersion = (state: string, endedAt: BotWork["endedAt"]) => digest(state, endedAt);
const git = (cwd: string, args: string[]) => runGit(args, {cwd, timeout: GIT_TIMEOUT_MS}).then(s => s.trim());

/** Consume the entire output without buffering the entire diff. Keep one
 * extra character so the client knows whether this is a partial preview. */
export async function previewPatch(cwd: string, args: string[], env = gitEnvironment(), limit = 500_000) {
  const child = spawn("git", args, {cwd, env, timeout: GIT_TIMEOUT_MS, stdio: ["ignore","pipe","pipe"]});
  let text = "", reason = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    if (text.length <= limit) text += chunk.slice(0, limit + 1 - text.length);
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    if (reason.length < 2000) reason += chunk.slice(0, 2000 - reason.length);
  });
  return new Promise<string>((accept, reject) => {
    child.once("error", reject);
    child.once("close", code => {
      if (code === 0 || (code === 1 && args.includes("--no-index"))) accept(text);
      else reject(conflict(reason.trim() || "Could not read the Git diff"));
    });
  });
}

export const diffArgs = ["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/"];

/** Stages everything but `left`. Git refuses to be told of one that is ignored already. */
async function addAll(run: (...args: string[]) => Promise<string>, left: string[]) {
  const excluded: string[] = [];
  for (const name of left) {
    try { await run("check-ignore", "-q", "--", name); }
    catch (error) {
      if ((error as {code?:number}).code !== 1) throw error;
      excluded.push(":(exclude,literal)" + name);
    }
  }
  await run("add", "-A", "--", ".", ...excluded);
}

/** Git hashes the complete file contents, including untracked and binary files.
 * Use a private index so an editor's staged changes are never overwritten.
 * Inspections also use a temporary object database. Merging and explicit feedback need to
 * retain the tree for commit-tree after the temporary directory is gone. */
export async function snapshot(work: BotWork, mode: "review" | "diff" | "merge" | "feedback" | "since" = "review") {
  if (!work.worktree) throw conflict("Missing worktree");
  const { repoRoot, path, branch, base, baseSha, local = [] } = work.worktree;
  const [target, source] = await Promise.all([base, branch].map(ref =>
    git(repoRoot, ["rev-parse", "--verify", "refs/heads/" + ref + "^{commit}"]).catch(error => {
      if (/Needed a single revision/.test(String(error?.stderr))) throw conflict(`没有合并：分支 ${ref} 已经不在了`);
      throw error;
    })));
  const there = existsSync(path);
  const cwd = there ? path : repoRoot;
  const dir = await mkdtemp(join(tmpdir(), "bot-review-"));
  try {
    const env = gitEnvironment();
    env.GIT_INDEX_FILE = join(dir, "index");
    const isolated = async (...args: string[]) => (await exec("git", ["-c","core.hooksPath=/dev/null",...args], {
      cwd, env, timeout: GIT_TIMEOUT_MS, maxBuffer: 1024 * 1024,
    })).stdout.trimEnd();
    let tree = await git(repoRoot, ["rev-parse", source + "^{tree}"]);
    const headTree = tree;
    let staged = tree;
    if (there) {
      const [on, index, objects, unresolved] = await Promise.all([
        git(path, ["branch","--show-current"]), git(path, ["rev-parse","--git-path","index"]),
        git(path, ["rev-parse","--git-path","objects"]), git(path, ["-c","core.quotePath=false","ls-files","-u"]),
      ]);
      if (on !== branch) throw conflict(`没有合并：它的工作树现在${on ? "在分支 " + on + " 上" : "不在任何分支上"}，请先回到 ${branch}`);
      if (unresolved) throw conflict("工作树里还有没解决的冲突：" + unresolved.split("\n")[0].split("\t").pop());
      if (mode !== "merge" && mode !== "feedback") {
        env.GIT_OBJECT_DIRECTORY = join(dir, "objects");
        await mkdir(env.GIT_OBJECT_DIRECTORY);
        env.GIT_ALTERNATE_OBJECT_DIRECTORIES = [JSON.stringify(resolve(path, objects)), env.GIT_ALTERNATE_OBJECT_DIRECTORIES].filter(Boolean).join(":");
      }
      await copyFile(resolve(path, index), env.GIT_INDEX_FILE);
      staged = await isolated("write-tree");
      // A copied index has a newer mtime, which would hide same-sized edits
      // made within the original index's timestamp resolution.
      await rm(env.GIT_INDEX_FILE);
      await isolated("read-tree", staged);
      await addAll(isolated, local);
      if (local.length) await isolated("--literal-pathspecs", "rm", "-r", "-q", "-f", "--cached", "--ignore-unmatch", "--", ...local);
      tree = await isolated("write-tree");
      const nested = await isolated("diff", "--cached", "--raw", "--no-renames", "--diff-filter=AT", source);
      const inside = /^:(?!160000)\d+ 160000 .*?\t(.+)$/m.exec(nested);
      if (inside) throw conflict(inside[1] + " 是工作树里另外的 Git 仓库，合并只会留下一个空链接。");
    }
    // Staging one file and leaving a different file unstaged is safe.
    // Only flag index entries whose own content would be overwritten.
    let stagedFiles: string[] | undefined;
    if (staged !== tree && staged !== headTree) {
      const names = async (left: string, right: string) =>
        (await isolated("diff", "--no-renames", "--name-only", "-z", left, right)).split("\0").filter(Boolean);
      const stagedPaths = new Set(await names(headTree, staged));
      const overlap = (await names(staged, tree)).filter(name => stagedPaths.has(name));
      if (overlap.length) stagedFiles = overlap.slice(0, 5);
    }
    const from = await git(repoRoot, ["merge-base", baseSha, source]);
    const change = changeOf(await isolated("diff","--shortstat",from,tree));
    const fingerprint = digest(work.id, baseSha, branch, base, there, source, staged, tree);
    const state = digest(fingerprint, target);
    const version = reviewVersion(state, work.endedAt);
    const prior = work.reviewedTree;
    if (mode === "since" && (!prior || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(prior))) throw conflict("No previous review");
    const patch = mode === "diff" || mode === "feedback" || mode === "since"
      ? await previewPatch(cwd, [...diffArgs, mode === "since" ? prior! : from, tree], env) : "";
    return { version, fingerprint, state, change, target, source, tree, there, from, patch,
      baseCurrent: target === baseSha && from === target,
      stagedOnly: !!stagedFiles, stagedFiles,
      checksCurrent: !!work.checksAtState && work.checksAtState === state };
  } finally {
    await rm(dir, {recursive:true, force:true});
  }
}

function changeOf(summary: string): BotWorkChange {
  const count = (pattern: RegExp) => Number(summary.match(pattern)?.[1] ?? 0);
  return {files:count(/(\d+) files? changed/), added:count(/(\d+) insertion/), removed:count(/(\d+) deletion/)};
}

/** The files of a checkout whatever state it is in: any branch, open conflicts, other repositories inside
 * (each looked at by itself). Never touches its index or objects; `env` works while `dir` is there. */
async function looseContent(path: string, dir: string, local: string[] = []) {
  await mkdir(join(dir, "objects"), {recursive: true});
  const objects = resolve(path, await git(path, ["rev-parse", "--git-path", "objects"]));
  const env = gitEnvironment();
  env.GIT_INDEX_FILE = join(dir, "index");
  env.GIT_OBJECT_DIRECTORY = join(dir, "objects");
  env.GIT_ALTERNATE_OBJECT_DIRECTORIES = [JSON.stringify(objects), env.GIT_ALTERNATE_OBJECT_DIRECTORIES].filter(Boolean).join(":");
  const run = async (...args: string[]) => (await exec("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: path, env, timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024,
  })).stdout.trimEnd();
  const head = await git(path, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).catch(error => {
    if (error?.code !== 1) throw error;
    return ""; // Nothing committed there yet.
  });
  const on = await git(path, ["branch", "--show-current"]);
  await run("read-tree", head || "--empty");
  const inner = (await run("ls-files", "--others", "--exclude-standard", "-z")).split("\0").filter(name => name.endsWith("/"));
  const linked = (await run("ls-files", "-s", "-z")).split("\0").filter(line => line.startsWith("160000 "))
    .map(line => line.slice(line.indexOf("\t") + 1)).filter(name => existsSync(join(path, name, ".git")));
  const nested = [...inner.map(name => name.slice(0, -1)), ...linked];
  await addAll(run, [...local, ...nested]);
  const tree = await run("write-tree"), inside: string[] = [];
  for (const [index, name] of nested.entries())
    inside.push(name, (await looseContent(join(path, name), join(dir, String(index)))).state);
  return { env, run, head, tree, state: digest(head, on, tree, inside) };
}

/** What discarding would delete, for work that cannot be merged as it is. Bound to the files like a review. */
async function removalView(work: BotWork, withPatch: boolean) {
  const { repoRoot, path, branch, baseSha, local } = work.worktree!;
  const source = await git(repoRoot, ["rev-parse", "--verify", "--quiet", "refs/heads/" + branch + "^{commit}"]).catch(error => {
    if (error?.code !== 1) throw error;
    return "";
  });
  const dir = await mkdtemp(join(tmpdir(), "bot-discard-"));
  try {
    const there = existsSync(path) ? await looseContent(path, dir, local) : undefined;
    const cwd = there ? path : repoRoot, head = there?.head || source, tree = there?.tree ?? source;
    const from = head && await git(cwd, ["merge-base", baseSha, head]).catch(() => baseSha);
    const range = from && tree ? [from, tree] : undefined;
    return { source, from, version: digest("discard", work.id, work.endedAt, baseSha, source, there?.state),
      change: changeOf(range ? await (there ? there.run("diff", "--shortstat", ...range) : git(cwd, ["diff", "--shortstat", ...range])) : ""),
      patch: range && withPatch ? await previewPatch(cwd, [...diffArgs, ...range], there?.env) : "" };
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
}

/** The review of work, also where it can only be discarded: `blocked` says why it cannot be merged. */
export async function workView(work: BotWork, withPatch = false) {
  try {
    const view = await snapshot(work, withPatch ? "diff" : "review");
    return { ...reviewInfo(view), source: view.source, from: view.from, patch: view.patch };
  } catch (error) {
    if (!work.worktree) throw error;
    const blocked = error instanceof HttpError ? error.message : String((error as { stderr?: string })?.stderr || error).trim();
    return { ...await removalView(work, withPatch), checksCurrent: false, stagedOnly: false, blocked };
  }
}

export function reviewInfo({version, change, baseCurrent, checksCurrent, stagedOnly, stagedFiles, blocked}: BotReview): BotReview {
  return { version, change, baseCurrent, checksCurrent, stagedOnly, stagedFiles, blocked };
}

/** Use the same gate before asking for approval and on the final immutable snapshot. */
export function requireMergeableReview(review: BotReview) {
  if (review.blocked) throw conflict(review.blocked);
  if (review.stagedOnly) {
    const paths = review.stagedFiles?.length ? " " + JSON.stringify(review.stagedFiles) : "";
    throw conflict("Staged and working copies differ." + paths +
      " Compare both diffs in the task worktree. Ask the original worker to reconcile its own edits before requesting approval again. Preserve separate changes and ask if ownership is unclear.");
  }
}
