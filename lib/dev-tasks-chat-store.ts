"use client";

import { useSyncExternalStore } from "react";
import type { DevTaskList } from "@/lib/dev-tasks-types";

/**
 * The dev-tasks list last read for one Pi chat (cwd + session). DevTaskCard owns the single
 * list poller and publishes here; the task dock above the composer only subscribes, so a chat
 * still has exactly one list read in flight. Entries are dropped when the card unmounts.
 */
const lists = new Map<string, DevTaskList>();
const listeners = new Set<() => void>();

export const devTaskChatKey = (cwd: string, sessionId: string | null | undefined) => (cwd && sessionId ? `${cwd}\n${sessionId}` : "");

export function publishDevTaskChatList(key: string, list: DevTaskList | null): void {
  if (!key) return;
  if (list) lists.set(key, list); else if (!lists.delete(key)) return;
  for (const listener of listeners) listener();
}

/** Drops `key` only while it still holds `owned`: a newer publisher for the same chat keeps its list. */
export function releaseDevTaskChatList(key: string, owned: DevTaskList | null): void {
  if (!key || !owned || lists.get(key) !== owned) return;
  lists.delete(key);
  for (const listener of listeners) listener();
}

/** The list currently published for `key` (non-reactive read). */
export const getDevTaskChatList = (key: string): DevTaskList | null => (key ? lists.get(key) ?? null : null);

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export function useDevTaskChatList(key: string): DevTaskList | null {
  return useSyncExternalStore(subscribe, () => (key ? lists.get(key) ?? null : null), () => null);
}
