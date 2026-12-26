"use client";

import { favoriteConversationsFor } from "@/hooks/useFavoriteConversations";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import type { CSSProperties } from "react";
import { Star } from "lucide-react";

import type { RecentConversation } from "@/lib/recent-conversations";

export const FAVORITE_COLOR = "#eab308";

/** Stars or unstars a conversation; starred ones list under Favorites in Recent conversations and the quick switcher. */
export function FavoriteButton({ conversation, starred, size = 12, style }: { conversation: Pick<RecentConversation, "kind" | "id" | "title" | "cwd" | "projectRoot">; starred: boolean; size?: number; style?: CSSProperties }) {
  const scope = useWorkspaceScope();
  const { toggleFavoriteConversation } = favoriteConversationsFor(scope);

  return <button type="button" aria-pressed={starred} aria-label={`${starred ? "Remove" : "Add"} ${conversation.title} ${starred ? "from" : "to"} favorites`} title={starred ? "Remove from favorites" : "Add to favorites"} onClick={(event) => { event.stopPropagation(); void toggleFavoriteConversation(conversation); }} style={{ flexShrink: 0, display: "grid", placeItems: "center", width: 28, height: 28, border: 0, borderRadius: 5, background: "transparent", cursor: "pointer", ...style, color: starred ? FAVORITE_COLOR : "var(--text-dim)" }}>
    <Star size={size} aria-hidden="true" fill={starred ? "currentColor" : "none"} />
  </button>;
}

