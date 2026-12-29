"use client";

import { sessionNetworkFor } from "@/lib/session-network";
import { archivedProjectsFor } from "@/hooks/useArchivedProjects";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import { PROJECT_WORKSPACES_STORAGE_KEY, RECENT_PROJECTS_STORAGE_KEY, parseProjectWorkspaceSnapshot, parseRecentProjects, recoverProjectWorkspaceSnapshot, updateRecentProjects, type ProjectWorkspace } from "@/lib/project-workspaces";
import { createProjectCatalogClient } from "@/lib/project-catalog-client";
import { projectCatalogChanges } from "@/lib/project-catalog-sync";
import { isBotWorkspace } from "@/lib/bot-types";

import { useWorkspaceStatusMessages } from "./useWorkspaceStatus";

function sortPinnedFirst(workspaces: ProjectWorkspace[]): ProjectWorkspace[] {
  return workspaces.sort((left, right) => Number(Boolean(right.pinned)) - Number(Boolean(left.pinned)));
}

/** Shared project membership/names; selection, worktrees, sessions, pins and order stay local. */
export function useProjectWorkspaces() {
  const scope = useWorkspaceScope();
  const { workspaceStorage, fetch } = scope;
  const { readSessionListWithin } = sessionNetworkFor(scope);
  const { loadArchivedProjects, archivedProjectPaths } = archivedProjectsFor(scope);

  const [projectWorkspaces, setWorkspaces] = useState<ProjectWorkspace[]>([]);
  const [activeProjectId, setActiveId] = useState<string | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const local = useRef({ workspaces: [] as ProjectWorkspace[], activeId: null as string | null });
  const client = useRef<ReturnType<typeof createProjectCatalogClient> | null>(null);

  const apply = useCallback((workspaces: ProjectWorkspace[]) => {
    local.current.workspaces = workspaces;
    setWorkspaces(workspaces);
  }, []);

  const setProjectWorkspaces = useCallback((update: SetStateAction<ProjectWorkspace[]>) => {
    const before = local.current.workspaces;
    const next = typeof update === "function" ? update(before) : update;
    if (next === before) return;
    apply(next);
    client.current?.enqueue(projectCatalogChanges(before, next));
  }, [apply]);

  const setActiveProjectId = useCallback((update: SetStateAction<string | null>) => {
    const next = typeof update === "function" ? update(local.current.activeId) : update;
    local.current.activeId = next;
    setActiveId(next);
    // A remotely closed project stays mounted while active, then leaves the rail.
    client.current?.reconcile();
  }, []);

  useEffect(() => {
    let stored: string | null = null;
    try { stored = workspaceStorage.getItem(PROJECT_WORKSPACES_STORAGE_KEY); } catch { /* storage unavailable */ }
    const restored = parseProjectWorkspaceSnapshot(stored);
    apply(restored.workspaces);
    local.current.activeId = restored.activeId;
    setActiveId(restored.activeId);
    if (restored.workspaces.length) setHydrated(true);

    const sync = createProjectCatalogClient({
      fetch: (...args) => fetch(...args),
      storage: { getItem: (key) => workspaceStorage.getItem(key), setItem: (key, value) => workspaceStorage.setItem(key, value), removeItem: (key) => workspaceStorage.removeItem(key) },
      current: () => local.current,
      apply,
      onError: setSyncError,
      recover: async () => {
        const [data] = await Promise.all([readSessionListWithin(10_000), loadArchivedProjects()]);
        const archived = archivedProjectPaths();
        return recoverProjectWorkspaceSnapshot(data.sessions.filter((session) => !session.archived && !session.bot && !isBotWorkspace(session.cwd) && !archived.has(session.projectRoot || session.cwd))).workspaces;
      },
    });
    client.current = sync;
    let cancelled = false;
    void sync.refresh().finally(() => {
      if (cancelled) return;
      // Only initial hydration chooses a default. Later pushes never switch a device.
      const first = local.current.workspaces.find((workspace) => !isBotWorkspace(workspace.id));
      if (!local.current.activeId && first) {
        local.current.activeId = first.id;
        setActiveId(local.current.activeId);
      }
      setHydrated(true);
    });
    const refresh = () => { if (document.visibilityState === "visible") void sync.refresh(); };
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      cancelled = true;
      sync.stop();
      if (client.current === sync) client.current = null;
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [apply, archivedProjectPaths, fetch, loadArchivedProjects, readSessionListWithin, workspaceStorage]);

  useWorkspaceStatusMessages((message) => {
    if (message.type === "projects") client.current?.receive(message.catalog);
  });

  useEffect(() => {
    if (!hydrated) return;
    try { workspaceStorage.setItem(PROJECT_WORKSPACES_STORAGE_KEY, JSON.stringify({ workspaces: projectWorkspaces, activeId: activeProjectId })); } catch { /* storage unavailable */ }
  }, [activeProjectId, projectWorkspaces, hydrated, workspaceStorage]);

  const rememberRecentProject = useCallback((workspace: ProjectWorkspace) => {
    if (isBotWorkspace(workspace.id)) return;
    try {
      const recent = parseRecentProjects(workspaceStorage.getItem(RECENT_PROJECTS_STORAGE_KEY));
      workspaceStorage.setItem(RECENT_PROJECTS_STORAGE_KEY, JSON.stringify(updateRecentProjects(recent, workspace.projectRoot, workspace.label)));
    } catch { /* local storage may be unavailable */ }
  }, [workspaceStorage]);

  const reorderProjectWorkspaces = useCallback((sourceId: string, targetId: string) => {
    setProjectWorkspaces((current) => {
      const sourceIndex = current.findIndex((workspace) => workspace.id === sourceId);
      const targetIndex = current.findIndex((workspace) => workspace.id === targetId);
      if (sourceIndex < 0 || targetIndex < 0) return current;
      const next = [...current];
      const [moved] = next.splice(sourceIndex, 1);
      next.splice(targetIndex, 0, moved);
      return sortPinnedFirst(next);
    });
  }, [setProjectWorkspaces]);

  const renameProjectWorkspace = useCallback((workspace: ProjectWorkspace, label: string) => {
    const nextLabel = label.trim();
    if (!nextLabel) return;
    const renamed = { ...workspace, label: nextLabel };
    setProjectWorkspaces((current) => current.map((candidate) => candidate.id === workspace.id ? { ...candidate, label: nextLabel } : candidate));
    rememberRecentProject(renamed);
  }, [rememberRecentProject, setProjectWorkspaces]);

  const togglePinnedProjectWorkspace = useCallback((workspace: ProjectWorkspace) => {
    setProjectWorkspaces((current) => sortPinnedFirst(current.map((candidate) => candidate.id === workspace.id ? { ...candidate, pinned: !candidate.pinned } : candidate)));
  }, [setProjectWorkspaces]);

  return { projectWorkspaces, setProjectWorkspaces, activeProjectId, setActiveProjectId, projectWorkspacesHydrated: hydrated, projectSyncError: syncError, refreshProjects: () => client.current?.refresh(), rememberRecentProject, reorderProjectWorkspaces, renameProjectWorkspace, togglePinnedProjectWorkspace };
}
