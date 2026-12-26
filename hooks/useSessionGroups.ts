"use client";

import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { workspaceService, standalone } from "@/lib/workspace-scope";
import { serverListStoreFor } from "@/hooks/server-list-store";
import { startVisiblePoll } from "@/lib/visible-poll";
import { useEffect } from "react";

import type { SessionGroup } from "@/lib/session-groups";
import type { SessionInfo } from "@/lib/types";

export function useSessionGroups(): SessionGroup[] {
  const scope = useWorkspaceScope();
  const { sessionGroupStore } = sessionGroupsFor(scope);

  const groups = sessionGroupStore.useItems();
  useEffect(() => startVisiblePoll(() => void sessionGroupStore.refresh(), 20_000), [sessionGroupStore]);
  return groups;
}

export const sessionGroupsFor = workspaceService(scope => {
  const { createServerListStore } = serverListStoreFor(scope);
  const { fetch } = scope;
  const sessionGroupStore = createServerListStore<SessionGroup>("/api/session-groups", "groups");

  let latestMutation = 0;

  /** Wait for server acceptance: a failed save keeps the editor and its draft open. */
  async function changeSessionGroups(body: Record<string, unknown>): Promise<void> {
    await groupRequest("/api/session-groups", "PATCH", body);
  }

  async function createSessionInGroup(cwd: string, groupId: string): Promise<SessionInfo> {
    const result = await groupRequest("/api/sessions/new", "POST", { cwd, groupId });
    return result.session;
  }

  async function groupRequest(url: string, method: string, body: Record<string, unknown>) {
    const mutation = ++latestMutation;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: controller.signal });
      const data = await response.json().catch(() => { throw new Error(`Could not save session groups (HTTP ${response.status})`); });
      if (!response.ok) throw new Error(data.error || "Could not save session groups");
      // Accept the committed snapshot ahead of reads that started while saving,
      // but never let an older mutation's late reply replace a newer mutation.
      if (mutation === latestMutation) sessionGroupStore.set(data.groups ?? [], sessionGroupStore.begin());
      // A focus/poll refresh may have started while the mutation was in flight.
      // Reconcile after commit so that older read cannot hide the accepted edit.
      void sessionGroupStore.refresh();
      return data;
    } catch (error) {
      void sessionGroupStore.refresh();
      if (controller.signal.aborted) throw new Error("Saving groups timed out. Check the group list before retrying.");
      throw error;
    } finally { clearTimeout(timer); }
  }

  /** A row subscriber uses the same snapshot, without adding its own timer. */
  const useSessionGroupSnapshot = sessionGroupStore.useItems;

  return { sessionGroupStore, changeSessionGroups, createSessionInGroup, useSessionGroupSnapshot };
});

export const { sessionGroupStore, changeSessionGroups, createSessionInGroup, useSessionGroupSnapshot } = sessionGroupsFor(standalone);
