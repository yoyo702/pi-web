import { GIT_TIMEOUT_MS, gitFailureMessage, runGit } from "./git-exec";
import { GIT_OVERVIEW_MAX_PROJECTS, type GitOverviewEntry } from "./git-overview-summary";

export { GIT_OVERVIEW_MAX_PROJECTS, type GitOverviewEntry };
const CONCURRENCY = 4;
const STATUS_ARGS = ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal"];

/** Parses `git status --porcelain=v2 --branch -z`. */
export function parseGitOverviewStatus(output: string): Omit<GitOverviewEntry, "cwd" | "isGitRepository" | "error"> {
  const entry = { branch: null as string | null, upstream: null as string | null, ahead: null as number | null, behind: null as number | null, changed: 0, untracked: 0, conflicted: 0 };
  const records = output.split("\0");
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record.startsWith("# branch.head ")) {
      const head = record.slice("# branch.head ".length);
      entry.branch = head === "(detached)" ? null : head;
    } else if (record.startsWith("# branch.upstream ")) {
      entry.upstream = record.slice("# branch.upstream ".length);
    } else if (record.startsWith("# branch.ab ")) {
      const match = /^\+(\d+) -(\d+)$/.exec(record.slice("# branch.ab ".length));
      if (match) { entry.ahead = Number(match[1]); entry.behind = Number(match[2]); }
    } else if (record.startsWith("1 ")) {
      entry.changed += 1;
    } else if (record.startsWith("2 ")) {
      entry.changed += 1;
      // A rename or copy is followed by its original path.
      index += 1;
    } else if (record.startsWith("u ")) {
      entry.changed += 1;
      entry.conflicted += 1;
    } else if (record.startsWith("? ")) {
      entry.untracked += 1;
    }
  }
  // An upstream that is gone has no ab line; treat it as no upstream to compare with.
  if (entry.ahead === null) entry.upstream = null;
  return entry;
}

async function overviewOf(cwd: string): Promise<GitOverviewEntry> {
  try {
    // --no-optional-locks: a background read must not take index.lock from an agent running git.
    const output = await runGit(["--no-optional-locks", ...STATUS_ARGS], { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
    return { cwd, isGitRepository: true, ...parseGitOverviewStatus(output) };
  } catch (error) {
    const message = gitFailureMessage(error, STATUS_ARGS, GIT_TIMEOUT_MS);
    const empty = { cwd, branch: null, upstream: null, ahead: null, behind: null, changed: 0, untracked: 0, conflicted: 0 };
    if (/not a git repository/i.test(message)) return { ...empty, isGitRepository: false };
    return { ...empty, isGitRepository: true, error: message };
  }
}

/** Branch, local changes and unpushed/unpulled commits of each directory, a few at a time. */
export async function getGitOverview(cwds: string[]): Promise<GitOverviewEntry[]> {
  const results: GitOverviewEntry[] = new Array(cwds.length);
  let next = 0;
  const worker = async () => {
    while (next < cwds.length) {
      const index = next++;
      results[index] = await overviewOf(cwds[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, cwds.length) }, worker));
  return results;
}
