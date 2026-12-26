"use client";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { workspaceService, standalone } from "@/lib/workspace-scope";
import { serverListStoreFor } from "@/hooks/server-list-store";
import { fetchJsonFor } from "@/lib/fetch-json";
import { useCallback, useEffect, useRef, useState } from "react";

import type { ProjectGroup } from "@/lib/project-groups";


export function useProjectGroups(refreshKey?: number) {
  const scope = useWorkspaceScope();
  const { store } = projectGroupsFor(scope);

  const enabled = !scope.workspaceMachine();
  const groups = store.useItems(enabled);
  const previous = useRef(refreshKey);
  // Reuse the rail's existing refresh cadence rather than adding a timer.
  useEffect(() => {
    if (enabled && previous.current !== refreshKey) { previous.current = refreshKey; void store.refresh(); }
  }, [enabled, refreshKey, store]);
  useEffect(() => {
    if (!enabled) return;
    const refresh = () => { if (document.visibilityState === "visible") void store.refresh(); };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [enabled, store]);
  return groups;
}

// The same machine can be rendered as the active workspace or a remote section.
export function useProjectGroupCollapse() {
  const scope = useWorkspaceScope();
  const { workspaceKey } = scope;

  const key = workspaceKey("pi-web:project-group-collapse:v1");
  const [collapsed, setCollapsed] = useState(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(key) || "[]");
      if (Array.isArray(saved)) return new Set(saved.filter((id): id is string => typeof id === "string").slice(-1001));
    } catch { /* Storage unavailable. */ }
    return new Set<string>();
  });
  const toggle = useCallback((id: string, value: boolean) => {
    setCollapsed(current => {
      if (current.has(id) === value) return current;
      const next = new Set(current);
      if (value) next.add(id); else next.delete(id);
      try { localStorage.setItem(key, JSON.stringify([...next].slice(-1001))); } catch { /* Storage unavailable. */ }
      return next;
    });
  }, [key]);
  return [collapsed, toggle] as const;
}

export const projectGroupsFor = workspaceService(scope => {
  let latestMutation = 0;
  const { createServerListStore } = serverListStoreFor(scope);
  const { fetchJsonWithTimeout } = fetchJsonFor(scope);
  const store = createServerListStore<ProjectGroup>("/api/project-groups", "groups");

  async function changeProjectGroups(body: Record<string, unknown>) {
    const mutation = ++latestMutation;
    try {
      const { response, body: result } = await fetchJsonWithTimeout<{ groups: ProjectGroup[]; error?: string }>("/api/project-groups", {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(result.error || "Could not save project groups");
      if (mutation === latestMutation) store.set(result.groups, store.begin());
      void store.refresh();
    } catch (error) { void store.refresh(); throw error; }
  }

  return { store, changeProjectGroups };
});

export const { changeProjectGroups } = projectGroupsFor(standalone);
