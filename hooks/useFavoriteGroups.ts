"use client";

import { workspaceService, standalone } from "@/lib/workspace-scope";
import { favoriteConversationsFor } from "@/hooks/useFavoriteConversations";
import { favoriteProjectsFor } from "@/hooks/useFavoriteProjects";
import { favoriteFilesFor } from "@/hooks/useFavoriteFiles";
import type { FavoriteConversation, FavoriteFile, FavoriteProject, FavoriteTarget } from "@/lib/pi-web-archive";
import { favoriteGroupNames, normalizeFavoriteGroup } from "@/lib/favorite-groups";
import { useFavoriteConversations } from "./useFavoriteConversations";
import { useFavoriteFiles } from "./useFavoriteFiles";
import { useFavoriteProjects } from "./useFavoriteProjects";

export type { FavoriteTarget };

type Grouped = { group?: string };

function regroup<T extends Grouped>(items: T[], matches: (item: T) => boolean, group: string | undefined): T[] {
  return items.map((item) => {
    if (!matches(item)) return item;
    const next = { ...item };
    if (group) next.group = group;
    else delete next.group;
    return next;
  });
}

const none = () => false;

/** Every group name in use across starred conversations, projects and files. */
export function useFavoriteGroupNames(): string[] {
  return favoriteGroupNames(useFavoriteConversations(), useFavoriteProjects(), useFavoriteFiles());
}

export const favoriteGroupsFor = workspaceService(scope => {
  const { favoriteConversationStore } = favoriteConversationsFor(scope);
  const { favoriteProjectStore } = favoriteProjectsFor(scope);
  const { favoriteFileStore } = favoriteFilesFor(scope);
  const { fetch } = scope;
  /** Applies a group change to every favorite list at once, then takes the server's lists (or reloads them on failure). */
  async function change(body: Record<string, unknown>, matches: { conversation: (item: FavoriteConversation) => boolean; project: (item: FavoriteProject) => boolean; file: (item: FavoriteFile) => boolean }, group: string | undefined): Promise<void> {
    const ids = [favoriteConversationStore.begin(), favoriteProjectStore.begin(), favoriteFileStore.begin()] as const;
    favoriteConversationStore.set(regroup(favoriteConversationStore.current(), matches.conversation, group), ids[0]);
    favoriteProjectStore.set(regroup(favoriteProjectStore.current(), matches.project, group), ids[1]);
    favoriteFileStore.set(regroup(favoriteFileStore.current(), matches.file, group), ids[2]);
    try {
      const response = await fetch("/api/favorites/groups", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json() as { favorites?: FavoriteConversation[]; projects?: FavoriteProject[]; files?: FavoriteFile[] };
      favoriteConversationStore.set(data.favorites ?? [], ids[0]);
      favoriteProjectStore.set(data.projects ?? [], ids[1]);
      favoriteFileStore.set(data.files ?? [], ids[2]);
    } catch {
      await Promise.all([favoriteConversationStore.refresh(), favoriteProjectStore.refresh(), favoriteFileStore.refresh()]);
    }
  }

  /** Puts a starred conversation, project or file in a group (null for none). */
  function setFavoriteGroup(target: FavoriteTarget, name: string | null): Promise<void> {
    const group = normalizeFavoriteGroup(name);
    return change({ target, group: group ?? null }, {
      conversation: target.type === "conversation" ? (item) => item.kind === target.kind && item.id === target.id : none,
      project: target.type === "project" ? (item) => item.path === target.path : none,
      file: target.type === "file" ? (item) => item.path === target.path : none,
    }, group);
  }

  /** Renames a group everywhere (merging into one of the same name); null ungroups its items. */
  function renameFavoriteGroup(from: string, name: string | null): Promise<void> {
    const group = normalizeFavoriteGroup(name);
    const inGroup = (item: Grouped) => item.group === from;
    return change({ from, to: group ?? null }, { conversation: inGroup, project: inGroup, file: inGroup }, group);
  }

  return { setFavoriteGroup, renameFavoriteGroup };
});

export const { setFavoriteGroup, renameFavoriteGroup } = favoriteGroupsFor(standalone);
