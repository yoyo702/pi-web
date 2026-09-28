import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";
import { badRequest } from "./http-error";
import { removeFilePaths, renameFilePaths } from "./recent-files";

/**
 * pi-web's archive: Pi sessions and project workspaces the user put away, and
 * the conversations, projects and files they starred. All of it only changes what pi-web shows; Pi's,
 * Claude's and Codex's session files are never moved or rewritten, so the
 * state lives in `~/.pi-web/archive.json` (like `claude-session-meta.json`)
 * and is shared by every browser and device.
 */
export interface ArchivedProject {
  /** The project root, the workspace's id. */
  path: string;
  cwd: string;
  label: string;
  archivedAt: number;
}

/** A starred project, listed under Favorites in project search even while closed. */
export interface FavoriteProject {
  /** The project root, the workspace's id. */
  path: string;
  cwd: string;
  label: string;
  favoritedAt: number;
}

/** A starred file, listed in the Explorer and the quick switcher. */
export interface FavoriteFile {
  /** The file's absolute path. */
  path: string;
  /** The root of the project it was starred in. */
  projectRoot: string;
  favoritedAt: number;
}

export type FavoriteKind = "pi" | "claude" | "codex";

/** A starred conversation, with enough of it to list and open it before its source loads. */
export interface FavoriteConversation {
  kind: FavoriteKind;
  id: string;
  title: string;
  cwd: string;
  projectRoot?: string;
  favoritedAt: number;
}

interface ArchiveFile {
  piSessions: string[];
  projects: ArchivedProject[];
  favorites: FavoriteConversation[];
  favoriteProjects: FavoriteProject[];
  favoriteFiles: FavoriteFile[];
}

const MAX_TEXT = 4096;

function file(): string {
  return process.env.PI_WEB_ARCHIVE_FILE || join(homedir(), ".pi-web", "archive.json");
}

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= MAX_TEXT;

function isProject(value: unknown): value is ArchivedProject {
  const item = value as Partial<ArchivedProject> | null;
  return Boolean(item) && text(item!.path) && text(item!.cwd) && text(item!.label) && typeof item!.archivedAt === "number";
}

function isFavoriteProject(value: unknown): value is FavoriteProject {
  const item = value as Partial<FavoriteProject> | null;
  return Boolean(item) && text(item!.path) && text(item!.cwd) && text(item!.label) && typeof item!.favoritedAt === "number";
}

function isFavoriteFile(value: unknown): value is FavoriteFile {
  const item = value as Partial<FavoriteFile> | null;
  return Boolean(item) && text(item!.path) && text(item!.projectRoot) && typeof item!.favoritedAt === "number";
}

const FAVORITE_KINDS: readonly string[] = ["pi", "claude", "codex"];

function isFavorite(value: unknown): value is FavoriteConversation {
  const item = value as Partial<FavoriteConversation> | null;
  return Boolean(item) && FAVORITE_KINDS.includes(item!.kind as string) && text(item!.id) && typeof item!.title === "string" && item!.title.length <= MAX_TEXT && text(item!.cwd)
    && (item!.projectRoot === undefined || text(item!.projectRoot)) && typeof item!.favoritedAt === "number";
}

/** The stored archive, or null when the file is missing or unreadable. */
function read(): ArchiveFile | null {
  try {
    const parsed = JSON.parse(readFileSync(file(), "utf8")) as Partial<Record<keyof ArchiveFile, unknown>> | null;
    if (!parsed || typeof parsed !== "object") throw new Error("not an object");
    return {
      piSessions: Array.isArray(parsed.piSessions) ? parsed.piSessions.filter(text) : [],
      projects: Array.isArray(parsed.projects) ? parsed.projects.filter(isProject) : [],
      favorites: Array.isArray(parsed.favorites) ? parsed.favorites.filter(isFavorite) : [],
      favoriteProjects: Array.isArray(parsed.favoriteProjects) ? parsed.favoriteProjects.filter(isFavoriteProject) : [],
      favoriteFiles: Array.isArray(parsed.favoriteFiles) ? parsed.favoriteFiles.filter(isFavoriteFile) : [],
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.warn(`[pi-web] Ignoring unreadable archive file: ${(error as Error).message}`);
    }
    return null;
  }
}

function save(archive: ArchiveFile, verified: boolean): void {
  const target = file();
  const temp = `${target}.${process.pid}.tmp`;
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  rmSync(temp, { force: true });
  // Move an unreadable file aside instead of silently overwriting it.
  if (!verified) {
    const quarantine = `${target}.corrupt-${Date.now()}-${process.pid}`;
    try {
      renameSync(target, quarantine);
      console.warn(`[pi-web] Archive file was unreadable; moved it aside to ${quarantine}`);
    } catch { /* missing file: nothing to keep */ }
  }
  writeFileSync(temp, JSON.stringify({ version: 1, ...archive }), { mode: 0o600 });
  renameSync(temp, target);
}

function update(change: (archive: ArchiveFile) => boolean): void {
  const stored = read();
  const archive = stored ?? { piSessions: [], projects: [], favorites: [], favoriteProjects: [], favoriteFiles: [] };
  if (change(archive)) save(archive, stored !== null);
}

