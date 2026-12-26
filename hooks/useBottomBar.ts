"use client";

import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useCallback, useEffect, useRef, useState } from "react";
import { BOTTOM_BAR_STORAGE_KEY, addBottomBarEntry, moveBottomBarEntry, parseBottomBar, removeBottomBarEntry, syncBottomBarEntries, type BottomBarEntry } from "@/lib/bottom-bar";
import type { ProjectWorkspace } from "@/lib/project-workspaces";

/** Projects pinned to the bottom bar: browser-local, kept in sync across mounted consumers and other tabs. */
export function useBottomBar() {
  const scope = useWorkspaceScope();
  const { workspaceStorage, workspaceKey } = scope;

  const [entries, setEntries] = useState<BottomBarEntry[]>([]);
  const latest = useRef<BottomBarEntry[]>([]);
  const publish = useCallback((next: BottomBarEntry[]) => { latest.current = next; setEntries(next); }, []);
  useEffect(() => {
    const read = () => { try { publish(parseBottomBar(workspaceStorage.getItem(BOTTOM_BAR_STORAGE_KEY))); } catch { /* storage unavailable */ } };
    const onStorage = (event: StorageEvent) => { if (event.key === workspaceKey(BOTTOM_BAR_STORAGE_KEY)) read(); };
    read();
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [publish, workspaceKey, workspaceStorage]);
  const update = useCallback((change: (current: BottomBarEntry[]) => BottomBarEntry[]) => {
    // Read the stored list so an edit made in another tab is not overwritten by a stale copy;
    // without usable storage the list in memory is the only copy.
    let current = latest.current;
    try { current = parseBottomBar(workspaceStorage.getItem(BOTTOM_BAR_STORAGE_KEY)); } catch { /* storage unavailable */ }
    const next = change(current);
    if (next === current) return;
    try { workspaceStorage.setItem(BOTTOM_BAR_STORAGE_KEY, JSON.stringify(next)); } catch { /* storage unavailable */ }
    publish(next);
  }, [publish, workspaceStorage]);
  const add = useCallback((workspace: ProjectWorkspace) => update((current) => addBottomBarEntry(current, workspace)), [update]);
  const remove = useCallback((id: string) => update((current) => removeBottomBarEntry(current, id)), [update]);
  const move = useCallback((sourceId: string, targetId: string, position: "before" | "after") => update((current) => moveBottomBarEntry(current, sourceId, targetId, position)), [update]);
  /** Keeps the stored name and folder of open projects current. */
  const sync = useCallback((workspaces: ProjectWorkspace[]) => update((current) => syncBottomBarEntries(current, workspaces)), [update]);
  return { entries, add, remove, move, sync };
}
