import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";
import { badRequest } from "./http-error";

/**
 * pi-web's archive: Pi sessions and project workspaces the user put away.
 * Archiving only hides them in pi-web; Pi's session files are never moved or
 * rewritten, so the state lives in `~/.pi-web/archive.json` (like
 * `claude-session-meta.json`) and is shared by every browser and device.
 */
export interface ArchivedProject {
  /** The project root, the workspace's id. */
  path: string;
  cwd: string;
  label: string;
  archivedAt: number;
}

interface ArchiveFile {
  piSessions: string[];
  projects: ArchivedProject[];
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

/** The stored archive, or null when the file is missing or unreadable. */
function read(): ArchiveFile | null {
  try {
    const parsed = JSON.parse(readFileSync(file(), "utf8")) as Partial<Record<keyof ArchiveFile, unknown>> | null;
    if (!parsed || typeof parsed !== "object") throw new Error("not an object");
    return {
      piSessions: Array.isArray(parsed.piSessions) ? parsed.piSessions.filter(text) : [],
      projects: Array.isArray(parsed.projects) ? parsed.projects.filter(isProject) : [],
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
  const archive = stored ?? { piSessions: [], projects: [] };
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
