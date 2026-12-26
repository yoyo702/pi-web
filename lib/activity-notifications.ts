import { workspaceService, standalone } from "@/lib/workspace-scope";
import { projectLabel, type ProjectWorkspace } from "./project-workspaces";
import type { ActivityTarget } from "./rail-activity";
import type { CenterTab } from "./workspace/tabs";
import type { ActivityNotification } from "./workspace-status-store";

/** The workspace a notification belongs to: its cwd first, then its project root. */
export function notificationWorkspace(notification: Pick<ActivityNotification, "cwd" | "projectRoot">, workspaces: ProjectWorkspace[]): ProjectWorkspace | null {
  for (const dir of [notification.cwd, notification.projectRoot]) {
    if (!dir) continue;
    const match = workspaces.find((workspace) => workspace.cwd === dir) ?? workspaces.find((workspace) => workspace.projectRoot === dir);
    if (match) return match;
  }
  return null;
}

/**
 * Where a notification opens: its workspace when the project is open, else a
 * workspace for its closed project. Activating that workspace adds the
 * project back to the rail (as when it was first opened).
 */
export function notificationOpenWorkspace(notification: Pick<ActivityNotification, "cwd" | "projectRoot">, workspaces: ProjectWorkspace[]): { workspace: ProjectWorkspace; closed: boolean } {
  const open = notificationWorkspace(notification, workspaces);
  if (open) return { workspace: open, closed: false };
  const root = notification.projectRoot || notification.cwd;
  return { workspace: { id: root, projectRoot: root, cwd: notification.cwd, label: projectLabel(root), sessionId: null, lastActive: Date.now() }, closed: true };
}

export function notificationTarget(notification: Pick<ActivityNotification, "kind" | "targetId" | "cwd" | "projectRoot" | "title" | "path">): ActivityTarget {
  if (notification.kind === "pi") {
    // Enough to open the session; the opener refreshes it from the session list.
    return {
      kind: "pi",
      id: notification.targetId,
      session: { path: notification.path ?? "", id: notification.targetId, cwd: notification.cwd, created: "", modified: "", messageCount: 0, firstMessage: notification.title, ...(notification.projectRoot ? { projectRoot: notification.projectRoot } : {}) },
    };
  }
  if (notification.kind === "claude") return { kind: "claude", id: notification.targetId, cwd: notification.cwd, title: notification.title };
  return { kind: notification.kind, id: notification.targetId, cwd: notification.cwd };
}

/**
 * The unread notifications about what a tab shows: its chat, terminal (also a
 * terminal-backed Codex chat) or, on the Pi tab, the selected Pi session.
 */
export function unreadNotificationsForTab(notifications: ActivityNotification[], tab: CenterTab, piSessionId: string | null): string[] {
  const shows = (notification: ActivityNotification) => {
    if (notification.kind === "pi") return tab.kind === "pi" && notification.targetId === piSessionId;
    if (notification.kind === "terminal") return (tab.kind === "terminal" || tab.kind === "codex-chat") && notification.targetId === tab.terminalId;
    return tab.kind === `${notification.kind}-chat` && notification.targetId === (tab as { sourceSessionId?: string | null }).sourceSessionId;
  };
  return notifications.filter((notification) => !notification.read && shows(notification)).map((notification) => notification.id);
}

const KIND_LABEL: Record<ActivityNotification["kind"], string> = { pi: "Pi session", terminal: "Terminal", codex: "Codex chat", claude: "Claude chat" };
const EVENT_LABEL: Record<ActivityNotification["event"], string> = { completed: "Completed", failed: "Failed", approval: "Needs your input" };

export function notificationKindLabel(notification: Pick<ActivityNotification, "kind">): string {
  return KIND_LABEL[notification.kind];
}

export function notificationEventLabel(notification: Pick<ActivityNotification, "event" | "replyPending">): string {
  return notification.replyPending ? "Reply requested" : EVENT_LABEL[notification.event];
}

export function notificationAge(createdAt: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - createdAt) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export const activityNotificationsFor = workspaceService(scope => {
  const { fetch } = scope;
  /** Marks notifications read for every browser; the new state arrives on the status stream. */
  async function markNotificationsRead(request: { ids: string[]; resolveReplies?: boolean } | { all: true }): Promise<void> {
    if ("ids" in request && request.ids.length === 0) return;
    try {
      await fetch("/api/notifications/read", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request) });
    } catch { /* best effort: the entry just stays unread */ }
  }

  return { markNotificationsRead };
});

export const { markNotificationsRead } = activityNotificationsFor(standalone);
