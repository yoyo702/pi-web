"use client";

import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { workspaceService } from "@/lib/workspace-scope";
import { fetchJsonFor } from "@/lib/fetch-json";
import { useSyncExternalStore } from "react";
import { History, ListChecks, Plus } from "lucide-react";
import { DockMenuHeader, DockMenuItem } from "@/components/dock/DockMenu";

import type { ChatDockContext, ChatDockItem } from "@/lib/chat-dock";
import { devTaskChatKey, useDevTaskChatList } from "@/lib/dev-tasks-chat-store";
import { devTaskDockState, devTaskPlanningPrompt, devTasksForPiChat } from "@/lib/dev-tasks-types";
const pendingKey = (ctx: ChatDockContext) => `${ctx.cwd}\n${ctx.sessionId ?? ""}`;

/** The task module's state for this chat, from the list DevTaskCard already polls (no read of its own). */
function useTaskDock(ctx: ChatDockContext) {
  const scope = useWorkspaceScope();
  const { subscribePending, pending } = taskDockItemsFor(scope);

  const list = useDevTaskChatList(devTaskChatKey(ctx.cwd, ctx.sessionId));
  const key = pendingKey(ctx);
  const writing = useSyncExternalStore(subscribePending, () => pending.has(key), () => false);
  return devTaskDockState({ ...devTasksForPiChat(list, ctx.sessionId), drafts: list?.drafts, writing });
}

function TaskMenu({ ctx, close }: { ctx: ChatDockContext; close(): void }) {
  const scope = useWorkspaceScope();
  const { startTask } = taskDockItemsFor(scope);

  const state = useTaskDock(ctx);
  return <>
    {state.header && <DockMenuHeader title={state.header.title} detail={[state.header.stage, state.badge ? `Needs attention ${state.badge}` : null].filter(Boolean).join(" · ") || null} testId="dev-task-dock-header" />}
    <DockMenuItem icon={<Plus size={14} />} label="New task" testId="dev-task-dock-new"
      hint="Prepare the tools and insert a planning prompt at the start of your message for you to send"
      disabled={!state.newEnabled} reason={state.newReason} onSelect={() => { close(); void startTask(ctx); }} />
    <DockMenuItem icon={<History size={14} />} label="Task history and documents" testId="dev-task-dock-history" hint="Open Tasks in the right panel"
      onSelect={() => { close(); ctx.actions.openDevelopmentTask(ctx.cwd); }} />
  </>;
}

export const taskDockItem: ChatDockItem = {
  id: "task", order: 10, group: "task", engines: ["pi"], testId: "dev-task-dock",
  icon: <ListChecks size={16} aria-hidden="true" />, label: "Tasks",
  useBadge: (ctx) => useTaskDock(ctx).badge,
  Menu: TaskMenu,
};

const taskDockItemsFor = workspaceService(scope => {
  const { fetchJsonWithTimeout } = fetchJsonFor(scope);
  // Setup requests in flight, per chat: the menu closes on selection, so this outlives it and a
  // reopened menu shows 新任务 disabled until the request settles (double clicks send one request).
  const pending = new Set<string>();

  const listeners = new Set<() => void>();

  const setPending = (key: string, value: boolean) => {
    if (value) pending.add(key); else pending.delete(key);
    for (const listener of listeners) listener();
  };

  const subscribePending = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

  /**
   * ＋ 新任务: installs the project's dev-tasks Skill/tool (same-origin PATCH setup), then prepends the
   * planning prompt to the composer, which takes focus. Never sends and never opens the right panel;
   * a refusal (e.g. 403 for an unauthorized folder) is shown verbatim under the dock.
   */
  async function startTask(ctx: ChatDockContext) {
    const key = pendingKey(ctx);
    if (pending.has(key)) return;
    setPending(key, true);
    ctx.notify(null);
    let failure: string | null = null;
    try {
      const { response, body } = await fetchJsonWithTimeout<{ error?: string }>("/api/development-tasks", {
        method: "PATCH", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "setup", cwd: ctx.cwd }),
      });
      if (!response.ok) failure = (typeof body?.error === "string" && body.error) || `Could not prepare task tools (${response.status})`;
    } catch { failure = "Could not prepare task tools. Check your connection and try again."; }
    if (!failure) {
      ctx.actions.refreshFiles();
      // Prepends to whatever is typed (text and images stay) and focuses the composer.
      failure = await ctx.actions.insertPiDraft(devTaskPlanningPrompt(), ctx.sessionId ?? undefined);
    }
    setPending(key, false);
    if (failure) ctx.notify(failure);
  }

  return { subscribePending, pending, startTask };
});