export function archivedPiSessionIds(): Set<string> {
  return new Set(read()?.piSessions ?? []);
}

export function setPiSessionArchived(id: string, archived: boolean): void {
  update((archive) => {
    if (archive.piSessions.includes(id) === archived) return false;
    archive.piSessions = archived ? [...archive.piSessions, id] : archive.piSessions.filter((candidate) => candidate !== id);
    return true;
  });
}

export function archivedProjects(): ArchivedProject[] {
  return (read()?.projects ?? []).sort((a, b) => b.archivedAt - a.archivedAt);
}

/** Archives a project, replacing any older entry for the same path. */
export function archiveProject(project: Omit<ArchivedProject, "archivedAt">, now = Date.now()): void {
  if (!text(project.path) || !text(project.cwd) || !text(project.label)) throw badRequest("path, cwd and label are required");
  update((archive) => {
    archive.projects = [...archive.projects.filter((candidate) => candidate.path !== project.path), { path: project.path, cwd: project.cwd, label: project.label, archivedAt: now }];
    return true;
  });
}

export function restoreProject(path: string): void {
  update((archive) => {
    const others = archive.projects.filter((candidate) => candidate.path !== path);
    if (others.length === archive.projects.length) return false;
    archive.projects = others;
    return true;
  });
}

export function favoriteConversations(): FavoriteConversation[] {
  return (read()?.favorites ?? []).sort((a, b) => b.favoritedAt - a.favoritedAt);
}

/** Stars a conversation, refreshing the stored title and folder when it is already starred. */
export function addFavoriteConversation(conversation: Omit<FavoriteConversation, "favoritedAt">, now = Date.now()): void {
  const candidate = { kind: conversation.kind, id: conversation.id, title: conversation.title, cwd: conversation.cwd, ...(conversation.projectRoot ? { projectRoot: conversation.projectRoot } : {}), favoritedAt: now };
  if (!isFavorite(candidate)) throw badRequest("kind, id, title and cwd are required");
  update((archive) => {
    const known = archive.favorites.find((favorite) => favorite.kind === candidate.kind && favorite.id === candidate.id);
    archive.favorites = [...archive.favorites.filter((favorite) => favorite !== known), { ...candidate, favoritedAt: known?.favoritedAt ?? now }];
    return true;
  });
}

export function removeFavoriteConversation(kind: string, id: string): void {
  update((archive) => {
    const others = archive.favorites.filter((favorite) => favorite.kind !== kind || favorite.id !== id);
    if (others.length === archive.favorites.length) return false;
    archive.favorites = others;
    return true;
  });
}

export function favoriteProjects(): FavoriteProject[] {
  return (read()?.favoriteProjects ?? []).sort((a, b) => b.favoritedAt - a.favoritedAt);
}

/** Stars a project, refreshing its folder and name when it is already starred. */
export function addFavoriteProject(project: Omit<FavoriteProject, "favoritedAt">, now = Date.now()): void {
  if (!text(project.path) || !text(project.cwd) || !text(project.label)) throw badRequest("path, cwd and label are required");
  update((archive) => {
    const known = archive.favoriteProjects.find((candidate) => candidate.path === project.path);
    archive.favoriteProjects = [...archive.favoriteProjects.filter((candidate) => candidate !== known), { path: project.path, cwd: project.cwd, label: project.label, favoritedAt: known?.favoritedAt ?? now }];
    return true;
  });
}

export function removeFavoriteProject(path: string): void {
  update((archive) => {
    const others = archive.favoriteProjects.filter((candidate) => candidate.path !== path);
    if (others.length === archive.favoriteProjects.length) return false;
    archive.favoriteProjects = others;
    return true;
  });
}

export function favoriteFiles(): FavoriteFile[] {
  return (read()?.favoriteFiles ?? []).sort((a, b) => b.favoritedAt - a.favoritedAt);
}

/** Stars a file; starring it again keeps its place. */
export function addFavoriteFile(file: Omit<FavoriteFile, "favoritedAt">, now = Date.now()): void {
  if (!text(file.path) || !text(file.projectRoot)) throw badRequest("path and projectRoot are required");
  update((archive) => {
    const known = archive.favoriteFiles.find((candidate) => candidate.path === file.path);
    if (known?.projectRoot === file.projectRoot) return false;
    archive.favoriteFiles = [...archive.favoriteFiles.filter((candidate) => candidate !== known), { path: file.path, projectRoot: file.projectRoot, favoritedAt: known?.favoritedAt ?? now }];
    return true;
  });
}

/** Unstars a file, or every file under a deleted folder. */
export function removeFavoriteFile(path: string): void {
  update((archive) => {
    const others = removeFilePaths(archive.favoriteFiles, path);
    if (others === archive.favoriteFiles) return false;
    archive.favoriteFiles = others;
    return true;
  });
}

/** Keeps the stars of a renamed file, or of the files under a renamed folder. */
export function renameFavoriteFiles(from: string, to: string): void {
  if (!text(from) || !text(to)) throw badRequest("from and to are required");
  update((archive) => {
    const renamed = renameFilePaths(archive.favoriteFiles, from, to);
    if (renamed === archive.favoriteFiles) return false;
    archive.favoriteFiles = renamed;
    return true;
  });
}
