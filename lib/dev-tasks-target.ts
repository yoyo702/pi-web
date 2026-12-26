// How a failed `git rev-parse --abbrev-ref HEAD` at task confirmation is read. Only a folder outside
// Git or a repository without commits confirms without a merge target; every other failure (git
// missing, a timeout, a lock, a broken repository) must surface instead of silently removing every
// pipeline gate.

type GitFailure = { code?: unknown; killed?: unknown; signal?: unknown; stderr?: unknown; message?: unknown };

/** "none": confirm without a target. "error": report the failure (503 with Git's message). */
export function classifyTargetFailure(error: unknown): "none" | "error" {
  const failure = (error && typeof error === "object" ? error : {}) as GitFailure;
  if (failure.code === "ENOENT" || failure.killed || failure.signal) return "error";
  const stderr = typeof failure.stderr === "string" ? failure.stderr : "";
  if (/not a git repository/i.test(stderr)) return "none";
  // An unborn HEAD: `rev-parse --abbrev-ref HEAD` cannot resolve HEAD before the first commit.
  if (/ambiguous argument 'HEAD': unknown revision/i.test(stderr)) return "none";
  return "error";
}

/** Git's own words for a failure, bounded for an error response. */
export function targetFailureMessage(error: unknown): string {
  const failure = (error && typeof error === "object" ? error : {}) as GitFailure;
  const detail = [failure.stderr, failure.message].find((value) => typeof value === "string" && value.trim()) as string | undefined;
  const text = failure.code === "ENOENT" ? "Git executable not found" : failure.killed || failure.signal ? "git  did not finish within 10 seconds" : (detail ?? String(error)).trim();
  return `Could not read the current branch or lock a merge target. ${text.slice(0, 500)}`;
}
