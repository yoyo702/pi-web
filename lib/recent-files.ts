export const RECENT_FILES_STORAGE_KEY = "pi-web:recent-files:v1";
export const RECENT_FILES_LIMIT = 50;

/** A file opened in this browser, newest first; like recent projects, kept per browser. */
export interface RecentFile {
  path: string;
  /** The root of the project it was opened in. */
  projectRoot: string;
  openedAt: number;
}

export function parseRecentFiles(raw: string | null): RecentFile[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is RecentFile => Boolean(item) && typeof item.path === "string" && item.path.length > 0
      && typeof item.projectRoot === "string" && item.projectRoot.length > 0 && typeof item.openedAt === "number").slice(0, RECENT_FILES_LIMIT);
  } catch {
    return [];
  }
}

export function addRecentFile(files: RecentFile[], file: RecentFile, limit = RECENT_FILES_LIMIT): RecentFile[] {
  return [file, ...files.filter((candidate) => candidate.path !== file.path)].slice(0, limit);
}

const isUnder = (path: string, root: string) => path === root || path.startsWith(`${root}/`);

/** Follows a rename of a file or folder to every entry at or under it. */
export function renameFilePaths<T extends { path: string }>(files: T[], from: string, to: string): T[] {
  if (!files.some((file) => isUnder(file.path, from))) return files;
  return files.map((file) => isUnder(file.path, from) ? { ...file, path: to + file.path.slice(from.length) } : file);
}

/** Drops every entry at or under a deleted file or folder. */
export function removeFilePaths<T extends { path: string }>(files: T[], path: string): T[] {
  const kept = files.filter((file) => !isUnder(file.path, path));
  return kept.length === files.length ? files : kept;
}

/** The path shown for a file: relative to its project when inside it. */
export function projectRelativePath(path: string, projectRoot: string): string {
  return path.startsWith(`${projectRoot}/`) ? path.slice(projectRoot.length + 1) : path;
}
