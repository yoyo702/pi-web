"use client";

import { useEffect, useState } from "react";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useWorkspaceStatusSelector } from "@/hooks/useWorkspaceStatus";
import { serverListStoreFor } from "@/hooks/server-list-store";
import { fetchJsonFor } from "@/lib/fetch-json";
import { workspaceService } from "@/lib/workspace-scope";
import type { BotMachineView, BotView } from "@/lib/bot-types";

/**
 * Every Bot with its work; read once the status stream is up, so it does not compete with what a page needs
 * first, and again when the stream says that something changed. Never polled.
 */
export function useBots(): BotView[] {
  const { store, follow } = botsFor(useWorkspaceScope());
  const revision = useWorkspaceStatusSelector((snapshot) => snapshot.botsRevision);
  const bots = store.useItems(revision !== null);
  useEffect(() => { if (revision) follow(revision); }, [follow, revision]);
  return bots;
}

/** The other machines of the Hub, for choosing their projects. A machine that comes or goes moves the same revision. */
export function useBotMachines(): BotMachineView[] {
  const scope = useWorkspaceScope(), revision = useWorkspaceStatusSelector((snapshot) => snapshot.botsRevision);
  const [machines, setMachines] = useState<BotMachineView[]>([]);
  useEffect(() => {
    let gone = false;
    fetchJsonFor(scope).fetchJsonWithTimeout<{ machines: BotMachineView[] }>("/api/bots/machines", { cache: "no-store" }, 15_000)
      .then(({ response, body }) => { if (!gone && response.ok) setMachines(body.machines); }, () => { /* The next change asks again. */ });
    return () => { gone = true; };
  }, [revision, scope]);
  return machines;
}

export const botsFor = workspaceService((scope) => {
  const { fetchJsonWithTimeout } = fetchJsonFor(scope);
  const store = serverListStoreFor(scope).createServerListStore<BotView>("/api/bots", "bots");
  let seen: string | null = null;
  /** Until this revision is here, or a newer one is asked for. The list also reloads when the page is shown again. */
  const read = async (revision: string, ask: () => Promise<boolean>, wait = 1000) => {
    if (await ask() || wait > 30_000) return;
    setTimeout(() => { if (seen === revision) void read(revision, store.refresh, wait * 2); }, wait);
  };
  return {
    store,
    /** Several components follow the same revision; one reload is enough. */
    follow(revision: string) {
      if (seen === revision) return;
      // The first one belongs to the read that useItems starts.
      const ask = seen === null ? store.load : store.refresh;
      seen = revision;
      void read(revision, ask);
    },
    /** Changes a Bot or its work; a refusal is thrown with the server's reason. Merging can take a while. */
    async changeBots(body: Record<string, unknown>): Promise<{ id?: string; bots: BotView[] }> {
      const change = store.begin();
      const { response, body: result } = await fetchJsonWithTimeout<{ bots: BotView[]; id?: string; error?: string }>("/api/bots", {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      }, 120_000);
      // A list that was on its way was given up for this answer.
      if (!response.ok) { void store.refresh(); throw new Error(result.error || "Could not change this Bot"); }
      // The request that came between can be from before the change.
      if (!store.set(result.bots, change)) void store.refresh();
      return { id: result.id, bots: result.bots };
    },
  };
});
