import { chatStorageFor } from "./chat-storage";
import { chatQueueStoreFor } from "./chat-queue-store";
import { favoriteConversationsFor } from "@/hooks/useFavoriteConversations";
import type { WorkspaceScope } from "./workspace-scope";
import { savedChats, writeSaved } from "./hub-saved";
import { sessionSnapshotCacheFor } from "./session-snapshot-cache";

// Called only after a confirmed deletion, never for an archive or a network error.
export async function forgetConversation(
  scope: WorkspaceScope,
  kind: "pi" | "codex" | "claude",
  id: string,
  cwd: string,
) {
  const machine = scope.workspaceMachine();
  const draft = kind === "pi" ? id : kind + ":" + id;
  const { workspaceStorage } = scope;
  let ok = true;
  const pending = chatStorageFor(scope).forgetUnsent(draft).catch(() => { ok = false; });
  chatQueueStoreFor(scope).forgetQueue(draft);
  try {
    workspaceStorage.removeItem("pi-web:stash:v1:" + draft);
    workspaceStorage.removeItem("history:side:" + draft);
    if (!machine) workspaceStorage.removeItem("review-v1:" + draft);
  } catch { ok = false; }
  if (machine)
    try {
      const rows = savedChats();
      const remaining = rows.filter((row) => row.machineId !== machine || row.kind !== kind || row.id !== id);
      if (remaining.length !== rows.length) writeSaved(remaining);
    } catch {
      ok = false;
    }
  try {
    const key = "pi-web:saved-messages:v1:" + cwd;
    const raw = workspaceStorage.getItem(key);
    if (raw) {
      const rows = JSON.parse(raw);
      const keep = rows.filter((r: { conversation?: string }) => r.conversation !== draft);
      if (keep.length !== rows.length) {
        if (keep.length) workspaceStorage.setItem(key, JSON.stringify(keep));
        else workspaceStorage.removeItem(key);
      }
    }
  } catch {
    ok = false;
  }
  if (kind === "pi")
    try {
      await sessionSnapshotCacheFor(scope).forgetSessionSnapshot(id);
    } catch {
      ok = false;
    }
  try {
    const { favoriteConversationStore: store } = favoriteConversationsFor(scope);
    const rows = store.current();
    const remaining = rows.filter((row) => row.kind !== kind || row.id !== id);
    if (remaining.length !== rows.length) await store.change({ kind, id, favorite: false }, remaining);
  } catch {
    ok = false;
  }
  await pending;
  return ok;
}
