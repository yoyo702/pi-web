import { MAX_ATTACHED_IMAGES } from "@/lib/image-attachments";
import { workspaceService, standalone } from "@/lib/workspace-scope";
import { chatStorageFor, retainWorkspace } from "@/lib/chat-storage";

export interface ChatDraftImage {
  data: string;
  mimeType: string;
}

export interface ChatDraft {
  value: string;
  images: ChatDraftImage[];
}

function cloneDraft(draft: ChatDraft): ChatDraft {
  return {
    value: draft.value,
    images: draft.images.map((image) => ({ ...image })),
  };
}

function isEmptyDraft(draft: ChatDraft): boolean {
  return !draft.value && draft.images.length === 0;
}

export const draftStoreFor = workspaceService(scope => {
  const { readChatStorage, writeChatStorage } = chatStorageFor(scope);
  function getDraft(key: string): ChatDraft | null {
    const draft = readChatStorage<ChatDraft>(`draft:${key}`);
    if (draft && (typeof draft.value !== "string" || !Array.isArray(draft.images))) return null;
    return draft ? cloneDraft(draft) : null;
  }

  const watchers = new Map<string, Set<(restore: boolean) => void>>();
  const sending = new Map<string, number>();
  function subscribe(key: string, watcher: (restore: boolean) => void) {
    const set = watchers.get(key) ?? new Set();
    watchers.set(key, set);
    set.add(watcher);
    return () => { set.delete(watcher); if (!set.size) watchers.delete(key); };
  }
  function notify(key: string, restore = false) {
    watchers.get(key)?.forEach(watcher => watcher(restore));
  }
  function setDraft(key: string, draft: ChatDraft): void {
    writeChatStorage("draft:" + key, isEmptyDraft(draft) ? undefined : cloneDraft(draft));
    notify(key);
  }
  function clearDraft(key: string) {
    setDraft(key, { value: "", images: [] });
  }
  /** Where a message went that is being sent while its chat gets another key. */
  const movedTo = new WeakMap<ChatDraft, string>();
  /** A new chat got its id: what was written since its first message goes along. */
  function moveDraft(from: string, to: string) {
    if (from === to) return;
    for (const item of unconfirmed(from)) movedTo.set(item, to);
    const draft = getDraft(from), there = getDraft(to);
    if (!draft) return;
    clearDraft(from);
    setDraft(to, { value: [draft.value, there?.value].filter(Boolean).join("\n\n"), images: [...draft.images, ...(there?.images ?? [])] });
    notify(to, true);
  }
  function unconfirmed(key: string) {
    return readChatStorage<ChatDraft[]>("sending:" + key) ?? [];
  }
  function combined(key: string, item: ChatDraft) {
    const current = getDraft(key);
    const images = [...item.images, ...(current?.images ?? [])];
    const limit = /^(codex|claude):/.test(key) ? 5 : MAX_ATTACHED_IMAGES;
    if (images.length > limit) return null;
    return { value: [item.value, current?.value].filter(Boolean).join("\n\n"), images };
  }
  function recover(key: string, discard = false) {
    const [first, ...rest] = unconfirmed(key);
    if (!first || sending.has(key)) return;
    if (!discard) {
      const draft = combined(key, first);
      if (!draft) return;
      setDraft(key, draft);
    }
    writeChatStorage("sending:" + key, rest.length ? rest : undefined);
    notify(key, !discard);
  }
  // Queue the recovery write before the composer clears. On a browser crash
  // the user can inspect the unconfirmed message, but it is never auto-sent.
  function beginSend(key: string, draft: ChatDraft) {
    const release = retainWorkspace(scope);
    const item = cloneDraft(draft);
    sending.set(key, (sending.get(key) ?? 0) + 1);
    const committed = writeChatStorage("sending:" + key, [...unconfirmed(key), item]);
    notify(key);
    return {
      committed,
      finish(accepted: boolean) {
        const pending = unconfirmed(key);
        const rest = pending.filter(entry => entry !== item);
        const count = sending.get(key) ?? 1;
        if (count > 1) sending.set(key, count - 1); else sending.delete(key);
        const home = movedTo.get(item) ?? key;
        if (!accepted) {
          const draft = combined(home, item);
          if (draft) setDraft(home, draft);
          else rest.push(item);
        }
        writeChatStorage("sending:" + key, rest.length ? rest : undefined);
        notify(key, !accepted);
        if (home !== key && !accepted) notify(home, true);
        release();
      },
    };
  }
  return { getDraft, setDraft, clearDraft, moveDraft, subscribe, beginSend, recover, unconfirmed, canRecover: (key: string, item: ChatDraft) => !!combined(key, item), isSending: (key: string) => sending.has(key) };
});

export const { getDraft, setDraft, clearDraft } = draftStoreFor(standalone);
