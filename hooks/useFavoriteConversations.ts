"use client";

import type { FavoriteConversation } from "@/lib/pi-web-archive";
import type { RecentConversation } from "@/lib/recent-conversations";
import { createServerListStore } from "./server-list-store";

/**
 * Starred Pi, Claude and Codex conversations, from the server's archive. One
 * shared copy for Recent conversations, the quick switcher and the Pi session
 * list.
 */
export const favoriteConversationStore = createServerListStore<FavoriteConversation>("/api/favorites", "favorites");

export const loadFavoriteConversations = favoriteConversationStore.load;

type Starrable = Pick<RecentConversation, "kind" | "id" | "title" | "cwd" | "projectRoot">;

export function isFavoriteConversation(favorites: FavoriteConversation[], conversation: Pick<RecentConversation, "kind" | "id">): boolean {
  return favorites.some((favorite) => favorite.kind === conversation.kind && favorite.id === conversation.id);
}

export function toggleFavoriteConversation(conversation: Starrable): Promise<void> {
  const favorites = favoriteConversationStore.current();
  const { kind, id } = conversation;
  const others = favorites.filter((favorite) => favorite.kind !== kind || favorite.id !== id);
  if (others.length < favorites.length) return favoriteConversationStore.change({ kind, id, favorite: false }, others);
  const entry: FavoriteConversation = { kind, id, title: conversation.title, cwd: conversation.cwd, ...(conversation.projectRoot ? { projectRoot: conversation.projectRoot } : {}), favoritedAt: Date.now() };
  return favoriteConversationStore.change({ ...entry, favorite: true }, [entry, ...favorites]);
}

/** Starred conversations, newest star first. */
export function favoriteConversationList(): FavoriteConversation[] {
  return favoriteConversationStore.current();
}

export function useFavoriteConversations(): FavoriteConversation[] {
  return favoriteConversationStore.useItems();
}
