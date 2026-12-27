import { workspaceService, standalone } from "@/lib/workspace-scope";
import { chatStorageFor } from "@/lib/chat-storage";

import type { ChatDraftImage } from "./draft-store";

export interface QueuedChatMessage {
  text: string;
  images: ChatDraftImage[];
}

export interface ChatQueue {
  items: QueuedChatMessage[];
  /** Sending the first item failed; the queue waits for Retry. */
  failed: boolean;
  /**
   * The queue was already there when the chat opened with no turn running
   * (e.g. a closed session reopened), so it waits for Retry instead of
   * sending stale messages on its own.
   */
  paused?: boolean;
}

export const EMPTY_CHAT_QUEUE: Readonly<ChatQueue> = Object.freeze({ items: [], failed: false });

export const chatQueueStoreFor = workspaceService(scope => {
  const { readChatStorage, writeChatStorage, isDeleted } = chatStorageFor(scope);
  // Recovered queues always pause, even if their session is still running.
  // The stable memory snapshot also coordinates mounted views in this page.
  const queues = new Map<string, ChatQueue>();

  const listeners = new Set<() => void>();

  function getChatQueue(key: string): ChatQueue {
    if (!queues.has(key)) {
      const saved = readChatStorage<ChatQueue>(`queue:${key}`);
      if (saved && Array.isArray(saved.items) && saved.items.length) queues.set(key, { ...saved, paused: true });
    }
    return queues.get(key) ?? EMPTY_CHAT_QUEUE;
  }

  function updateChatQueue(key: string, update: (queue: ChatQueue) => ChatQueue): void {
    if (isDeleted("queue:" + key)) return;
    const next = update(getChatQueue(key));
    if (next.items.length === 0) queues.delete(key);
    else queues.set(key, next);
    writeChatStorage(`queue:${key}`, next.items.length ? next : undefined);
    notify();
  }

  function notify(): void {
    for (const listener of listeners) listener();
  }

  /**
   * Moves the queue under `from` to `to` when `to` has none — a new chat's key
   * changes once it gets its thread/session id. A send lock held on `from` moves
   * with it; finishChatQueueSend(from, …) then completes on `to`.
   * Returns whether anything moved.
   */
  function moveChatQueue(from: string, to: string): boolean {
    if (from === to || isDeleted("queue:" + to)) return false;
    const queue = getChatQueue(from);
    if (!queue.items.length || getChatQueue(to).items.length) return false;
    queues.delete(from);
    queues.set(to, queue);
    writeChatStorage(`queue:${to}`, queue);
    writeChatStorage(`queue:${from}`, undefined);
    if (sendingKeys.delete(from)) {
      sendingKeys.add(to);
      movedSends.set(from, to);
    }
    notify();
    return true;
  }

  /**
   * Holds a queue found when a chat opens with no turn running: the messages
   * may be stale (a closed session reopened), so it waits for Retry. Skips a
   * queue that is empty, already failed, or being sent by another mounted tab.
   */
  function pauseStaleChatQueue(key: string): void {
    const queue = getChatQueue(key);
    if (!queue.items.length || queue.failed || queue.paused || sendingKeys.has(key)) return;
    updateChatQueue(key, (current) => ({ ...current, paused: true }));
  }

  function subscribeChatQueues(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  // The in-flight lock lives here, not on the ChatQueue snapshot: workspace tabs
  // can stay mounted while hidden, so more than one CodexAssistantThread instance
  // can share a draftKey. Keying the lock by queue key (instead of a per-component
  // ref) stops both instances from sending the same head item at once. Only controls subscribe
  // to lock changes. The queue snapshot stays stable.
  const sendingKeys = new Set<string>();

  // Where a send claimed on one key went after moveChatQueue(); kept only until
  // that send finishes.
  const movedSends = new Map<string, string>();

  /** Claims the send lock for `key`; returns false if another sender already holds it. */
  function claimChatQueueSend(key: string): boolean {
    if (sendingKeys.has(key)) return false;
    sendingKeys.add(key);
    notify();
    return true;
  }

  function releaseChatQueueSend(key: string): void {
    if (sendingKeys.delete(key)) notify();
  }

  /**
   * Ends a send claimed on `key` (following any moveChatQueue()): releases the
   * lock first, so the re-render the update triggers can claim the next item,
   * then applies `update`.
   */
  function finishChatQueueSend(key: string, update: (queue: ChatQueue) => ChatQueue): void {
    let target = key;
    for (let next = movedSends.get(target); next !== undefined; next = movedSends.get(target)) {
      movedSends.delete(target);
      target = next;
    }
    releaseChatQueueSend(target);
    updateChatQueue(target, update);
  }

  // Undo is valid only while the exact remaining queue is unchanged.
  // A claimed head may already be on the wire and must never be restored.
  function removeQueued(key: string, snapshot: ChatQueue, index?: number) {
    const sending = sendingKeys.has(key);
    if (getChatQueue(key) !== snapshot || (sending && index === 0)) return;
    const items = index === undefined ? snapshot.items.slice(0, sending ? 1 : 0) : snapshot.items.filter((_, i) => i !== index);
    if (items.length === snapshot.items.length) return;
    const remaining = items.length ? { ...snapshot, items } : EMPTY_CHAT_QUEUE;
    updateChatQueue(key, () => remaining);
    const expires = Date.now() + 8000;
    return { remaining, restore(running: boolean) {
      if (Date.now() >= expires || sendingKeys.has(key) !== sending || getChatQueue(key) !== remaining) return false;
      updateChatQueue(key, () => running || sending ? snapshot : { ...snapshot, paused: true });
      return true;
    } };
  }

  function forgetQueue(key: string) {
    queues.delete(key);
    notify();
  }
  return { forgetQueue, isSending: (key: string) => sendingKeys.has(key), removeQueued, getChatQueue, updateChatQueue, moveChatQueue, pauseStaleChatQueue, subscribeChatQueues, claimChatQueueSend, releaseChatQueueSend, finishChatQueueSend };
});

export const { getChatQueue, updateChatQueue, moveChatQueue, pauseStaleChatQueue, subscribeChatQueues, claimChatQueueSend, releaseChatQueueSend, finishChatQueueSend } = chatQueueStoreFor(standalone);
