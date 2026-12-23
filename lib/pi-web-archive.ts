import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, isAbsolute, join, normalize } from "path";
import { badRequest, conflict, notFound } from "./http-error";
import { FAVORITE_GROUP_MAX, normalizeFavoriteGroup } from "./favorite-groups";
import { removeFilePaths, renameFilePaths } from "./recent-files";
import { randomUUID } from "node:crypto";
import { SESSION_GROUP_NAME_MAX, type SessionGroup } from "./session-groups";
import { PROJECT_GROUP_NAME_MAX, sortProjectGroups, type ProjectGroup } from "./project-groups";

/**
 * pi-web's archive: Pi sessions and project workspaces the user put away, and
 * the conversations, projects and files they starred (optionally in named groups). All of it only changes what pi-web shows; Pi's,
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
  group?: string;
}

/** A starred file, listed in the Explorer and the quick switcher. */
export interface FavoriteFile {
  /** The file's absolute path. */
  path: string;
  /** The root of the project it was starred in. */
  projectRoot: string;
  favoritedAt: number;
  group?: string;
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
  group?: string;
}

interface ArchiveFile {
  piSessions: string[];
  projects: ArchivedProject[];
  favorites: FavoriteConversation[];
  favoriteProjects: FavoriteProject[];
  favoriteFiles: FavoriteFile[];
  sessionGroups: SessionGroup[];
  projectGroups: ProjectGroup[];
}

const MAX_TEXT = 4096;

function file(): string {
  return process.env.PI_WEB_ARCHIVE_FILE || join(homedir(), ".pi-web", "archive.json");
}

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= MAX_TEXT;
const optionalGroup = (value: unknown) => value === undefined || (typeof value === "string" && value.length > 0 && value.length <= FAVORITE_GROUP_MAX);
/** The item's group, to keep when it is starred again. */
const withGroup = (known: { group?: string } | undefined) => known?.group ? { group: known.group } : {};

function isProject(value: unknown): value is ArchivedProject {
  const item = value as Partial<ArchivedProject> | null;
  return Boolean(item) && text(item!.path) && text(item!.cwd) && text(item!.label) && typeof item!.archivedAt === "number";
}

function isFavoriteProject(value: unknown): value is FavoriteProject {
  const item = value as Partial<FavoriteProject> | null;
  return Boolean(item) && text(item!.path) && text(item!.cwd) && text(item!.label) && typeof item!.favoritedAt === "number" && optionalGroup(item!.group);
}

function isFavoriteFile(value: unknown): value is FavoriteFile {
  const item = value as Partial<FavoriteFile> | null;
  return Boolean(item) && text(item!.path) && text(item!.projectRoot) && typeof item!.favoritedAt === "number" && optionalGroup(item!.group);
}

const FAVORITE_KINDS: readonly string[] = ["pi", "claude", "codex"];

function isFavorite(value: unknown): value is FavoriteConversation {
  const item = value as Partial<FavoriteConversation> | null;
  return Boolean(item) && FAVORITE_KINDS.includes(item!.kind as string) && text(item!.id) && typeof item!.title === "string" && item!.title.length <= MAX_TEXT && text(item!.cwd)
    && (item!.projectRoot === undefined || text(item!.projectRoot)) && typeof item!.favoritedAt === "number" && optionalGroup(item!.group);
}

function isSessionGroup(value: unknown): value is SessionGroup {
  const item = value as Partial<SessionGroup> | null;
  return Boolean(item) && text(item!.id) && text(item!.projectRoot)
    && typeof item!.name === "string" && item!.name.trim().length > 0 && item!.name.length <= SESSION_GROUP_NAME_MAX
    && Array.isArray(item!.sessionIds) && item!.sessionIds.every(text)
    && Number.isSafeInteger(item!.revision) && item!.revision! > 0;
}

function isProjectGroup(value: unknown): value is ProjectGroup {
  const group = value as Partial<ProjectGroup> | null;
  return !!group && text(group.id) && typeof group.name === "string" && !!group.name.trim() && group.name.length <= PROJECT_GROUP_NAME_MAX
    && Array.isArray(group.projectRoots) && group.projectRoots.every((root) => text(root) && isAbsolute(root) && !root.includes("\0"))
    && Number.isSafeInteger(group.revision) && group.revision! > 0
    && (group.order === undefined || (Number.isSafeInteger(group.order) && group.order >= 0));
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
      sessionGroups: Array.isArray(parsed.sessionGroups) ? parsed.sessionGroups.filter(isSessionGroup) : [],
      projectGroups: Array.isArray(parsed.projectGroups) ? parsed.projectGroups.filter(isProjectGroup) : [],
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
  const archive = stored ?? { piSessions: [], projects: [], favorites: [], favoriteProjects: [], favoriteFiles: [], sessionGroups: [], projectGroups: [] };
  if (change(archive)) save(archive, stored !== null);
}

