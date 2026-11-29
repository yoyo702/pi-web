import { mergeRecordedChanges, MAX_TURN_PATCH_BYTES, type RecordedFileChange, type TurnFileChange } from "../turn-changes";
import type { CodexConversationItem } from "./codex-conversation";
import { claudeToolDiff } from "./claude-conversation";

const recordedItems = new WeakMap<CodexConversationItem, { toolCallId: string; change: RecordedFileChange }[]>();
function editsForItem(item: CodexConversationItem): { toolCallId: string; change: RecordedFileChange }[] {
  if (item.kind === "fileChange") return item.done && !item.isError ? (item.changes ?? []).map((change) => ({ toolCallId: item.id, change })) : [];
  if (item.kind !== "toolCall" || !item.resultConfirmed || item.isError || !["Edit", "MultiEdit", "Write"].includes(item.toolName)) return [];
  const path = item.input.file_path;
  if (typeof path !== "string") return [];
  if (item.recordedChange) return [{ toolCallId: item.id, change: item.recordedChange }];
  // Legacy Edit inputs describe a fragment. They do not establish actual line positions/counts.
  const patch = item.toolName !== "Write" ? claudeToolDiff(item.toolName, item.input) : undefined;
  return [{ toolCallId: item.id, change: { version: 1, path, kind: item.toolName === "Write" ? "written" : "modified", ...(patch && patch.length <= MAX_TURN_PATCH_BYTES && !patch.includes("… (truncated)") ? { patch, fragment: true } : { unavailable: patch ? "large-file" : "not-recorded" }) } }];
}
function recordedEdits(items: CodexConversationItem[], cwd: string) {
  return mergeRecordedChanges(items.flatMap((item) => {
    if (!recordedItems.has(item)) recordedItems.set(item, editsForItem(item));
    return recordedItems.get(item)!;
  }), cwd);
}

/** Full loaded turns only. Never present the still-running last turn as a completed summary. */
export function agentTurnSummaries(items: CodexConversationItem[], cwd: string, running = false): Map<string, TurnFileChange[]> {
  const summaries = new Map<string, TurnFileChange[]>();
  let turn: CodexConversationItem[] | null = null;
  let turnId: string | undefined;
  const finish = () => {
    if (!turn) return;
    const reply = [...turn].reverse().find((item) => item.kind === "message" && item.role === "assistant" && !item.streaming && item.text.trim());
    if (!reply) return;
    const files = recordedEdits(turn, cwd);
    if (files.length) summaries.set(reply.id, files);
  };
  for (const item of items) {
    if (item.kind === "message" && item.role === "user") {
      // Codex steering can insert another user message inside the same native turn.
      if (!turn || !item.turnId || item.turnId !== turnId) { finish(); turn = []; turnId = item.turnId; }
    }
    if (item.kind === "notice" && item.text === "Conversation compacted") { turn = null; turnId = undefined; }
    if (turn) turn.push(item);
  }
  if (!running) finish();
  return summaries;
}
