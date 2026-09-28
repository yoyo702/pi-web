"use client";
import { useEffect, useSyncExternalStore } from "react";
import { chatStorageSnapshot, loadChatStorage, subscribeChatStorage } from "@/lib/chat-storage";
const SERVER = { ready: false, error: "" };
export function useChatStorage() {
  useEffect(() => { void loadChatStorage(); }, []);
  return useSyncExternalStore(subscribeChatStorage, chatStorageSnapshot, () => SERVER);
}
