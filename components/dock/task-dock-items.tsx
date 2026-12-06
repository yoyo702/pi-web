"use client";

import { useSyncExternalStore } from "react";
import { History, ListChecks, Plus } from "lucide-react";
import { DockMenuHeader, DockMenuItem } from "@/components/dock/DockMenu";
import { fetchJsonWithTimeout } from "@/lib/fetch-json";
import type { ChatDockContext, ChatDockItem } from "@/lib/chat-dock";
import { devTaskChatKey, useDevTaskChatList } from "@/lib/dev-tasks-chat-store";
import { devTaskDockState, devTaskPlanningPrompt, devTasksForPiChat } from "@/lib/dev-tasks-types";

// Setup requests in flight, per chat: the menu closes on selection, so this outlives it and a
// reopened menu shows 新任务 disabled until the request settles (double clicks send one request).
const pending = new Set<string>();
const listeners = new Set<() => void>();
const setPending = (key: string, value: boolean) => {
  if (value) pending.add(key); else pending.delete(key);
  for (const listener of listeners) listener();
};
const subscribePending = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const pendingKey = (ctx: ChatDockContext) => `${ctx.cwd}\n${ctx.sessionId ?? ""}`;

/** The task module's state for this chat, from the list DevTaskCard already polls (no read of its own). */
function useTaskDock(ctx: ChatDockContext) {
  const list = useDevTaskChatList(devTaskChatKey(ctx.cwd, ctx.sessionId));
  const key = pendingKey(ctx);
  const writing = useSyncExternalStore(subscribePending, () => pending.has(key), () => false);
  return devTaskDockState({ ...devTasksForPiChat(list, ctx.sessionId), drafts: list?.drafts, writing });
}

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
    if (!response.ok) failure = (typeof body?.error === "string" && body.error) || `准备任务工具失败（${response.status}）`;
  } catch { failure = "准备任务工具失败，请检查网络后重试"; }
  if (!failure) {
    ctx.actions.refreshFiles();
    // Prepends to whatever is typed (text and images stay) and focuses the composer.
    failure = await ctx.actions.insertPiDraft(devTaskPlanningPrompt(), ctx.sessionId ?? undefined);
  }
  setPending(key, false);
  if (failure) ctx.notify(failure);
}

function TaskMenu({ ctx, close }: { ctx: ChatDockContext; close(): void }) {
  const state = useTaskDock(ctx);
  return <>
    {state.header && <DockMenuHeader title={state.header.title} detail={[state.header.stage, state.badge ? `等你处理 ${state.badge}` : null].filter(Boolean).join(" · ") || null} testId="dev-task-dock-header" />}
    <DockMenuItem icon={<Plus size={14} />} label="新任务" testId="dev-task-dock-new"
      hint="准备任务工具，把规划提示放到输入框开头，由你发送"
      disabled={!state.newEnabled} reason={state.newReason} onSelect={() => { close(); void startTask(ctx); }} />
    <DockMenuItem icon={<History size={14} />} label="历史任务与文档" testId="dev-task-dock-history" hint="在右侧面板打开任务标签"
      onSelect={() => { close(); ctx.actions.openDevelopmentTask(ctx.cwd); }} />
  </>;
}

export const taskDockItem: ChatDockItem = {
  id: "task", order: 10, group: "task", engines: ["pi"], testId: "dev-task-dock",
  icon: <ListChecks size={16} aria-hidden="true" />, label: "任务",
  useBadge: (ctx) => useTaskDock(ctx).badge,
  Menu: TaskMenu,
};
