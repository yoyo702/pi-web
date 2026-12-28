"use client";

import { createContext, useContext, type ReactNode } from "react";
import type { TerminalSession } from "@/lib/agents/terminal";
import type { ClaudePermissionMode, CodexApprovalPolicy } from "@/lib/workspace/tabs";
import type { BotChat, BotEngine, BotView } from "@/lib/bot-types";
import type { ChatAction } from "@/lib/chat-actions";
import type { BotPageId } from "../bots/BotPage";
import type { BotPanelTab } from "../bots/BotPanel";

export interface CodexChatTarget {
  sessionId: string;
  sessionName: string;
  cwd: string;
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  approvalPolicy: CodexApprovalPolicy;
}

export interface ClaudeChatTarget {
  sessionId: string;
  sessionName: string;
  cwd: string;
  model?: string;
  permissionMode?: ClaudePermissionMode;
}

/** A Claude session to fork into a new chat; `at` drops that prompt and what follows. */
export interface ClaudeForkTarget extends ClaudeChatTarget {
  at?: string;
  /** Put in the new chat's composer (the message forked from). */
  draft?: string;
}

/**
 * Commands that open or close workspace tabs. Any component under AppShell
 * (sidebar, chat, viewers, and future status/command UIs) calls these instead
 * of receiving callbacks through props.
 */
export interface WorkspaceActions {
  showWorktrees?(): void;
  quoteRecordedLine?(draft: string, text: string): boolean;
  refreshFiles(): void;
  /**
   * Prepends text to a Pi composer without sending: the current chat, or only chat `sessionId`.
   * Resolves to null on success, else a message saying why nothing was inserted.
   */
  insertPiDraft(prompt: string, sessionId?: string): Promise<string | null>;
  /** Opens the project's dev-tasks side tab on a task, a draft, or the list; activates `cwd`'s project first. */
  openDevelopmentTask(cwd: string, target?: import("@/lib/workspace/tabs").DevTasksTarget): void;
  /** Opens a session of any project, adding the project to the rail when it is closed. */
  openSession(target: { kind: "pi" | "claude" | "codex"; sessionId: string; cwd: string; projectRoot: string; title: string }): void;
  /** Opens a Bot where this browser left it, else in its latest chat. */
  openBot(bot: { workspace: string; name: string }): void;
  openBotChat(bot: BotView, chat: BotChat): void;
  /** An empty chat on the Bot's agent. */
  newBotChat(bot: BotView): void;
  /** What a list did to a chat of a Bot: its tab takes the new name, or goes. */
  chatChanged(chat: BotChat, action: ChatAction, name?: string): void;
  /** The settings page of a Bot, or that for a new one ("new"). */
  manageBots(id: string, page?: BotPageId): void;
  /** Shows the list beside the chat and marks this chat in it. */
  revealChat(chat: { engine: BotEngine; id: string; cwd: string }): void;
  /** The panel beside a Bot's chats. */
  showBotPanel(tab: BotPanelTab): void;
  /** Puts text into the message box of the chat on screen, without sending it. */
  quoteInChat(text: string): void;
  isFileDirty(filePath: string): boolean;
  openTurnChanges(target: import("@/lib/turn-changes").TurnChangesTarget): void;
  openFile(filePath: string, options?: { sourceSessionId?: string | null }): void;
  toggleGitReview(): void;
  openTerminal(terminal: TerminalSession, label?: string): void;
  openCodexChat(target: CodexChatTarget): void;
  /** Opens an empty Codex chat in `cwd`; its first message creates the session. */
  newCodexChat(cwd: string): void;
  openClaudeChat(target: ClaudeChatTarget): void;
  /** Opens an empty Claude chat in `cwd`; its first message creates the session. */
  newClaudeChat(cwd: string): void;
  /** Opens a new Claude chat whose first message forks `target`. */
  forkClaudeChat(target: ClaudeForkTarget): void;
  closeTab(tabId: string): void;
  revealInExplorer(filePath: string): void;
  /** Stars or unstars a file under the active project. */
  toggleFavoriteFile(filePath: string): void;
}

const WorkspaceActionsContext = createContext<WorkspaceActions | null>(null);

export function WorkspaceActionsProvider({ value, children }: { value: WorkspaceActions; children: ReactNode }) {
  return <WorkspaceActionsContext.Provider value={value}>{children}</WorkspaceActionsContext.Provider>;
}

export function useWorkspaceActions(): WorkspaceActions {
  const actions = useContext(WorkspaceActionsContext);
  if (!actions) throw new Error("useWorkspaceActions must be used inside WorkspaceActionsProvider");
  return actions;
}
