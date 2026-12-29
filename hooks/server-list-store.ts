"use client";

import { workspaceService, standalone } from "@/lib/workspace-scope";
import { fetchJsonFor } from "@/lib/fetch-json";
import { useEffect, useSyncExternalStore } from "react";

type Lists = Record<string, Record<string, unknown[]>>;

export const serverListStoreFor = workspaceService(scope => {
  const { fetchJsonWithTimeout } = fetchJsonFor(scope);
  const { fetch } = scope;
  const resumes = new WeakMap<Event, Promise<Lists>>();

  // All listeners see the same visibility event. Never reuse an earlier event's
  // data after a mutation or a subsequent resume.
  function resumeLists(event: Event) {
    let pending = resumes.get(event);
    if (!pending) {
      pending = fetchJsonWithTimeout<Lists>("/api/archive/snapshot", { cache: "no-store", priority: "low" } as RequestInit, 30000)
        .then(({ response, body }) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return body;
        });
      resumes.set(event, pending);
    }
    return pending;
  }

  /**
   * One shared client copy of a list the server keeps in pi-web's archive file
   * (archived projects, favorite conversations and projects), so every device agrees.
   * Changes apply locally first, then take the server's reply (or the server's
   * list again when the request fails); the list reloads when the tab comes
   * back, picking up changes made on other devices.
   */
  function createServerListStore<T>(url: string, field: string) {
    const empty: T[] = [];
    let items: T[] = empty;
    let loading: Promise<boolean> | null = null;
    // Replies can arrive out of order; only the latest request started may publish.
    let latest = 0;
    const listeners = new Set<() => void>();

    const publish = (next: T[]) => {
      items = next;
      for (const listener of listeners) listener();
    };

    const request = async (init?: RequestInit): Promise<void> => {
      const id = ++latest;
      const response = await fetch(url, { cache: "no-store", priority: init ? "auto" : "low", ...init } as RequestInit);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json() as Record<string, T[] | undefined>;
      if (id === latest) publish(data[field] ?? []);
    };

    const refreshWhenVisible = (event: Event) => {
      if (document.visibilityState !== "visible") return;
      if (!window.matchMedia("(max-width: 768px)").matches) {
        void request().catch(() => undefined);
        return;
      }
      const id = ++latest;
      void resumeLists(event).then(lists => {
        const value = lists[url]?.[field];
        if (id === latest && Array.isArray(value)) publish(value as T[]);
      }).catch(() => { /* keep the last successful list while offline */ });
    };

    const subscribe = (listener: () => void) => {
      if (listeners.size === 0) document.addEventListener("visibilitychange", refreshWhenVisible);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) document.removeEventListener("visibilitychange", refreshWhenVisible);
      };
    };

    /** False when it failed; the next one asks again. */
    const load = (): Promise<boolean> => {
      loading ??= request().then(() => true, () => { loading = null; return false; });
      return loading;
    };

    return {
      load,
      current: () => items,
      /** Whether the list is known, also when it is empty. */
      isLoaded: () => items !== empty,
      /** Starts a change through another route (e.g. a favorite group change); pass the result to `set`. */
      begin: (): number => ++latest,
      /** Takes the list that route sent back, unless a later request has started since; false then. */
      set: (next: T[], id: number): boolean => { if (id !== latest) return false; publish(next); return true; },
      /** Reloads the server's list, e.g. after a change through another route failed; false when that failed too. */
      refresh: (): Promise<boolean> => request().then(() => true, () => false),
      async change(body: Record<string, unknown>, optimistic: T[]): Promise<void> {
        publish(optimistic);
        try {
          await request({ method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        } catch {
          await request().catch(() => undefined);
        }
      },
      useItems(enabled = true): T[] {
        useEffect(() => { if (enabled) void load(); }, [enabled]);
        return useSyncExternalStore(enabled ? subscribe : () => () => {}, () => enabled ? items : empty, () => empty);
      },
    };
  }

  return { createServerListStore };
});

export const { createServerListStore } = serverListStoreFor(standalone);
