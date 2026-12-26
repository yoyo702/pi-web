import { isHubRow, isOfflineMessage, type OfflineMessage } from "@/lib/hub-reader";
import type { HubRecent } from "@/lib/hub-shell";

const STORAGE = "tianforge:hub:saved:v1";
export interface SavedChat extends HubRecent {
  savedAt: number;
  port: number;
  messages: OfflineMessage[];
  truncated: boolean;
}
export const chatKey = (row: HubRecent) => JSON.stringify([row.machineId, row.kind, row.id]);

export function savedChats(): SavedChat[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE) || "[]");
    return Array.isArray(parsed) ? parsed.filter(row => isHubRow(row) && typeof row.machineId === "string" &&
      Number.isFinite(row.savedAt) && Array.isArray(row.messages) && row.messages.every(isOfflineMessage)) : [];
  } catch { return []; }
}

export function writeSaved(rows: SavedChat[]) {
  if (rows.length > 20) throw new Error("Remove a saved conversation before saving another.");
  if (rows.length) localStorage.setItem(STORAGE, JSON.stringify(rows));
  else localStorage.removeItem(STORAGE);
}

export function forgetSaved(machineId?: string) {
  try {
    if (!machineId) localStorage.removeItem(STORAGE);
    else writeSaved(savedChats().filter(row => row.machineId !== machineId));
  } catch { /* browser storage disabled */ }
}
