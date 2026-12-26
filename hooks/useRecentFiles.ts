"use client";

import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { workspaceService, standalone } from "@/lib/workspace-scope";
import { useSyncExternalStore } from "react";
import { addRecentFile, parseRecentFiles, RECENT_FILES_STORAGE_KEY, removeFilePaths, renameFilePaths, type RecentFile } from "@/lib/recent-files";

/**
 * Files opened in this browser, newest first, shared by the Explorer and the
 * quick switcher. Kept in localStorage like recent projects; other tabs of
 * the same browser follow through the storage event.
 */
const empty: RecentFile[] = [];

export function useRecentFiles(): RecentFile[] {
  const scope = useWorkspaceScope();
  const { subscribe, current } = recentFilesFor(scope);

  return useSyncExternalStore(subscribe, current, () => empty);
}

export const recentFilesFor = workspaceService(scope => {
  const { workspaceStorage, workspaceKey } = scope;
  let files: RecentFile[] | null = null;

  const listeners = new Set<() => void>();

  function current(): RecentFile[] {
    if (files === null) {
      try { files = parseRecentFiles(workspaceStorage.getItem(RECENT_FILES_STORAGE_KEY)); } catch { files = []; }
    }
    return files;
  }

  function publish(next: RecentFile[]): void {
    if (next === current()) return;
    files = next;
    try { workspaceStorage.setItem(RECENT_FILES_STORAGE_KEY, JSON.stringify(next)); } catch { /* storage may be unavailable */ }
    for (const listener of listeners) listener();
  }

  const onStorage = (event: StorageEvent) => {
    if (event.key !== workspaceKey(RECENT_FILES_STORAGE_KEY)) return;
    files = parseRecentFiles(event.newValue);
    for (const listener of listeners) listener();
  };

  function subscribe(listener: () => void): () => void {
    if (listeners.size === 0) window.addEventListener("storage", onStorage);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) window.removeEventListener("storage", onStorage);
    };
  }

  function recordRecentFile(path: string, projectRoot: string): void {
    publish(addRecentFile(current(), { path, projectRoot, openedAt: Date.now() }));
  }

  function renameRecentFiles(from: string, to: string): void {
    publish(renameFilePaths(current(), from, to));
  }

  function forgetRecentFiles(path: string): void {
    publish(removeFilePaths(current(), path));
  }

  return { subscribe, current, recordRecentFile, renameRecentFiles, forgetRecentFiles };
});

export const { recordRecentFile, renameRecentFiles, forgetRecentFiles } = recentFilesFor(standalone);
