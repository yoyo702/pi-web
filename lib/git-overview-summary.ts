/** Most projects one overview request reads. */
export const GIT_OVERVIEW_MAX_PROJECTS = 30;
/** Most repositories read inside one project folder that is not itself a repository. */
export const GIT_OVERVIEW_MAX_NESTED = 20;

/** One project's Git state for the cross-project overview. */
export interface GitOverviewEntry {
  cwd: string;
  isGitRepository: boolean;
  /** Null when HEAD is detached. */
  branch: string | null;
  upstream: string | null;
  /** Null without an upstream. As of the last fetch; the overview never fetches. */
  ahead: number | null;
  behind: number | null;
  /** Tracked files with staged or unstaged changes (conflicts included). */
  changed: number;
  untracked: number;
  conflicted: number;
  error?: string;
  /** For a project folder that is not a repository: the repositories inside it. */
  nested?: GitOverviewNestedEntry[];
}

/** A repository inside a project folder; `cwd` is its path, `relativePath` is from the project folder. */
export type GitOverviewNestedEntry = Omit<GitOverviewEntry, "nested"> & { relativePath: string };

export type GitOverviewTone = "danger" | "warning" | "accent" | "dim";

/** Short facts for a row, most urgent first; an empty list means clean and in sync. */
export function gitOverviewBadges(entry: GitOverviewEntry): { label: string; title: string; tone: GitOverviewTone }[] {
  if (entry.error) return [{ label: "Error", title: entry.error, tone: "danger" }];
  const badges: { label: string; title: string; tone: GitOverviewTone }[] = [];
  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
  if (entry.conflicted) badges.push({ label: plural(entry.conflicted, "conflict"), title: `${plural(entry.conflicted, "file")} with merge conflicts`, tone: "danger" });
  const uncommitted = entry.changed - entry.conflicted;
  if (uncommitted) badges.push({ label: `${uncommitted} changed`, title: `${plural(uncommitted, "tracked file")} with uncommitted changes`, tone: "warning" });
  if (entry.untracked) badges.push({ label: `${entry.untracked} new`, title: `${plural(entry.untracked, "untracked file")}`, tone: "warning" });
  if (entry.ahead) badges.push({ label: `↑${entry.ahead}`, title: `${plural(entry.ahead, "commit")} not pushed to ${entry.upstream}`, tone: "accent" });
  if (entry.behind) badges.push({ label: `↓${entry.behind}`, title: `${plural(entry.behind, "commit")} on ${entry.upstream} not pulled (as of the last fetch)`, tone: "accent" });
  if (entry.branch && !entry.upstream) badges.push({ label: "No upstream", title: "This branch is not tracking a remote branch", tone: "dim" });
  return badges;
}

function attention(entry: GitOverviewEntry): number {
  if (entry.error || entry.conflicted) return 0;
  if (entry.changed || entry.untracked) return 1;
  if (entry.ahead || entry.behind) return 2;
  return 3;
}

/** Git repositories only: conflicts and errors first, then local changes, then out of sync, then clean; otherwise in the given order. */
export function sortGitOverview<T extends { entry: GitOverviewEntry }>(rows: T[]): T[] {
  return rows.filter((row) => row.entry.isGitRepository).map((row, index) => ({ row, index }))
    .sort((a, b) => attention(a.row.entry) - attention(b.row.entry) || a.index - b.index)
    .map(({ row }) => row);
}
