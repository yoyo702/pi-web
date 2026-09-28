"use client";

import { useEffect, useSyncExternalStore } from "react";
import type { ArchivedProject } from "@/lib/pi-web-archive";
import type { ProjectWorkspace } from "@/lib/project-workspaces";

/**
 * Archived projects, from the server's archive so every device agrees. One
 * shared copy for the rail, project search, the directory picker and the
 * conversation lists; changes apply locally first, then reload from the
 * server's reply (or back to the server's list when the request fails).
 */
const EMPTY: ArchivedProject[] = [];
let projects: ArchivedProject[] = EMPTY;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

function publish(next: ArchivedProject[]) {
  projects = next;
  for (const listener of listeners) listener();
}

async function request(init?: RequestInit): Promise<void> {
  const response = await fetch("/api/archive/projects", { cache: "no-store", ...init });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = await response.json() as { projects?: ArchivedProject[] };
  publish(data.projects ?? []);
}

export function loadArchivedProjects(): Promise<void> {
  loading ??= request().catch(() => { loading = null; });
  return loading;
}

async function change(body: Record<string, unknown>, optimistic: ArchivedProject[]): Promise<void> {
  publish(optimistic);
  try {
    await request({ method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    await request().catch(() => undefined);
  }
}

export function archiveProjectWorkspace(workspace: Pick<ProjectWorkspace, "projectRoot" | "cwd" | "label">): Promise<void> {
  const entry = { path: workspace.projectRoot, cwd: workspace.cwd, label: workspace.label, archivedAt: Date.now() };
  return change({ ...entry, archived: true }, [entry, ...projects.filter((project) => project.path !== entry.path)]);
}

/** Restores `path` if archived; waits for the first load so an early activation still counts. */
export async function restoreArchivedProject(path: string): Promise<void> {
  if (!projects.some((project) => project.path === path)) await loadArchivedProjects();
  if (!projects.some((project) => project.path === path)) return;
  return change({ path, archived: false }, projects.filter((project) => project.path !== path));
}

/** Project roots currently archived. */
export function archivedProjectPaths(): Set<string> {
  return new Set(projects.map((project) => project.path));
}

// Pick up changes made on other devices when this tab comes back.
function refreshWhenVisible() {
  if (document.visibilityState === "visible") void request().catch(() => undefined);
}

function subscribe(listener: () => void) {
  if (listeners.size === 0) document.addEventListener("visibilitychange", refreshWhenVisible);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) document.removeEventListener("visibilitychange", refreshWhenVisible);
  };
}

export function useArchivedProjects(): ArchivedProject[] {
  useEffect(() => { void loadArchivedProjects(); }, []);
  return useSyncExternalStore(subscribe, () => projects, () => EMPTY);
}
