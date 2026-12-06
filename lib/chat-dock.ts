import type { ComponentType, ReactNode } from "react";
import type { WorkspaceActions } from "@/components/workspace/WorkspaceActions";

/**
 * The chat dock: a slim icon row directly above a chat composer. Each feature module contributes
 * one item — its main entry — whose icon opens a popover menu with that module's actions.
 * The one explicit list is lib/chat-dock-items.ts (no side-effect registration, so HMR and
 * bundling never duplicate or drop items).
 */
export type ChatDockEngine = "pi" | "claude" | "codex";

export interface ChatDockContext {
  /** The chat's project folder (never empty: the dock is not mounted without one). */
  cwd: string;
  /** The chat's session; null for a new chat whose first message creates it. */
  sessionId: string | null;
  engine: ChatDockEngine;
  isMobile: boolean;
  actions: WorkspaceActions;
  /**
   * Shows one short line under the dock row (verbatim, selectable, dismissible), e.g. a server
   * refusal after the menu has closed; null clears it. Cleared when the chat changes.
   */
  notify(message: string | null): void;
}

export interface ChatDockItem {
  /** Unique across every item, e.g. `task`. */
  id: string;
  /** Order inside its group; a group is placed by its lowest order. */
  order: number;
  /** Items of one group sit together; separators are drawn between groups. */
  group?: string;
  engines: ChatDockEngine[];
  /** The dock icon (lucide, ~16px). */
  icon: ReactNode;
  /** Tooltip, aria-label and menu name. */
  label: string;
  /**
   * A React hook called on every render of the item's dock button: a count shown as a badge when
   * above 0. It must read shared data (e.g. a store another component already polls), never poll.
   */
  useBadge?: (ctx: ChatDockContext) => number | null;
  /** data-testid of the icon; its menu gets `${testId}-menu`. Defaults to `chat-dock-${id}`. */
  testId?: string;
  /** The popover's content, mounted only while it is open. `close()` returns focus to the icon. */
  Menu: ComponentType<{ ctx: ChatDockContext; close(): void }>;
}

/**
 * The items for `engine`: groups ordered by their lowest `order` (ties keep list order), items by
 * `order` inside a group (stable). A duplicate id throws outside production; production keeps the
 * first one and logs the rest.
 */
export function chatDockItems(items: readonly ChatDockItem[], engine: ChatDockEngine): ChatDockItem[] {
  const seen = new Set<string>();
  const unique: ChatDockItem[] = [];
  for (const item of items) {
    if (seen.has(item.id)) {
      const message = `Duplicate chat dock item id "${item.id}"`;
      if (process.env.NODE_ENV !== "production") throw new Error(message);
      console.error(message);
      continue;
    }
    seen.add(item.id);
    unique.push(item);
  }
  const forEngine = unique.filter((item) => item.engines.includes(engine));
  const groupKey = (item: ChatDockItem) => item.group ?? `\u0000${item.id}`;
  const rank = new Map<string, { order: number; first: number }>();
  forEngine.forEach((item, index) => {
    const key = groupKey(item);
    const current = rank.get(key);
    rank.set(key, { order: Math.min(current?.order ?? Infinity, item.order), first: current?.first ?? index });
  });
  return forEngine
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const ga = rank.get(groupKey(a.item))!, gb = rank.get(groupKey(b.item))!;
      if (ga !== gb) return (ga.order - gb.order) || (ga.first - gb.first);
      return (a.item.order - b.item.order) || (a.index - b.index);
    })
    .map(({ item }) => item);
}

/** Roving focus between dock icons: the index Left/Right (wrapping), Home or End moves to; unchanged for other keys. */
export function nextDockIndex(current: number, key: string, count: number): number {
  if (count <= 0) return -1;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  if (key === "ArrowRight") return (current + 1) % count;
  if (key === "ArrowLeft") return (current - 1 + count) % count;
  return current;
}

/**
 * Left edge of a popover/tooltip of `width` for the icon at `icon`: left-aligned to the icon, flipped
 * to the icon's right edge when it would pass `bounds.right`, then clamped inside `bounds`
 * (the left bound wins when the popover is wider than the bounds).
 */
export function dockMenuLeft(icon: { left: number; right: number }, width: number, bounds: { left: number; right: number }): number {
  const left = icon.left + width > bounds.right ? icon.right - width : icon.left;
  return Math.max(bounds.left, Math.min(left, bounds.right - width));
}