export function archivedPiSessionIds(): Set<string> {
  return new Set(read()?.piSessions ?? []);
}

export function sessionGroups(): SessionGroup[] {
  return read()?.sessionGroups ?? [];
}

export function projectGroups(): ProjectGroup[] { return read()?.projectGroups ?? []; }

/** Group metadata only: never writes a project/session file or changes membership in the rail. */
export function changeProjectGroups(input: unknown): void {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw badRequest("Invalid project group change");
  const body = input as Record<string, unknown>;
  const root = (value: unknown) => {
    if (!text(value) || !isAbsolute(value) || value.includes("\0")) throw badRequest("Project root must be an absolute path");
    return normalize(value);
  };
  if (body.action === "reorder") {
    if (!text(body.sourceId) || !text(body.targetId) || (body.position !== "before" && body.position !== "after")) throw badRequest("Supply sourceId, targetId and position (before/after)");
    update((archive) => {
      // Apply relative intent to the latest list: never replace a stale client
      // snapshot and lose a concurrently created group or membership edit.
      const ordered = sortProjectGroups(archive.projectGroups);
      const source = ordered.find((group) => group.id === body.sourceId);
      if (!source || !ordered.some((group) => group.id === body.targetId)) throw notFound("Project group no longer exists");
      if (body.sourceId === body.targetId) return false;
      const next = ordered.filter((group) => group !== source);
      const targetIndex = next.findIndex((group) => group.id === body.targetId);
      next.splice(targetIndex + (body.position === "after" ? 1 : 0), 0, source);
      if (next.every((group, index) => group === ordered[index])) return false;
      // Ordering is independent of member/name revisions. An open editor
      // remains valid, and its save preserves the latest stored order.
      archive.projectGroups = next.map((group, order) => ({ ...group, order }));
      return true;
    });
    return;
  }
  if (body.action !== "save" && body.action !== "delete" && body.action !== "assign") throw badRequest("Unknown project group action");
  let name = "", roots: string[] = [];
  if (body.action === "save") {
    if (typeof body.name !== "string") throw badRequest("Group name is required");
    name = body.name.replace(/\s+/g, " ").trim();
    if (!name || name.length > PROJECT_GROUP_NAME_MAX) throw badRequest(`Group name must be 1–${PROJECT_GROUP_NAME_MAX} characters`);
    if (!Array.isArray(body.projectRoots) || body.projectRoots.length > 10000) throw badRequest("Supply at most 10000 projects");
    roots = [...new Set(body.projectRoots.map(root))];
    if (body.id !== undefined && (!text(body.id) || !Number.isSafeInteger(body.revision))) throw badRequest("Group id and revision are required");
  } else if (body.action === "delete") {
    if (!text(body.id) || !Number.isSafeInteger(body.revision)) throw badRequest("Group id and revision are required");
  } else {
    roots = [root(body.projectRoot)];
    if (body.groupId !== null && !text(body.groupId)) throw badRequest("Group id is required");
  }
  update((archive) => {
    const previous = body.id === undefined ? undefined : archive.projectGroups.find((group) => group.id === body.id);
    if (body.id !== undefined && !previous) throw notFound("Project group no longer exists");
    if (previous && body.revision !== previous.revision) throw conflict("Project group changed on another device. Reopen it and try again.");
    if (body.action === "delete") {
      archive.projectGroups = archive.projectGroups.filter((group) => group !== previous);
      return true;
    }
    const target = body.action === "save" ? previous : archive.projectGroups.find((group) => group.id === body.groupId);
    if (body.action === "assign" && body.groupId !== null && !target) throw notFound("Project group no longer exists");
    if (body.action === "save") {
      if (!previous && archive.projectGroups.length >= 1000) throw badRequest("Too many project groups");
      if (archive.projectGroups.some((group) => group !== previous && group.name.toLowerCase() === name.toLowerCase())) throw conflict("A project group with this name already exists");
    }
    const members = new Set(roots);
    archive.projectGroups = archive.projectGroups.map((group) => {
      if (body.action === "save" && group === previous) return { ...group, name, projectRoots: roots, revision: group.revision + 1 };
      const next = group.projectRoots.filter((path) => !members.has(path));
      if (body.action === "assign" && group === target) next.push(...roots);
      return JSON.stringify(next) === JSON.stringify(group.projectRoots) ? group : { ...group, projectRoots: next, revision: group.revision + 1 };
    });
    if (body.action === "save" && !previous) archive.projectGroups.push({ id: randomUUID(), name, projectRoots: roots, revision: 1 });
    return true;
  });
}

