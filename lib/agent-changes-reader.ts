import { statSync } from "node:fs";
import { agentTurnSummaries } from "./agents/turn-changes";
import { reduceCodexEvent } from "./agents/codex-conversation";
import { claudeConversationItems, type ClaudeRecord } from "./agents/claude-conversation";
import type { TurnFileChange } from "./turn-changes";

type NativeItem = NonNullable<NonNullable<Parameters<typeof reduceCodexEvent>[1]["params"]>["item"]>;
export type RecordedCodexThread = { cwd?: string; turns?: { id?: string; status?: string; items?: NativeItem[] }[] };

/** Reads native recorded file changes, never Git or a running thread's current diff. */
export function codexTurnChanges(thread: RecordedCodexThread, entryId: string, cwd: string) {
  const turn = thread.turns?.find((turn) => turn.items?.some((item) => item.type === "agentMessage" && item.id === entryId));
  if (!turn || turn.status === "inProgress") return null;
  const items = (turn.items ?? []).reduce((items, item) => reduceCodexEvent(items, { method: "item/completed", params: { item, turnId: turn.id } }), [] as ReturnType<typeof reduceCodexEvent>);
  return agentTurnSummaries(items, cwd).get(entryId) ?? null;
}

type ClaudeHistory = { records: ClaudeRecord[]; cursor: string | null };
/** Page saved Claude history until the selected reply and its user prompt are both available. */
export function claudeTurnChanges(readPage: (before?: string) => ClaudeHistory, fileSize: number, entryId: string, cwd: string): TurnFileChange[] | null {
  let records: ClaudeRecord[] = [];
  let before: string | undefined;
  for (let page = 0; page < 32; page++) {
    const result = readPage(before);
    records = [...result.records, ...records];
    const files = agentTurnSummaries(claudeConversationItems(records), cwd).get(entryId);
    if (files) return files;
    if (!result.cursor || result.cursor === before || fileSize - Number(result.cursor) > 16 * 1024 * 1024) return null;
    before = result.cursor;
  }
  return null;
}

// CJS catalogs use the existing authorized session locations; no chat runtime is imported.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const claude = require("../server/agents/claude-sessions.cjs") as { sessionFile(id: string, cwd: string): string | null; readHistory(id: string, cwd: string, options?: { before?: string }): ClaudeHistory };

export function readClaudeTurnChanges(id: string, cwd: string, entryId: string) {
  const file = claude.sessionFile(id, cwd);
  if (!file) return null;
  return claudeTurnChanges((before) => claude.readHistory(id, cwd, { before }), statSync(file).size, entryId, cwd);
}
