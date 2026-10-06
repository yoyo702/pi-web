import { GIT_TIMEOUT_MS, gitFailureMessage, runGit } from "./git-exec";
import { GIT_OVERVIEW_MAX_NESTED, GIT_OVERVIEW_MAX_PROJECTS, type GitOverviewEntry } from "./git-overview-summary";
import { discoverGitRepositories } from "./git-repositories";

export { GIT_OVERVIEW_MAX_PROJECTS, type GitOverviewEntry };
const CONCURRENCY = 4;
// Repositories inside one project folder; the projects themselves are already read 4 at a time.
const NESTED_CONCURRENCY = 2;
const STATUS_ARGS = ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal"];

declare global {
  var __piRailGitOverviewInflight: Map<string, Promise<GitOverviewEntry>> | undefined;
  var __piGitOverviewSlots: { active: number; waiting: Array<() => void> } | undefined;
}

/** Cap Git status subprocesses across requests and browser tabs, not just within one request. */
async function withOverviewSlot<T>(read: () => Promise<T>): Promise<T> {
  const slots = globalThis.__piGitOverviewSlots ??= { active: 0, waiting: [] };
  if (slots.active >= CONCURRENCY) await new Promise<void>((resolve) => slots.waiting.push(resolve));
  else slots.active += 1;
  try { return await read(); }
  finally {
    const next = slots.waiting.shift();
    if (next) next(); // Transfer this slot directly to the next waiter.
    else slots.active -= 1;
  }
}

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

async function overviewOf(cwd: string, { nested = true, scoped = false } = {}): Promise<GitOverviewEntry> {
  // Rail badges count files in this workspace, including individual untracked
  // files. The full overview retains its repository-wide summary.
  const args = scoped ? ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all", "--", "."] : STATUS_ARGS;
  try {
    // --no-optional-locks: a background read must not take index.lock from an agent running git.
    const output = await withOverviewSlot(() => runGit(["--no-optional-locks", ...args], { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }));
    return { cwd, isGitRepository: true, ...parseGitOverviewStatus(output) };
  } catch (error) {
    const message = gitFailureMessage(error, args, GIT_TIMEOUT_MS);
    const empty = { cwd, branch: null, upstream: null, ahead: null, behind: null, changed: 0, untracked: 0, conflicted: 0 };
    if (/not a git repository/i.test(message)) {
      if (!nested) return { ...empty, isGitRepository: false };
      // A folder holding several repositories (the same ones Git Review lets you pick from).
      const repositories = (await discoverGitRepositories(cwd)).slice(0, GIT_OVERVIEW_MAX_NESTED);
      if (!repositories.length) return { ...empty, isGitRepository: false };
      const entries = await mapLimited(repositories, (repository) => overviewOf(repository.path, { nested: false }), NESTED_CONCURRENCY);
      return { ...empty, isGitRepository: false, nested: entries.map((entry, index) => ({ ...entry, relativePath: repositories[index].relativePath })) };
    }
    return { ...empty, isGitRepository: true, error: message };
  }
}

async function mapLimited<T, R>(items: T[], read: (item: T) => Promise<R>, limit = CONCURRENCY): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await read(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Branch, local changes and unpushed/unpulled commits of each directory, a few
 * at a time. A directory that is not a repository lists the repositories inside it.
 */
export function getGitOverview(cwds: string[]): Promise<GitOverviewEntry[]> {
  return mapLimited(cwds, (cwd) => overviewOf(cwd));
}

/** Share only overlapping rail reads. Every subsequent refresh gets fresh Git state. */
export function getRailGitOverview(cwds: string[]): Promise<GitOverviewEntry[]> {
  const inflight = globalThis.__piRailGitOverviewInflight ??= new Map();
  return mapLimited(cwds, (cwd) => {
    const pending = inflight.get(cwd);
    if (pending) return pending;
    const value = overviewOf(cwd, { nested: false, scoped: true });
    inflight.set(cwd, value);
    void value.then(
      () => { if (inflight.get(cwd) === value) inflight.delete(cwd); },
      () => { if (inflight.get(cwd) === value) inflight.delete(cwd); },
    );
    return value;
  });
}
