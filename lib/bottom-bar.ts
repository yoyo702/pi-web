import { hasVisibleModal } from "./escape-abort";
import type { ProjectWorkspace } from "./project-workspaces";

export const BOTTOM_BAR_STORAGE_KEY = "pi-web:bottom-bar:v1";
export const BOTTOM_BAR_MAX = 36;

/** What a bottom-bar tab remembers, so a closed project can still be reopened from it. */
export interface BottomBarEntry {
  id: string;
  projectRoot: string;
  cwd: string;
  label: string;
}

export function parseBottomBar(raw: string | null): BottomBarEntry[] {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    return value.flatMap((candidate) => {
      if (!candidate || typeof candidate !== "object") return [];
      const item = candidate as Partial<BottomBarEntry>;
      if (typeof item.projectRoot !== "string" || !item.projectRoot || typeof item.cwd !== "string" || !item.cwd) return [];
      if (seen.has(item.projectRoot)) return [];
      seen.add(item.projectRoot);
      return [{ id: item.projectRoot, projectRoot: item.projectRoot, cwd: item.cwd, label: typeof item.label === "string" && item.label ? item.label : item.projectRoot }];
    }).slice(0, BOTTOM_BAR_MAX);
  } catch { return []; }
}

export function addBottomBarEntry(entries: BottomBarEntry[], workspace: Pick<ProjectWorkspace, "projectRoot" | "cwd" | "label">): BottomBarEntry[] {
  if (entries.some((entry) => entry.id === workspace.projectRoot) || entries.length >= BOTTOM_BAR_MAX) return entries;
  return [...entries, { id: workspace.projectRoot, projectRoot: workspace.projectRoot, cwd: workspace.cwd, label: workspace.label }];
}

export function removeBottomBarEntry(entries: BottomBarEntry[], id: string): BottomBarEntry[] {
  const next = entries.filter((entry) => entry.id !== id);
  return next.length === entries.length ? entries : next;
}

/** Moves `sourceId` next to `targetId`; the same list comes back when nothing would change. */
export function moveBottomBarEntry(entries: BottomBarEntry[], sourceId: string, targetId: string, position: "before" | "after"): BottomBarEntry[] {
  if (sourceId === targetId) return entries;
  const source = entries.find((entry) => entry.id === sourceId);
  if (!source || !entries.some((entry) => entry.id === targetId)) return entries;
  const rest = entries.filter((entry) => entry.id !== sourceId);
  const targetIndex = rest.findIndex((entry) => entry.id === targetId);
  const next = [...rest.slice(0, targetIndex + (position === "after" ? 1 : 0)), source, ...rest.slice(targetIndex + (position === "after" ? 1 : 0))];
  return next.every((entry, index) => entry === entries[index]) ? entries : next;
}

/** The tab's workspace: the live one when the project is still open, otherwise rebuilt from what the tab remembers. */
export function bottomBarWorkspace(entry: BottomBarEntry, workspaces: ProjectWorkspace[]): { workspace: ProjectWorkspace; open: boolean } {
  const live = workspaces.find((workspace) => workspace.id === entry.id);
  if (live) return { workspace: live, open: true };
  return { workspace: { id: entry.id, projectRoot: entry.projectRoot, cwd: entry.cwd, label: entry.label, sessionId: null, lastActive: 0 }, open: false };
}

/**
 * Which tab a key press selects (0–8), or null: Ctrl+Alt+1…9 (Option on a Mac keyboard). ⌘1…9 already selects by rail order,
 * plain Option+digit types symbols and is sent to terminals as Esc+key. event.code, since Option changes event.key on macOS.
 */
export function bottomBarShortcut(event: KeyboardEvent): number | null {
  if (event.defaultPrevented || event.isComposing || event.getModifierState("AltGraph")) return null;
  if (!event.altKey || !event.ctrlKey || event.metaKey || event.shiftKey || hasVisibleModal(document)) return null;
  const match = /^Digit([1-9])$/.exec(event.code);
  return match ? Number(match[1]) - 1 : null;
}

/** Brings stored labels and folders of still-open projects up to date (a rename in the rail); the same list when nothing differs. */
export function syncBottomBarEntries(entries: BottomBarEntry[], workspaces: ProjectWorkspace[]): BottomBarEntry[] {
  let changed = false;
  const next = entries.map((entry) => {
    const live = workspaces.find((workspace) => workspace.id === entry.id);
    if (!live || (live.label === entry.label && live.cwd === entry.cwd)) return entry;
    changed = true;
    return { ...entry, label: live.label, cwd: live.cwd };
  });
  return changed ? next : entries;
}
