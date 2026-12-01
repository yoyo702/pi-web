import type { AgentMessage, AssistantMessage, ToolResultMessage } from "./types";
import { parseUnifiedPatch } from "./patch";

export const MAX_TURN_PATCH_BYTES = 128 * 1024;
export interface RecordedFileChange {
  version: 1;
  path: string;
  kind: "added" | "modified" | "written" | "deleted" | "renamed";
  oldPath?: string;
  /** Saved replacement strings, without complete file context or real line positions. */
  fragment?: boolean;
  patch?: string;
  unchanged?: boolean;
  checkpointId?: string;
  unavailable?: "large-file" | "binary-file" | "not-recorded";
}
export interface TurnFileEdit {
  toolCallId: string;
  patch?: string;
  unavailable?: RecordedFileChange["unavailable"];
  fragment?: boolean;
  checkpointId?: string;
}
export interface TurnFileChange {
  path: string;
  kind: RecordedFileChange["kind"];
  additions: number | null;
  deletions: number | null;
  edits: TurnFileEdit[];
  oldPath?: string;
}

export type TurnChangesProvider = "pi" | "codex" | "claude";
export interface TurnChangesTarget { sessionId: string; replyEntryId: string; filePath: string; provider?: TurnChangesProvider; cwd?: string }
const changeCounts = new WeakMap<RecordedFileChange, { additions: number; deletions: number } | null>();

/** Shared aggregation of saved operations, counting repeated edits cumulatively. */
export function mergeRecordedChanges(changes: { toolCallId: string; change: RecordedFileChange }[], cwd: string): TurnFileChange[] {
  const files = new Map<string, TurnFileChange>();
  const seen = new Set<string>();
  for (const { toolCallId, change } of changes) {
    if (change.unchanged) continue;
    const path = turnChangePath(change.path, cwd);
    const key = `${toolCallId}\0${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const patch = change.patch !== undefined && change.patch.length <= MAX_TURN_PATCH_BYTES ? change.patch : undefined;
    if (!changeCounts.has(change)) changeCounts.set(change, change.fragment ? null : patch === "" && (change.kind === "added" || change.kind === "deleted") ? { additions: 0, deletions: 0 } : patch ? patchLineCounts(patch) : null);
    const counts = changeCounts.get(change);
    const file = files.get(path) ?? { path, kind: change.kind, additions: 0, deletions: 0, edits: [], ...(change.oldPath ? { oldPath: turnChangePath(change.oldPath, cwd) } : {}) };
    file.additions = counts && file.additions !== null ? file.additions + counts.additions : null;
    file.deletions = counts && file.deletions !== null ? file.deletions + counts.deletions : null;
    file.edits.push({ toolCallId, patch, ...(change.checkpointId ? { checkpointId: change.checkpointId } : {}), ...(change.fragment ? { fragment: true } : {}), ...(patch === undefined ? { unavailable: change.unavailable ?? "not-recorded" } : {}) });
    files.set(path, file);
  }
  return [...files.values()];
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** Normalize spellings within a workspace without consulting or reading its files. */
export function turnChangePath(path: string, cwd: string): string {
  if (path.startsWith("~")) return path; // No browser-side guess at the server's home directory.
  const joined = path.startsWith("/") ? path : `${cwd}/${path}`;
  const parts: string[] = [];
  for (const part of joined.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop(); else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/** Count hunk lines, not +/- inside file headers or unchanged content. */
export function patchLineCounts(patch: string): { additions: number; deletions: number } | null {
  const files = parseUnifiedPatch(patch);
  if (!files?.length) return null;
  let additions = 0, deletions = 0;
  for (const file of files) for (const row of file.rows) {
    if (row.type !== "line") continue;
    if (row.left.type === "removed") deletions++;
    if (row.right.type === "added") additions++;
  }
  return { additions, deletions };
}

function changeFromResult(result: ToolResultMessage, path: string, toolName: string): RecordedFileChange | null {
  if (result.isError) return null;
  const details = record(result.details) ? result.details : {};
  const saved = details.piWebChange;
  if (record(saved) && saved.version === 1 && typeof saved.path === "string" && (saved.kind === "added" || saved.kind === "modified")) {
    if (saved.unchanged === true) return null;
    const patch = typeof saved.patch === "string" && saved.patch.length <= MAX_TURN_PATCH_BYTES ? saved.patch : undefined;
    const unavailable = saved.unavailable === "large-file" || saved.unavailable === "binary-file" ? saved.unavailable : "not-recorded";
    return { version: 1, path: saved.path, kind: saved.kind, ...(typeof saved.checkpointId === "string" && /^[a-f0-9-]{36}$/.test(saved.checkpointId) ? { checkpointId: saved.checkpointId } : {}), ...(patch !== undefined ? { patch } : { unavailable }) };
  }
  const patch = typeof details.patch === "string" && details.patch.length <= MAX_TURN_PATCH_BYTES ? details.patch : undefined;
  return { version: 1, path, kind: toolName === "write" ? "written" : "modified", ...(patch ? { patch } : { unavailable: typeof details.patch === "string" ? "large-file" : "not-recorded" }) };
}

/** Successful, explicitly paired edit/write results only. Never reads today's Git state. */
export function collectTurnChanges(messages: readonly AgentMessage[], cwd: string): TurnFileChange[] {
  const calls = new Map<string, { name: string; path: string }>();
  const files = new Map<string, TurnFileChange>();
  const seen = new Set<string>();
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const block of Array.isArray((message as AssistantMessage).content) ? (message as AssistantMessage).content : []) {
        if (block.type !== "toolCall" || (block.toolName !== "edit" && block.toolName !== "write") || typeof block.input.path !== "string") continue;
        calls.set(block.toolCallId, { name: block.toolName, path: block.input.path });
      }
    } else if (message.role === "toolResult") {
      const call = calls.get(message.toolCallId);
      if (!call || seen.has(message.toolCallId)) continue;
      seen.add(message.toolCallId);
      const change = changeFromResult(message, call.path, call.name);
      if (!change) continue;
      const path = turnChangePath(change.path, cwd);
      const counts = change.patch === "" && change.kind === "added" ? { additions: 0, deletions: 0 } : change.patch ? patchLineCounts(change.patch) : null;
      let file = files.get(path);
      if (!file) {
        file = { path, kind: change.kind, additions: 0, deletions: 0, edits: [] };
        files.set(path, file);
      }
      file.additions = counts && file.additions !== null ? file.additions + counts.additions : null;
      file.deletions = counts && file.deletions !== null ? file.deletions + counts.deletions : null;
      file.edits.push({ toolCallId: message.toolCallId, patch: change.patch, unavailable: change.unavailable, ...(change.checkpointId ? { checkpointId: change.checkpointId } : {}) });
    }
  }
  return [...files.values()];
}
