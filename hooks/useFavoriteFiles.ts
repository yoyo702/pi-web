"use client";

import type { FavoriteFile } from "@/lib/pi-web-archive";
import { removeFilePaths, renameFilePaths } from "@/lib/recent-files";
import { createServerListStore } from "./server-list-store";

/** Starred files, from the server's archive, listed in the Explorer and the quick switcher. */
export const favoriteFileStore = createServerListStore<FavoriteFile>("/api/favorites/files", "files");

export function isFavoriteFile(files: FavoriteFile[], path: string): boolean {
  return files.some((file) => file.path === path);
}

export function toggleFavoriteFile(path: string, projectRoot: string): Promise<void> {
  const files = favoriteFileStore.current();
  const others = files.filter((file) => file.path !== path);
  if (others.length < files.length) return favoriteFileStore.change({ path, favorite: false }, others);
  const entry = { path, projectRoot, favoritedAt: Date.now() };
  return favoriteFileStore.change({ ...entry, favorite: true }, [entry, ...files]);
}

/** Keeps the stars of a file or folder renamed in the Explorer. */
export function renameFavoriteFiles(from: string, to: string): Promise<void> {
  const files = favoriteFileStore.current();
  const renamed = renameFilePaths(files, from, to);
  return renamed === files ? Promise.resolve() : favoriteFileStore.change({ from, to }, renamed);
}

/** Drops the stars of a file or folder deleted in the Explorer. */
export function forgetFavoriteFiles(path: string): Promise<void> {
  const files = favoriteFileStore.current();
  const kept = removeFilePaths(files, path);
  return kept === files ? Promise.resolve() : favoriteFileStore.change({ path, favorite: false }, kept);
}

export function loadFavoriteFiles(): Promise<void> {
  return favoriteFileStore.load();
}

export function useFavoriteFiles(): FavoriteFile[] {
  return favoriteFileStore.useItems();
}
