import { readChatStorage, writeChatStorage } from "./chat-storage";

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

export function getDraft(key: string): ChatDraft | null {
  const draft = readChatStorage<ChatDraft>(`draft:${key}`);
  if (draft && (typeof draft.value !== "string" || !Array.isArray(draft.images))) return null;
  return draft ? cloneDraft(draft) : null;
}

export function setDraft(key: string, draft: ChatDraft): void {
  if (isEmptyDraft(draft)) {
    writeChatStorage(`draft:${key}`, undefined);
    return;
  }
  writeChatStorage(`draft:${key}`, cloneDraft(draft));
}

export function clearDraft(key: string): void {
  writeChatStorage(`draft:${key}`, undefined);
}
