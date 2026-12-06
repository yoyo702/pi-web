import type { TerminalLaunchMode, TerminalPermissionMode, TerminalProvider } from "../agents/terminal";
import type { TurnChangesProvider, TurnChangesTarget } from "../turn-changes";

export type TabStatus = "idle" | "running" | "approval" | "connecting" | "offline" | "failed" | "ended";
export type CodexApprovalPolicy = "untrusted" | "on-request" | "never";
export type ClaudePermissionMode = "default" | "acceptEdits" | "plan" | "bypassPermissions";

interface TabBase {
  id: string;
  label: string;
  closable?: boolean;
  status?: TabStatus;
  /** Locked tabs are persisted but protected from close buttons and bulk close actions. */
  locked?: boolean;
}

export interface PiTab extends TabBase { kind: "pi" }

export interface TerminalTab extends TabBase {
  kind: "terminal";
  terminalId?: string;
  terminalProvider?: TerminalProvider;
  terminalPermissionMode?: TerminalPermissionMode;
  terminalLaunchMode?: TerminalLaunchMode;
  terminalNoAltScreen?: boolean;
  terminalModel?: string | null;
  terminalWebSearch?: boolean;
  terminalChatMode?: boolean;
  cwd?: string;
  sourceSessionId?: string | null;
}

export interface CodexChatTab extends TabBase {
  kind: "codex-chat";
  terminalId?: string;
  sourceSessionId?: string | null;
  cwd?: string;
  model?: string | null;
  reasoningEffort?: string;
  serviceTier?: string;
  approvalPolicy?: CodexApprovalPolicy;
  sessionName?: string;
  /** A chat whose thread is created by its first message; `sourceSessionId` is set once it exists. */
  newChat?: boolean;
}

export interface ClaudeChatTab extends TabBase {
  kind: "claude-chat";
  sourceSessionId?: string | null;
  cwd?: string;
  /** "", "sonnet", "opus" or "haiku"; "" is Claude's default. */
  model?: string;
  permissionMode?: ClaudePermissionMode;
  sessionName?: string;
  /** A chat whose session is created by its first message; `sourceSessionId` is set once it exists. */
  newChat?: boolean;
  /** A new chat whose first message forks this session: all of it, or the part before the prompt `at`. */
  forkOf?: { sessionId: string; at?: string };
}

export interface FileTab extends TabBase { kind: "file"; filePath: string; sourceSessionId?: string | null }
export interface GitTab extends TabBase { kind: "git" }
export interface TurnChangesTab extends TabBase, TurnChangesTarget { kind: "turn-changes" }
/** Project dev-tasks history, documents and plan confirmation; at most one per project. */
export interface DevTasksTab extends TabBase { kind: "dev-tasks"; taskId?: string; draftId?: string; /** With taskId: the spec whose pipeline detail is shown. */ specId?: string;
  /** With taskId: a task section to scroll to (the final review). */ section?: DevTasksSection }
export type DevTasksSection = "final-review";
/** Where the dev-tasks tab points: a task (optionally one of its specs or sections), a draft, or the list. */
export interface DevTasksTarget { taskId?: string; draftId?: string; specId?: string; section?: DevTasksSection }

/** Tabs shown in the center workspace (scoped per cwd). */
export type CenterTab = PiTab | TerminalTab | CodexChatTab | ClaudeChatTab;
/** Tabs shown in the right panel (scoped per project). */
export type SideTab = FileTab | GitTab | TurnChangesTab | DevTasksTab;
export type Tab = CenterTab | SideTab;

export const PI_TAB: PiTab = { id: "pi", label: "TianForge pi", kind: "pi", closable: false };
export const GIT_REVIEW_TAB_ID = "git-review";
export const DEV_TASKS_TAB_ID = "dev-tasks";
export const turnChangesTabId = (sessionId: string, replyEntryId: string, filePath: string, provider: TurnChangesProvider = "pi") => `turn-changes:${provider === "pi" ? "" : `${provider}:`}${encodeURIComponent(sessionId)}:${encodeURIComponent(replyEntryId)}:${encodeURIComponent(filePath)}`;
export const fileTabId = (filePath: string) => `file:${filePath}`;
export const terminalTabId = (terminalId: string) => `terminal:${terminalId}`;
export const codexChatTabId = (id: string) => `codex-chat:${id}`;
export const claudeChatTabId = (id: string) => `claude-chat:${id}`;

/** The Agents list entry behind a tab: a chat's session, or a terminal (also a terminal-backed Codex chat). */
export function tabAgent(tab: Tab): { provider: TerminalProvider; sessionId: string | null; terminalId: string | null } | null {
  // A terminal's `sourceSessionId` can be the session it forked from.
  if (tab.kind === "terminal") return tab.terminalId ? { provider: tab.terminalProvider ?? "shell", sessionId: null, terminalId: tab.terminalId } : null;
  if (tab.kind === "codex-chat") return tab.terminalId || tab.sourceSessionId ? { provider: "codex", sessionId: tab.sourceSessionId ?? null, terminalId: tab.terminalId ?? null } : null;
  if (tab.kind === "claude-chat") return tab.sourceSessionId ? { provider: "claude", sessionId: tab.sourceSessionId, terminalId: null } : null;
  return null;
}
