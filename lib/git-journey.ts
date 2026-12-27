import type { GitStatusResponse } from "./git-types";

export function gitNext(status: GitStatusResponse) {
  if (status.files.some((f) => f.status === "conflict")) return "Resolve conflicts before staging";
  if (!status.branch) return "Create a branch to keep your work";
  if (status.files.length) return "Review changes and commit";
  if (!status.upstream) return status.remotes?.length ? "Publish branch" : "Configure a remote";
  if (status.behind) return status.ahead ? "Branches diverged · inspect history" : "Pull remote changes";
  if (status.ahead) return "Push local commits";
  return "Check review and CI";
}

export function reviewRemote(remote: string) {
  const match = /^(?:https:\/\/|git@|ssh:\/\/git@)(github\.com|gitlab\.com)[:/]([\w.-]+(?:\/[\w.-]+)+)$/.exec(
    remote.trim(),
  );
  if (!match) return null;
  const [, host, path] = match;
  const repo = path.replace(/\.git$/, "");
  const parts = repo.split("/");
  if (parts.some((p) => !p || /^\.+$/.test(p) || p.startsWith("-")) || (host === "github.com" && parts.length !== 2))
    return null;
  return { host, repo };
}
