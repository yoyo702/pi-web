import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { gitEnvironment, GIT_TIMEOUT_MS, runGit } from "./git-exec";
import { conflict } from "./http-error";
import type { BotWork, BotWorkChange } from "./bot-types";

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

/** Git hashes the complete file contents, including untracked and binary files.
 * Use a private index so an editor's staged changes are never overwritten.
 * Inspections also use a temporary object database. Merging and explicit feedback need to
 * retain the tree for commit-tree after the temporary directory is gone. */
export async function snapshot(work: BotWork, mode: "review" | "diff" | "merge" | "feedback" | "since" = "review") {
  if (!work.worktree) throw conflict("Missing worktree");
  const { repoRoot, path, branch, base, baseSha, local = [] } = work.worktree;
  const [target, source] = await Promise.all([base, branch].map(ref =>
    git(repoRoot, ["rev-parse", "--verify", "refs/heads/" + ref + "^{commit}"])));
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
      const excluded: string[] = [];
      for (const name of local) {
        try { await isolated("check-ignore", "-q", "--", name); }
        catch (error) {
          if ((error as {code?:number}).code !== 1) throw error;
          excluded.push(":(exclude,literal)" + name);
        }
      }
      await isolated("add", "-A", "--", ".", ...excluded);
      if (local.length) await isolated("--literal-pathspecs", "rm", "-r", "-q", "-f", "--cached", "--ignore-unmatch", "--", ...local);
      tree = await isolated("write-tree");
      const nested = await isolated("diff", "--cached", "--raw", "--no-renames", "--diff-filter=AT", source);
      const inside = /^:(?!160000)\d+ 160000 .*?\t(.+)$/m.exec(nested);
      if (inside) throw conflict(inside[1] + " 是工作树里另外的 Git 仓库，合并只会留下一个空链接。");
    }
    // Staging one file and leaving a different file unstaged is safe.
    // Only flag index entries whose own content would be overwritten.
    let stagedOnly = false;
    if (staged !== tree && staged !== headTree) {
      const names = async (left: string, right: string) =>
        (await isolated("diff", "--no-renames", "--name-only", "-z", left, right)).split("\0").filter(Boolean);
      const stagedPaths = new Set(await names(headTree, staged));
      stagedOnly = (await names(staged, tree)).some(name => stagedPaths.has(name));
    }
    const from = await git(repoRoot, ["merge-base", baseSha, source]);
    const summary = await isolated("diff","--shortstat",from,tree);
    const count = (pattern: RegExp) => Number(summary.match(pattern)?.[1] ?? 0);
    const change: BotWorkChange = {files:count(/(\d+) files? changed/), added:count(/(\d+) insertion/), removed:count(/(\d+) deletion/)};
    const fingerprint = digest(work.id, baseSha, branch, base, there, source, staged, tree);
    const state = digest(fingerprint, target);
    const version = reviewVersion(state, work.endedAt);
    const prior = work.reviewedTree;
    if (mode === "since" && (!prior || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(prior))) throw conflict("No previous review");
    const patch = mode === "diff" || mode === "feedback" || mode === "since"
      ? await previewPatch(cwd, [...diffArgs, mode === "since" ? prior! : from, tree], env) : "";
    return { version, fingerprint, state, change, target, source, tree, there, from, patch,
      stagedOnly,
      checksCurrent: !!work.checksAtState && work.checksAtState === state };
  } finally {
    await rm(dir, {recursive:true, force:true});
  }
}

export function reviewInfo({version, change, checksCurrent, stagedOnly}: Awaited<ReturnType<typeof snapshot>>) {
  return {version, change, checksCurrent, stagedOnly};
}
