"use client";

import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { workspaceService, standalone } from "@/lib/workspace-scope";
import { serverListStoreFor } from "@/hooks/server-list-store";
import type { FavoriteConversation } from "@/lib/pi-web-archive";
import type { RecentConversation } from "@/lib/recent-conversations";

type Starrable = Pick<RecentConversation, "kind" | "id" | "title" | "cwd" | "projectRoot">;

export function isFavoriteConversation(favorites: FavoriteConversation[], conversation: Pick<RecentConversation, "kind" | "id">): boolean {
  return favorites.some((favorite) => favorite.kind === conversation.kind && favorite.id === conversation.id);
}

export function useFavoriteConversations(): FavoriteConversation[] {
  const scope = useWorkspaceScope();
  const { favoriteConversationStore } = favoriteConversationsFor(scope);

  return favoriteConversationStore.useItems();
}

export const favoriteConversationsFor = workspaceService(scope => {
  const { createServerListStore } = serverListStoreFor(scope);
  /**
   * Starred Pi, Claude and Codex conversations, from the server's archive. One
   * shared copy for Recent conversations, the quick switcher and the Pi session
   * list.
   */
  const favoriteConversationStore = createServerListStore<FavoriteConversation>("/api/favorites", "favorites");

  const loadFavoriteConversations = favoriteConversationStore.load;

  function toggleFavoriteConversation(conversation: Starrable): Promise<void> {
    const favorites = favoriteConversationStore.current();
    const { kind, id } = conversation;
    const others = favorites.filter((favorite) => favorite.kind !== kind || favorite.id !== id);
    if (others.length < favorites.length) return favoriteConversationStore.change({ kind, id, favorite: false }, others);
    const entry: FavoriteConversation = { kind, id, title: conversation.title, cwd: conversation.cwd, ...(conversation.projectRoot ? { projectRoot: conversation.projectRoot } : {}), favoritedAt: Date.now() };
    return favoriteConversationStore.change({ ...entry, favorite: true }, [entry, ...favorites]);
  }

  /** Starred conversations, newest star first. */
  function favoriteConversationList(): FavoriteConversation[] {
    return favoriteConversationStore.current();
  }

  return { favoriteConversationStore, loadFavoriteConversations, toggleFavoriteConversation, favoriteConversationList };
});

export const { favoriteConversationStore, loadFavoriteConversations, toggleFavoriteConversation, favoriteConversationList } = favoriteConversationsFor(standalone);
