"use client";

import { activityNotificationsFor } from "@/lib/activity-notifications";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useState, type ReactNode } from "react";
import { useWorkspaceStatusSelector } from "@/hooks/useWorkspaceStatus";
import { latestPiNotice, piReplyRequest } from "@/lib/pi-notification";
import { notificationOpenWorkspace, notificationTarget } from "@/lib/activity-notifications";
import type { ProjectWorkspace } from "@/lib/project-workspaces";
import type { ActivityTarget } from "@/lib/rail-activity";
import { ReplyQuestion } from "./ReplyQuestion";

function Reminder({ title, question, children }: { title: string; question: string; children: ReactNode }) {
  return <aside role="status" aria-label="Reply requested" className="reply-reminder">
    <div className="reply-reminder-text"><strong>{title}</strong><div><ReplyQuestion text={question} /></div></div>
    <div className="reply-reminder-actions">{children}</div>
  </aside>;
}

/** Persists above the composer even when the conversation is scrolled away from its latest reply. */
export function PiReplyNotice({ sessionId, messages, busy, onView }: { sessionId: string | null; messages: unknown[]; busy: boolean; onView: () => void }) {
  const scope = useWorkspaceScope();
  const { markNotificationsRead } = activityNotificationsFor(scope);

  const latest = useWorkspaceStatusSelector((snapshot) => latestPiNotice(snapshot.notifications, sessionId));
  const [dismissed, setDismissed] = useState<string | null>(null);
  // The local fallback also helps old conversations with no reply metadata.
  const question = latest?.replyPending === false ? null : piReplyRequest(messages) ?? (latest?.replyPending ? latest.detail : null);
  const key = `${sessionId}:${latest?.id ?? "local"}:${question}`;
  if (!sessionId || busy || !question || dismissed === key) return null;
  return <Reminder title="Reply requested" question={question}>
    <button type="button" className="copy-text-button" onClick={onView}>View question</button>
    <button type="button" className="copy-text-button" onClick={() => {
      setDismissed(key);
      if (latest?.replyPending) void markNotificationsRead({ ids: [latest.id], resolveReplies: true });
    }}>Dismiss reminder</button>
  </Reminder>;
}

/** A visible, actionable reminder for a question in another session; does not steal the current workspace. */
export function PendingRepliesNotice({ currentSessionId, workspaces, onOpen, onViewAll }: {
  currentSessionId: string | null;
  workspaces: ProjectWorkspace[];
  onOpen: (workspace: ProjectWorkspace, target: ActivityTarget) => void;
  onViewAll: () => void;
}) {
  const scope = useWorkspaceScope();
  const { markNotificationsRead } = activityNotificationsFor(scope);

  const notifications = useWorkspaceStatusSelector((snapshot) => snapshot.notifications);
  const running = useWorkspaceStatusSelector((snapshot) => snapshot.runningSessionIds);
  const pending = (notifications ?? []).filter((entry) => entry.kind === "pi" && entry.replyPending && entry.targetId !== currentSessionId && !running?.includes(entry.targetId));
  const first = pending[0];
  if (!first) return null;
  const { workspace } = notificationOpenWorkspace(first, workspaces);
  return <Reminder title={`Reply requested · ${workspace.label} / ${first.title}`} question={first.detail ?? "Open this conversation to respond."}>
    <button type="button" className="copy-text-button" onClick={() => onOpen(workspace, notificationTarget(first))}>Open conversation</button>
    {pending.length > 1 && <button type="button" className="copy-text-button" onClick={onViewAll}>View all ({pending.length})</button>}
    <button type="button" className="copy-text-button" onClick={() => void markNotificationsRead({ ids: [first.id], resolveReplies: true })}>Dismiss reminder</button>
  </Reminder>;
}
