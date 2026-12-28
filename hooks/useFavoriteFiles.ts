"use client";

import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { workspaceService, standalone } from "@/lib/workspace-scope";
import { serverListStoreFor } from "@/hooks/server-list-store";
import type { FavoriteFile } from "@/lib/pi-web-archive";
import { removeFilePaths, renameFilePaths } from "@/lib/recent-files";

export function isFavoriteFile(files: FavoriteFile[], path: string): boolean {
  return files.some((file) => file.path === path);
}

export function useFavoriteFiles(): FavoriteFile[] {
  const scope = useWorkspaceScope();
  const { favoriteFileStore } = favoriteFilesFor(scope);

  return favoriteFileStore.useItems();
}

export const favoriteFilesFor = workspaceService(scope => {
  const { createServerListStore } = serverListStoreFor(scope);
  /** Starred files, from the server's archive, listed in the Explorer and the quick switcher. */
  const favoriteFileStore = createServerListStore<FavoriteFile>("/api/favorites/files", "files");

  function toggleFavoriteFile(path: string, projectRoot: string): Promise<void> {
    const files = favoriteFileStore.current();
    const others = files.filter((file) => file.path !== path);
    if (others.length < files.length) return favoriteFileStore.change({ path, favorite: false }, others);
    const entry = { path, projectRoot, favoritedAt: Date.now() };
    return favoriteFileStore.change({ ...entry, favorite: true }, [entry, ...files]);
  }

  /** Keeps the stars of a file or folder renamed in the Explorer. */
  function renameFavoriteFiles(from: string, to: string): Promise<void> {
    const files = favoriteFileStore.current();
    const renamed = renameFilePaths(files, from, to);
    return renamed === files ? Promise.resolve() : favoriteFileStore.change({ from, to }, renamed);
  }

  /** Drops the stars of a file or folder deleted in the Explorer. */
  function forgetFavoriteFiles(path: string): Promise<void> {
    const files = favoriteFileStore.current();
    const kept = removeFilePaths(files, path);
    return kept === files ? Promise.resolve() : favoriteFileStore.change({ path, favorite: false }, kept);
  }

  function loadFavoriteFiles(): Promise<boolean> {
    return favoriteFileStore.load();
  }

  return { favoriteFileStore, toggleFavoriteFile, renameFavoriteFiles, forgetFavoriteFiles, loadFavoriteFiles };
});

export const { favoriteFileStore, toggleFavoriteFile, renameFavoriteFiles, forgetFavoriteFiles, loadFavoriteFiles } = favoriteFilesFor(standalone);
