"use client";

import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { workspaceService } from "@/lib/workspace-scope";
import { useCallback, useLayoutEffect, useState } from "react";

const STORAGE_KEY = "pi-web:session-list-collapse-v1";
const MAX_SAVED = 2000;


/** Browser-local preferences; temporary search expansion never overwrites them. What starts collapsed is remembered when it is open. */
export function useSessionListCollapse(key: string, query = "", startsCollapsed = false) {
  const scope = useWorkspaceScope();
  const { collapsedKeys } = sessionListCollapseFor(scope);
  const { workspaceStorage } = scope;

  const [collapsed, setCollapsedState] = useState(startsCollapsed);
  useLayoutEffect(() => { setCollapsedState(query.trim() ? false : collapsedKeys().has(key) !== startsCollapsed); }, [collapsedKeys, key, query, startsCollapsed]);
  const setCollapsed = useCallback((next: boolean) => {
    setCollapsedState(next);
    // Collapse while searching is temporary too, so clearing the query restores
    // exactly the layout the user had before the search.
    if (query.trim()) return;
    const keys = collapsedKeys();
    keys.delete(key);
    if (next !== startsCollapsed) keys.add(key);
    while (keys.size > MAX_SAVED) keys.delete(keys.values().next().value!);
    try { workspaceStorage.setItem(STORAGE_KEY, JSON.stringify([...keys])); } catch { /* keep the UI usable */ }
  }, [collapsedKeys, key, query, startsCollapsed, workspaceStorage]);
  return [collapsed, setCollapsed] as const;
}

const sessionListCollapseFor = workspaceService(scope => {
  let saved: Set<string> | undefined;
  const { workspaceStorage } = scope;
  function collapsedKeys(): Set<string> {
    if (!saved) {
      saved = new Set();
      try {
        const values: unknown = JSON.parse(workspaceStorage.getItem(STORAGE_KEY) ?? "[]");
        if (Array.isArray(values)) saved = new Set(values.slice(-MAX_SAVED).filter((key): key is string => typeof key === "string" && key.length <= 8192));
      } catch { /* Storage can be unavailable. The in-memory state still works. */ }
    }
    return saved;
  }

  return { collapsedKeys };
});
