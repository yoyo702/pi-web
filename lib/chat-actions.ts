import type { BotEngine } from "@/lib/bot-types";
import { forgetConversation } from "@/lib/forget-conversation";
import type { WorkspaceScope } from "@/lib/workspace-scope";

export type ChatAction = "rename" | "archive" | "unarchive" | "delete";

/**
 * Renames, puts away, brings back or deletes a chat of any agent; every list of chats does it through here.
 * Each agent keeps its own names and marks. Resolves to a warning when a deleted chat left copies in this browser.
 */
export async function changeChat(scope: WorkspaceScope, { engine, id, cwd }: { engine: BotEngine; id: string; cwd: string }, action: ChatAction, name?: string): Promise<string | null> {
  const headers = { "Content-Type": "application/json" };
  const response = engine === "pi"
    ? await scope.fetch(`/api/sessions/${encodeURIComponent(id)}`, action === "delete" ? { method: "DELETE" }
      : { method: "PATCH", headers, body: JSON.stringify(action === "rename" ? { name } : { archived: action === "archive" }) })
    : await scope.fetch(`/api/${engine}/sessions/${encodeURIComponent(id)}/${action}`, { method: "POST", headers, body: JSON.stringify({ cwd, ...(action === "rename" && { name }) }) });
  if (!response.ok) {
    const { error } = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(error || `Unable to ${action} session (HTTP ${response.status})`);
  }
  return action === "delete" && !await forgetConversation(scope, engine, id, cwd) ? "Session deleted. Some browser copies could not be cleared." : null;
}
