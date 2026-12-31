import type { HubRecent } from "@/lib/hub-shell";
import type { RailActivityState } from "@/lib/rail-activity";

export type HubRow = Omit<HubRecent, "machineId"> & { botTask?: true; stopToken?: string; eventId?: string; editFiles?: string[]; replyId?: string; state?: RailActivityState; snippet?: string; elapsedMs?: number; matches?: number };
export type OfflineMessage = { role: "user" | "assistant"; text: string };
export type HubRead = { type: "tasks" } | { type: "search"; query: string }
  | { type: "preview"; workflowResult?: "completed" | "failed"; kind: HubRecent["kind"]; id: string; cwd: string };
export interface HubReadResult {
  rows: HubRow[];
  history?: HubRow[];
  truncated?: boolean;
  messages?: OfflineMessage[];
}

export function isHubRow(row: HubRow): boolean {
  return !!row && ["pi", "claude", "codex", "terminal"].includes(row.kind)
    && [row.id, row.cwd, row.projectRoot].every(value => typeof value === "string" && !!value && value.length <= 4096)
    && typeof row.title === "string" && row.title.length <= 4000 && Number.isFinite(row.updatedAt) && Math.abs(row.updatedAt) <= 8.64e15
    && (row.stopToken === undefined || (typeof row.stopToken === "string" && row.stopToken.length <= 256))
    && (row.eventId === undefined || (typeof row.eventId === "string" && row.eventId.length <= 128))
    && (row.editFiles === undefined || (Array.isArray(row.editFiles) && row.editFiles.length <= 12 && row.editFiles.every(file => typeof file === "string" && file.length <= 100)))
    && (row.replyId === undefined || (row.kind === "pi" && typeof row.replyId === "string" && row.replyId.length <= 128))
    && (row.elapsedMs === undefined || (Number.isSafeInteger(row.elapsedMs) && row.elapsedMs >= 0))
    && (row.matches === undefined || Number.isSafeInteger(row.matches))
    && (row.snippet === undefined || typeof row.snippet === "string")
    && (row.state === undefined || ["working", "approval", "failed", "completed"].includes(row.state));
}

export function isOfflineMessage(item: OfflineMessage) {
  return item && (item.role === "user" || item.role === "assistant") && typeof item.text === "string";
}
