import { createTwoFilesPatch } from "diff";
import { fetchJsonFor } from "@/lib/fetch-json";
import { encodeFilePathForApi } from "@/lib/file-paths";
import type { GitCommitDetail, GitLogResponse, GitStatusResponse } from "@/lib/git-types";
import type { BotWorktree } from "@/lib/bot-types";
import { nodeApi, type WorkspaceScope } from "@/lib/workspace-scope";

// Legacy Hub nodes expose the Git panel and Explorer but have no stamped
// delivery API. Never use a client comparison to authorize a write.
export async function remoteReviewFiles(scope: WorkspaceScope, machine: string, tree: BotWorktree, signal: AbortSignal) {
  const { fetchJsonWithTimeout } = fetchJsonFor(scope);
  async function git<T>(op: string, cwd: string, params: Record<string,string> = {}) {
    const url = nodeApi(machine, "/api/git/" + op + "?" + new URLSearchParams({ cwd, ...params }));
    const { response, body } = await fetchJsonWithTimeout<T>(url, { signal, cache: "no-store" }, 20000);
    if (!response.ok) throw new Error("Git HTTP " + response.status);
    return body;
  }
  const { repoRoot, path, branch, base, baseSha } = tree;
  const [status, target, log, baseLog] = await Promise.all([
    git<GitStatusResponse>("status", path), git<GitStatusResponse>("status", repoRoot),
    git<GitLogResponse>("log", path, { limit: "80" }), git<GitLogResponse>("log", repoRoot, { limit: "1" }),
  ]);
  if (status.repositoryRoot !== path || status.branch !== branch || target.repositoryRoot !== repoRoot ||
      target.branch !== base || baseLog.commits[0]?.hash !== baseSha) throw new Error("Checkout changed");

  // Walk the graph, not the log order: after a base update the base tip
  // may be a merge's second parent right above the original task commits.
  const byHash = new Map(log.commits.map(commit => [commit.hash, commit]));
  const ancestors = new Set<string>();
  function mark(hash: string) {
    if (ancestors.has(hash)) return;
    ancestors.add(hash);
    byHash.get(hash)?.parents.forEach(mark);
  }
  mark(baseSha);
  const paths = new Set(status.files.filter(f => f.filePath.startsWith(path + "/")).map(f => f.filePath.slice(path.length + 1)));
  const commits = log.commits.filter(c => !ancestors.has(c.hash) && c.parents.length < 2).slice(0, 10);
  if (byHash.has(baseSha)) {
    for (const commit of commits) {
      const detail = await git<GitCommitDetail>("commit", path, { hash: commit.hash });
      for (const file of detail.files) {
        paths.add(file.path);
        if (file.oldPath) paths.add(file.oldPath);
      }
    }
  }
  const dirty = new Set(target.files.map(f => f.filePath));
  return [...paths].filter(name => name && !name.includes("\\") && !name.split("/").some(p => !p || p === ".." || p === "." || p === ".git"))
    .slice(0, 200).map(name => ({ name, dirty: dirty.has(repoRoot + "/" + name) }));
}

export async function remoteFilePatch(scope: WorkspaceScope, machine: string, tree: BotWorktree, name: string, signal: AbortSignal) {
  async function read(root: string) {
    const url = nodeApi(machine, "/api/files/" + encodeFilePathForApi(root + "/" + name) + "?type=read");
    const { response, body } = await fetchJsonFor(scope).fetchJsonWithTimeout<{ content?: string; truncated?: boolean; editable?: boolean }>(
      url, { signal, cache: "no-store" }, 20000);
    if (response.status === 404) return null;
    if (!response.ok || typeof body.content !== "string" || body.truncated || body.editable === false) throw new Error("No text preview");
    return body.content;
  }
  const [before, after] = await Promise.all([read(tree.repoRoot), read(tree.path)]);
  if (before === null && after === null) throw new Error("Missing file");
  const patch = createTwoFilesPatch(before === null ? "/dev/null" : "a/" + name, after === null ? "/dev/null" : "b/" + name,
    before ?? "", after ?? "", undefined, undefined, { context: 3, timeout: 150 });
  if (!patch) throw new Error("Comparison too large");
  return patch;
}
