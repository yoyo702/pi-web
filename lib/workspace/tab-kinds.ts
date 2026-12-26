import type { ClaudeChatTab, CodexChatTab, DevTasksTab, FileTab, GitTab, Tab, TerminalTab } from "./tabs";

export type TabSlot = "center" | "side";

export interface TabKindDefinition<T extends Tab = Tab> {
  kind: T["kind"];
  slot: TabSlot;
  /** Validate and normalize a persisted tab; null drops it. */
  parse(raw: Record<string, unknown>, scope: { cwd?: string }): T | null;
}

/** Fields earlier versions persisted on chat tabs and that no longer exist. */
const withoutLegacyChatFields = <T extends object>(tab: T): T => {
  if (!Object.hasOwn(tab, "developmentTaskId")) return tab;
  const copy = { ...tab } as Record<string, unknown>;
  delete copy.developmentTaskId;
  return copy as T;
};

const hasIdentity = (raw: Record<string, unknown>) => typeof raw.id === "string" && typeof raw.label === "string";

/**
 * Registry of tab kinds (data half): which slot a kind lives in and how to
 * validate/normalize it when restoring from storage. Views are dispatched
 * separately, by kind, in AppShell's `renderTab` callbacks (see the
 * "Workspace panels and tab kinds" section of AGENTS.md for the full list of
 * places to touch when adding a kind).
 */
export const TAB_KINDS: { [K in Tab["kind"]]: TabKindDefinition<Extract<Tab, { kind: K }>> } = {
  // The Pi tab is fixed and never persisted.
  pi: { kind: "pi", slot: "center", parse: () => null },
  terminal: {
    kind: "terminal",
    slot: "center",
    parse: (raw, scope) => hasIdentity(raw) && raw.cwd === scope.cwd ? raw as unknown as TerminalTab : null,
  },
  "codex-chat": {
    kind: "codex-chat",
    slot: "center",
    // A restored chat is not running until its panel reconnects.
    parse: (raw, scope) => hasIdentity(raw) && raw.cwd === scope.cwd ? withoutLegacyChatFields({ ...(raw as unknown as CodexChatTab), status: "idle" as const }) : null,
  },
  "claude-chat": {
    kind: "claude-chat",
    slot: "center",
    parse: (raw, scope) => {
      if (!hasIdentity(raw) || raw.cwd !== scope.cwd) return null;
      const tab = withoutLegacyChatFields({ ...(raw as unknown as ClaudeChatTab), status: "idle" as const });
      const forkOf = tab.forkOf as unknown;
      // A malformed fork source is dropped; the tab stays a new chat.
      if (forkOf !== undefined && !(forkOf && typeof forkOf === "object" && typeof (forkOf as { sessionId?: unknown }).sessionId === "string" && ["undefined", "string"].includes(typeof (forkOf as { at?: unknown }).at))) delete tab.forkOf;
      return tab;
    },
  },
  file: {
    kind: "file",
    slot: "side",
    parse: (raw) => hasIdentity(raw) && typeof raw.filePath === "string" ? raw as unknown as FileTab : null,
  },
  git: { kind: "git", slot: "side", parse: (raw) => hasIdentity(raw) ? raw as unknown as GitTab : null },
  "turn-changes": {
    kind: "turn-changes", slot: "side",
    parse: (raw) => hasIdentity(raw) && [raw.sessionId, raw.replyEntryId, raw.filePath].every((value) => typeof value === "string" && value.length > 0)
      && (raw.provider === undefined || raw.provider === "pi" || ((raw.provider === "codex" || raw.provider === "claude") && typeof raw.cwd === "string" && raw.cwd.startsWith("/")))
      ? raw as unknown as import("./tabs").TurnChangesTab : null,
  },
  "dev-tasks": {
    kind: "dev-tasks", slot: "side",
    parse: (raw) => {
      if (!hasIdentity(raw)) return null;
      const tab: DevTasksTab = { id: raw.id as string, label: raw.label === "开发任务" || raw.label === "任务" ? "Tasks" : raw.label as string, kind: "dev-tasks" };
      if (raw.locked === true) tab.locked = true;
      if (typeof raw.taskId === "string" && raw.taskId) {
        tab.taskId = raw.taskId;
        if (typeof raw.specId === "string" && raw.specId) tab.specId = raw.specId;
        if (raw.section === "final-review") tab.section = raw.section;
      } else if (typeof raw.draftId === "string" && raw.draftId) tab.draftId = raw.draftId;
      return tab;
    },
  },
};

export function parsePersistedTab(raw: unknown, slot: TabSlot, scope: { cwd?: string }): Tab | null {
  if (!raw || typeof raw !== "object") return null;
  const kind = (raw as { kind?: unknown }).kind;
  if (typeof kind !== "string" || !Object.hasOwn(TAB_KINDS, kind)) return null;
  const definition = TAB_KINDS[kind as Tab["kind"]] as TabKindDefinition;
  return definition.slot === slot ? definition.parse(raw as Record<string, unknown>, scope) : null;
}
