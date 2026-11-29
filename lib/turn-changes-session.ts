import type { AgentMessage, SessionEntry } from "./types";
import { normalizeToolCalls } from "./normalize";
import { collectTurnChanges } from "./turn-changes";

/** Follow only the selected reply's parent chain, never adjacent entries of another branch. */
export function readTurnChanges(entries: readonly SessionEntry[], replyEntryId: string, cwd: string) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  let entry = byId.get(replyEntryId);
  if (!entry || entry.type !== "message" || entry.message.role !== "assistant") return null;
  const messages: AgentMessage[] = [];
  const seen = new Set<string>();
  while (entry && seen.size < 2000) {
    if (seen.has(entry.id)) return null;
    seen.add(entry.id);
    if (entry.type === "compaction") return null;
    if (entry.type === "message") {
      messages.push(normalizeToolCalls(entry.message));
      if (entry.message.role === "user") return collectTurnChanges(messages.reverse(), cwd);
    }
    entry = entry.parentId ? byId.get(entry.parentId) : undefined;
  }
  return null;
}
