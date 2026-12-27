import { isBotWorkspace } from "./bot-types";
import { projectLabel, type ProjectWorkspace } from "./project-workspaces";

export interface SharedProject { projectRoot: string; label: string }
export interface ProjectCatalog { id: string; revision: number; projects: SharedProject[] }
export type ProjectCatalogChange =
  | ({ type: "add" | "rename" } & SharedProject)
  | { type: "remove"; projectRoot: string }
  | { type: "merge"; projects: SharedProject[] };

export function projectCatalogChanges(before: ProjectWorkspace[], after: ProjectWorkspace[]): ProjectCatalogChange[] {
  const previous = new Map(before.map((project) => [project.id, project]));
  const next = new Set(after.map((project) => project.id));
  return [
    ...after.flatMap((project): ProjectCatalogChange[] => {
      if (isBotWorkspace(project.id)) return [];
      const known = previous.get(project.id);
      if (!known) return [{ type: "add", projectRoot: project.projectRoot, label: project.label }];
      return known.label !== project.label ? [{ type: "rename", projectRoot: project.projectRoot, label: project.label }] : [];
    }),
    ...before.filter((project) => !next.has(project.id) && !isBotWorkspace(project.id)).map((project): ProjectCatalogChange => ({ type: "remove", projectRoot: project.projectRoot })),
  ];
}

/**
 * Keep local worktrees, sessions, pins and ordering; remote changes never select a project.
 * The entries of Bots stay local: they only remember the chat last open in each.
 */
export function reconcileProjectCatalog(local: ProjectWorkspace[], catalog: ProjectCatalog, activeId: string | null, pending: ProjectCatalogChange[] = []): ProjectWorkspace[] {
  const projects = new Map(catalog.projects.map((project) => [project.projectRoot, project]));
  for (const change of pending) {
    if (change.type === "merge") continue; // Migration tombstones are server-owned.
    if (change.type === "remove") projects.delete(change.projectRoot);
    else if (change.type === "add") {
      if (!projects.has(change.projectRoot)) projects.set(change.projectRoot, { projectRoot: change.projectRoot, label: change.label });
    } else if (projects.has(change.projectRoot)) projects.set(change.projectRoot, { projectRoot: change.projectRoot, label: change.label });
  }
  const result = local.flatMap((project) => {
    const shared = projects.get(project.id);
    if (!shared) return project.id === activeId || isBotWorkspace(project.id) ? [project] : [];
    projects.delete(project.id);
    return [{ ...project, label: shared.label }];
  });
  for (const project of projects.values()) result.push({ id: project.projectRoot, projectRoot: project.projectRoot, cwd: project.projectRoot, label: project.label || projectLabel(project.projectRoot), sessionId: null, lastActive: 0, pinned: false });
  return result;
}
