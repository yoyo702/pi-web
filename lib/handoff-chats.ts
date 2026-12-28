import { workspaceService } from "./workspace-scope";

const KEY = "tianforge:handoff-chats", MAX = 100;

/**
 * Where jobs came from that were handed to a Bot in a chat without an id yet: the key of its draft, and the id
 * of the chat once it has one. The server only knows the folder of such a chat, which every new one shares.
 */
export const handoffChatsFor = workspaceService(({ workspaceStorage }) => {
  let chats: Readonly<Record<string, string>> | null = null;
  const listeners = new Set<() => void>();
  const current = (): Readonly<Record<string, string>> => {
    if (chats) return chats;
    try {
      const saved: unknown = JSON.parse(workspaceStorage.getItem(KEY) ?? "{}");
      chats = saved && typeof saved === "object" ? saved as Record<string, string> : {};
    } catch { chats = {}; }
    return chats;
  };
  const save = (next: [string, string][]) => {
    chats = Object.fromEntries(next.slice(-MAX));
    try { workspaceStorage.setItem(KEY, JSON.stringify(chats)); } catch { /* Known until the page is left. */ }
    for (const listener of listeners) listener();
  };
  return {
    current,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    note(jobId: string, chat: string) { save([...Object.entries(current()).filter(([id]) => id !== jobId), [jobId, chat]]); },
    /** The chat got its id: its jobs go with it, and the next new chat starts without them. */
    move(from: string, to: string) { if (Object.values(current()).includes(from)) save(Object.entries(current()).map(([id, chat]) => [id, chat === from ? to : chat])); },
  };
});
