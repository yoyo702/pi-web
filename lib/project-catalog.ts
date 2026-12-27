import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { randomUUID } from "node:crypto";
import { isBotWorkspace } from "./bot-types";
import { badRequest } from "./http-error";
import { archivedProjects } from "./pi-web-archive";
import type { ProjectCatalog, ProjectCatalogChange, SharedProject } from "./project-catalog-sync";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const bus = require("../server/workspace-status.cjs") as { registerProvider(kind: string, provider: () => unknown): void; notify(kind: string): void };
interface StoredCatalog extends ProjectCatalog { removed: string[] }
const file = () => process.env.PI_WEB_PROJECTS_FILE || join(homedir(), ".pi-web", "projects.json");
const validText = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max && !value.includes("\0");

function rootOf(value: unknown): string {
  if (!validText(value, 4096) || !isAbsolute(value)) throw badRequest("projectRoot must be an absolute path");
  return normalize(value);
}

function projectOf(value: unknown): SharedProject {
  if (!value || typeof value !== "object") throw badRequest("Invalid project");
  const project = value as SharedProject;
  if (!validText(project.label, 4096) || !project.label.trim()) throw badRequest("Project name must contain 1–4096 characters");
  return { projectRoot: rootOf(project.projectRoot), label: project.label.trim() };
}

function save(value: StoredCatalog): void {
  const target = file();
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    renameSync(temp, target);
  } finally { rmSync(temp, { force: true }); }
}

function read(): StoredCatalog {
  try {
    const value = JSON.parse(readFileSync(file(), "utf8")) as StoredCatalog;
    if (!value || !validText(value.id, 100) || !Number.isSafeInteger(value.revision) || value.revision < 0 || !Array.isArray(value.projects) || !Array.isArray(value.removed)) throw new Error("Invalid project catalog");
    return { id: value.id, revision: value.revision, projects: value.projects.map(projectOf), removed: value.removed.map(rootOf) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const value = { id: randomUUID(), revision: 0, projects: [], removed: [] };
    save(value);
    return value;
  }
}

/** Bots are not projects, on no device and in no Hub: they have a list of their own (GET /api/bots). */
function visible(value: StoredCatalog): ProjectCatalog {
  const archived = new Set(archivedProjects().map((project) => project.path));
  return { id: value.id, revision: value.revision, projects: value.projects.filter((project) => !archived.has(project.projectRoot) && !isBotWorkspace(project.projectRoot)) };
}

export function getProjectCatalog(): ProjectCatalog { return visible(read()); }

/** Archive changes also change the visible catalog, with an ordered revision for late replies. */
export function projectCatalogArchiveChanged(): void {
  const stored = read();
  save({ ...stored, revision: stored.revision + 1 });
  bus.notify("projects");
}

/** Per-project operations merge against the latest disk state, never replace the entire list. */
export function changeProjectCatalog(input: unknown): ProjectCatalog {
  if (!Array.isArray(input) || input.length === 0 || input.length > 500) throw badRequest("Supply 1–500 project changes");
  const changes: ProjectCatalogChange[] = input.map((value) => {
    if (!value || typeof value !== "object") throw badRequest("Invalid project change");
    if (value.type === "merge") {
      if (!Array.isArray(value.projects) || value.projects.length > 1000) throw badRequest("Supply at most 1000 migration projects");
      return { type: "merge", projects: value.projects.map(projectOf) };
    }
    if (value.type === "add" || value.type === "rename") return { type: value.type, ...projectOf(value) };
    if (value.type === "remove") return { type: "remove", projectRoot: rootOf(value.projectRoot) };
    throw badRequest("Unknown project change");
  });
  const stored = read();
  const projects = new Map(stored.projects.map((project) => [project.projectRoot, project]));
  const removed = new Set(stored.removed);
  const archived = new Set(archivedProjects().map((project) => project.path));
  for (const change of changes) {
    if (change.type === "merge") {
      for (const project of change.projects) {
        if (!projects.has(project.projectRoot) && !removed.has(project.projectRoot) && !archived.has(project.projectRoot)) projects.set(project.projectRoot, project);
      }
    } else if (change.type === "add") {
      if (!projects.has(change.projectRoot)) projects.set(change.projectRoot, { projectRoot: change.projectRoot, label: change.label });
      removed.delete(change.projectRoot);
    } else if (change.type === "rename") {
      if (projects.has(change.projectRoot)) projects.set(change.projectRoot, { projectRoot: change.projectRoot, label: change.label });
    } else {
      projects.delete(change.projectRoot);
      removed.add(change.projectRoot);
    }
  }
  const next = { ...stored, projects: [...projects.values()], removed: [...removed] };
  if (JSON.stringify(next) !== JSON.stringify(stored)) {
    next.revision++;
    save(next);
    bus.notify("projects");
  }
  return visible(next);
}

bus.registerProvider("projects", () => ({ catalog: getProjectCatalog() }));
