/** A chat permission choice; `danger` is the confirmation text shown before switching to it. */
export type PermissionOption = { value: string; label: string; detail?: string; danger?: string };

/**
 * One wording for every dangerous permission: bypass templates in terminals
 * (Agents "Run anyway") and Full access / Bypass permissions in chats.
 */
export function dangerousPermissionWarning(provider: "codex" | "claude", where: "terminal" | "chat"): string {
  if (provider === "claude") return `Claude skips its permission confirmations in this ${where}, so it may edit files and run commands without asking.`;
  // A Codex chat keeps its sandbox; only the approval prompts stop.
  return where === "terminal"
    ? "Codex skips all approval and sandboxing in this terminal, so it may edit files and run commands without asking."
    : "Codex stops asking for approval in this chat, so it may edit files and run commands without asking.";
}

export const CODEX_CHAT_PERMISSION_OPTIONS: PermissionOption[] = [
  { value: "untrusted", label: "Restricted", detail: "Asks before commands it does not know as safe" },
  { value: "on-request", label: "Ask when needed", detail: "Works in its sandbox and asks to leave it" },
  { value: "never", label: "Full access", detail: "Never asks", danger: dangerousPermissionWarning("codex", "chat") },
];

export const CLAUDE_CHAT_PERMISSION_OPTIONS: PermissionOption[] = [
  { value: "default", label: "Ask before edits", detail: "Asks before changing files and running commands" },
  { value: "acceptEdits", label: "Accept edits", detail: "Changes files, asks before other commands" },
  { value: "plan", label: "Plan mode", detail: "Reads and plans, changes nothing" },
  { value: "bypassPermissions", label: "Bypass permissions", detail: "Never asks", danger: dangerousPermissionWarning("claude", "chat") },
];
