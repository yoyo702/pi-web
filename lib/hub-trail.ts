// The chats this browser was in last, across all machines, for going back and forth between them on a phone.
// As when switching apps: the one left last comes first, but while the user is still swiping the order stays,
// so that a second swipe goes on and one the other way comes back.
import { isHubRow } from "@/lib/hub-reader";
import { chatKey } from "@/lib/hub-saved";
import type { HubRecent } from "@/lib/hub-shell";

export const TRAIL_KEY = "pi-web-hub:trail:v1";
const LIMIT = 12;
/** So long after a swipe the chat it led to counts as chosen. */
const SETTLE_MS = 5000;

export interface Trail { list: HubRecent[]; /** Key of the chat on screen; null in one that has no id yet. */ current: string | null; swipedAt: number }
export type Direction = "older" | "newer";

const isSwiping = (trail: Trail, now: number) => now - trail.swipedAt < SETTLE_MS;
const toFront = (list: HubRecent[], key: string | null) => [...list.filter((chat) => chatKey(chat) === key), ...list.filter((chat) => chatKey(chat) !== key)];

/** A chat is on screen; null for one without an id. */
export function visitChat(trail: Trail, chat: HubRecent | null, now: number): Trail {
  // The one before was chosen, also when a swipe had led to it.
  const list = isSwiping(trail, now) ? trail.list : toFront(trail.list, trail.current);
  if (!chat) return { ...trail, list, current: null };
  const current = chatKey(chat), known = list.some((item) => chatKey(item) === current);
  const next = known ? list.map((item) => chatKey(item) === current ? chat : item) : [chat, ...list];
  return { ...trail, current, list: (known && isSwiping(trail, now) ? next : toFront(next, current)).slice(0, LIMIT) };
}

/** Where a swipe leads, and the trail once it did; null at either end. */
export function stepTrail(trail: Trail, direction: Direction, isOpenable: (chat: HubRecent) => boolean, now: number): { chat: HubRecent; trail: Trail } | null {
  const list = isSwiping(trail, now) ? trail.list : toFront(trail.list, trail.current);
  const shown = list.filter((chat) => chatKey(chat) === trail.current || isOpenable(chat));
  const at = shown.findIndex((chat) => chatKey(chat) === trail.current);
  const chat = shown[direction === "older" ? at + 1 : at - 1];
  return chat ? { chat, trail: { list, current: chatKey(chat), swipedAt: now } } : null;
}

export function readTrail(): Trail {
  let list: HubRecent[] = [];
  try {
    const saved = JSON.parse(localStorage.getItem(TRAIL_KEY) ?? "[]");
    if (Array.isArray(saved)) list = saved.filter((chat) => isHubRow(chat) && typeof chat.machineId === "string").slice(0, LIMIT);
  } catch { /* Storage can be unavailable. */ }
  return { list, current: null, swipedAt: 0 };
}
export function saveTrail({ list }: Trail): void {
  try { localStorage.setItem(TRAIL_KEY, JSON.stringify(list)); } catch { /* It lasts for this page. */ }
}
