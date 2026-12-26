"use client";
import { chatStorageFor } from "@/lib/chat-storage";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useEffect, useSyncExternalStore } from "react";

const SERVER = { ready: false, error: "" };
export function useChatStorage() {
  const scope = useWorkspaceScope();
  const { loadChatStorage, subscribeChatStorage, chatStorageSnapshot } = chatStorageFor(scope);

  useEffect(() => { void loadChatStorage(); }, [loadChatStorage]);
  return useSyncExternalStore(subscribeChatStorage, chatStorageSnapshot, () => SERVER);
}
