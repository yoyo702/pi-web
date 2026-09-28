"use client";

import type { ArchivedProject } from "@/lib/pi-web-archive";
import type { ProjectWorkspace } from "@/lib/project-workspaces";
import { createServerListStore } from "./server-list-store";

/**
 * Archived projects, from the server's archive. One shared copy for the rail,
 * project search, the directory picker and the conversation lists.
 */
const store = createServerListStore<ArchivedProject>("/api/archive/projects", "projects");

export const loadArchivedProjects = store.load;

export function archiveProjectWorkspace(workspace: Pick<ProjectWorkspace, "projectRoot" | "cwd" | "label">): Promise<void> {
  const entry = { path: workspace.projectRoot, cwd: workspace.cwd, label: workspace.label, archivedAt: Date.now() };
  return store.change({ ...entry, archived: true }, [entry, ...store.current().filter((project) => project.path !== entry.path)]);
}

/** Restores `path` if archived; waits for the first load so an early activation still counts. */
export async function restoreArchivedProject(path: string): Promise<void> {
  if (!store.current().some((project) => project.path === path)) await store.load();
  const projects = store.current();
  if (!projects.some((project) => project.path === path)) return;
  return store.change({ path, archived: false }, projects.filter((project) => project.path !== path));
}

/** Project roots currently archived. */
export function archivedProjectPaths(): Set<string> {
  return new Set(store.current().map((project) => project.path));
}

export function useArchivedProjects(): ArchivedProject[] {
  return store.useItems();
}