function groupName(value: unknown): string {
  if (typeof value !== "string") throw badRequest("Group name is required");
  const name = value.replace(/\s+/g, " ").trim();
  if (!name || name.length > SESSION_GROUP_NAME_MAX) throw badRequest(`Group name must be 1–${SESSION_GROUP_NAME_MAX} characters`);
  return name;
}

function findGroup(archive: ArchiveFile, id: string, revision: unknown): SessionGroup {
  const group = archive.sessionGroups.find((candidate) => candidate.id === id);
  if (!group) throw notFound("Session group no longer exists");
  if (revision !== group.revision) throw conflict("Session group changed on another device. Reopen it and try again.");
  return group;
}

/** Creates/edits just one group; assigning a member removes it from any former group. */
export function saveSessionGroup(input: { id?: string; revision?: number; name: string; projectRoot: string; sessionIds: string[] }): void {
  const name = groupName(input.name);
  if (!text(input.projectRoot) || !Array.isArray(input.sessionIds) || input.sessionIds.length > 10000 || !input.sessionIds.every(text)) throw badRequest("Invalid project or session ids");
  update((archive) => {
    const previous = input.id ? findGroup(archive, input.id, input.revision) : undefined;
    if (previous && previous.projectRoot !== input.projectRoot) throw badRequest("A group cannot move to another project");
    if (!previous && archive.sessionGroups.length >= 1000) throw badRequest("Too many session groups");
    if (archive.sessionGroups.some((group) => group.id !== input.id && group.projectRoot === input.projectRoot && group.name.toLowerCase() === name.toLowerCase())) throw conflict("A group with this name already exists in this project");
    const members = new Set(input.sessionIds);
    archive.sessionGroups = archive.sessionGroups.filter((group) => group.id !== input.id).map((group) => {
      const sessionIds = group.sessionIds.filter((id) => !members.has(id));
      return sessionIds.length === group.sessionIds.length ? group : { ...group, sessionIds, revision: group.revision + 1 };
    });
    archive.sessionGroups.push({ id: previous?.id ?? randomUUID(), name, projectRoot: input.projectRoot, sessionIds: [...members], revision: (previous?.revision ?? 0) + 1 });
    return true;
  });
}

/** Deleting a group leaves every underlying conversation intact. */
export function deleteSessionGroup(id: string, revision: number): void {
  update((archive) => {
    findGroup(archive, id, revision);
    archive.sessionGroups = archive.sessionGroups.filter((group) => group.id !== id);
    return true;
  });
}

export function assignSessionGroup(sessionId: string, projectRoot: string, groupId: string | null): void {
  assignSessionsToGroup([sessionId], projectRoot, groupId);
}

/** Atomically move a selected tree; each affected group receives one revision. */
export function assignSessionsToGroup(sessionIds: string[], projectRoot: string, groupId: string | null): void {
  if (!Array.isArray(sessionIds) || !sessionIds.length || sessionIds.length > 10000 || !sessionIds.every(text)) throw badRequest("Invalid session ids");
  const members = new Set(sessionIds);
  update((archive) => {
    const target = groupId === null ? undefined : archive.sessionGroups.find((group) => group.id === groupId);
    if (groupId !== null && !target) throw notFound("Session group no longer exists");
    if (target && target.projectRoot !== projectRoot) throw badRequest("Choose a group in this session's project");
    if (target && new Set([...target.sessionIds, ...members]).size > 10000) throw badRequest("Too many sessions in this group");
    let changed = false;
    archive.sessionGroups = archive.sessionGroups.map((group) => {
      const next = group === target ? [...new Set([...group.sessionIds, ...members])] : group.sessionIds.filter((id) => !members.has(id));
      if (next.length === group.sessionIds.length) return group;
      changed = true;
      return { ...group, sessionIds: next, revision: group.revision + 1 };
    });
    return changed;
  });
}

