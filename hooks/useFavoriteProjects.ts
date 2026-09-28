"use client";

import type { FavoriteProject } from "@/lib/pi-web-archive";
import type { ProjectWorkspace } from "@/lib/project-workspaces";
import { createServerListStore } from "./server-list-store";

/**
 * Starred projects, from the server's archive. Unlike a pin (this browser's
 * rail order, gone when the project closes), a favorite stays listed under
 * Favorites in project search while the project is closed.
 */
export const favoriteProjectStore = createServerListStore<FavoriteProject>("/api/favorites/projects", "projects");

export function toggleFavoriteProject(workspace: Pick<ProjectWorkspace, "projectRoot" | "cwd" | "label">): Promise<void> {
  const projects = favoriteProjectStore.current();
  const others = projects.filter((project) => project.path !== workspace.projectRoot);
  if (others.length < projects.length) return favoriteProjectStore.change({ path: workspace.projectRoot, favorite: false }, others);
  const entry = { path: workspace.projectRoot, cwd: workspace.cwd, label: workspace.label, favoritedAt: Date.now() };
  return favoriteProjectStore.change({ ...entry, favorite: true }, [entry, ...projects]);
}

export function useFavoriteProjects(): FavoriteProject[] {
  return favoriteProjectStore.useItems();
}