/** A newly created fork follows its source; an explicit existing assignment wins. */
export function inheritSessionGroup(sourceId: string, newId: string, projectRoot: string): void {
  update((archive) => {
    if (archive.sessionGroups.some((group) => group.sessionIds.includes(newId))) return false;
    const source = archive.sessionGroups.find((group) => group.projectRoot === projectRoot && group.sessionIds.includes(sourceId));
    if (!source) return false;
    if (source.sessionIds.length >= 10000) throw badRequest("Too many sessions in this group");
    archive.sessionGroups = archive.sessionGroups.map((group) => group === source ? { ...group, sessionIds: [...group.sessionIds, newId], revision: group.revision + 1 } : group);
    return true;
  });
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
    archive.favorites = [...archive.favorites.filter((favorite) => favorite !== known), { ...candidate, favoritedAt: known?.favoritedAt ?? now, ...withGroup(known) }];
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
    archive.favoriteProjects = [...archive.favoriteProjects.filter((candidate) => candidate !== known), { path: project.path, cwd: project.cwd, label: project.label, favoritedAt: known?.favoritedAt ?? now, ...withGroup(known) }];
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
    archive.favoriteFiles = [...archive.favoriteFiles.filter((candidate) => candidate !== known), { path: file.path, projectRoot: file.projectRoot, favoritedAt: known?.favoritedAt ?? now, ...withGroup(known) }];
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

/** A starred conversation, project or file, to put in a group. */
export type FavoriteTarget =
  | { type: "conversation"; kind: string; id: string }
  | { type: "project"; path: string }
  | { type: "file"; path: string };

function regroup<T extends { group?: string }>(item: T, group: string | undefined): T {
  const next = { ...item };
  if (group) next.group = group;
  else delete next.group;
  return next;
}

/** Puts a starred item in a group, or in none; an item that isn't starred is left alone. */
export function setFavoriteGroup(target: FavoriteTarget, name: unknown): void {
  const group = normalizeFavoriteGroup(name);
  update((archive) => {
    let changed = false;
    const apply = <T extends { group?: string }>(items: T[], matches: (item: T) => boolean) => items.map((item) => {
      if (!matches(item) || item.group === group) return item;
      changed = true;
      return regroup(item, group);
    });
    if (target.type === "conversation") archive.favorites = apply(archive.favorites, (item) => item.kind === target.kind && item.id === target.id);
    else if (target.type === "project") archive.favoriteProjects = apply(archive.favoriteProjects, (item) => item.path === target.path);
    else archive.favoriteFiles = apply(archive.favoriteFiles, (item) => item.path === target.path);
    return changed;
  });
}

/** Renames a group across every kind of favorite, merging into an existing one; no new name ungroups its items. */
export function renameFavoriteGroup(from: string, name: unknown): void {
  const source = normalizeFavoriteGroup(from);
  if (!source) throw badRequest("from is required");
  const group = normalizeFavoriteGroup(name);
  update((archive) => {
    let changed = false;
    const apply = <T extends { group?: string }>(items: T[]) => items.map((item) => {
      if (item.group !== source || source === group) return item;
      changed = true;
      return regroup(item, group);
    });
    archive.favorites = apply(archive.favorites);
    archive.favoriteProjects = apply(archive.favoriteProjects);
    archive.favoriteFiles = apply(archive.favoriteFiles);
    return changed;
  });
}

// One read for the six lists refreshed together when returning to the app.
export function archiveLists() {
  const archive = read();
  return {
    "/api/archive/projects": { projects: (archive?.projects ?? []).sort((a,b) => b.archivedAt - a.archivedAt) },
    "/api/favorites": { favorites: (archive?.favorites ?? []).sort((a,b) => b.favoritedAt - a.favoritedAt) },
    "/api/favorites/projects": { projects: (archive?.favoriteProjects ?? []).sort((a,b) => b.favoritedAt - a.favoritedAt) },
    "/api/favorites/files": { files: (archive?.favoriteFiles ?? []).sort((a,b) => b.favoritedAt - a.favoritedAt) },
    "/api/session-groups": { groups: archive?.sessionGroups ?? [] },
    "/api/project-groups": { groups: archive?.projectGroups ?? [] },
  };
}
