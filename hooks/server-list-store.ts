"use client";

import { useEffect, useSyncExternalStore } from "react";

/**
 * One shared client copy of a list the server keeps in pi-web's archive file
 * (archived projects, favorite conversations and projects), so every device agrees.
 * Changes apply locally first, then take the server's reply (or the server's
 * list again when the request fails); the list reloads when the tab comes
 * back, picking up changes made on other devices.
 */
export function createServerListStore<T>(url: string, field: string) {
  const empty: T[] = [];
  let items: T[] = empty;
  let loading: Promise<void> | null = null;
  // Replies can arrive out of order; only the latest request started may publish.
  let latest = 0;
  const listeners = new Set<() => void>();

  const publish = (next: T[]) => {
    items = next;
    for (const listener of listeners) listener();
  };

  const request = async (init?: RequestInit): Promise<void> => {
    const id = ++latest;
    const response = await fetch(url, { cache: "no-store", ...init });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json() as Record<string, T[] | undefined>;
    if (id === latest) publish(data[field] ?? []);
  };

  const refreshWhenVisible = () => {
    if (document.visibilityState === "visible") void request().catch(() => undefined);
  };

  const subscribe = (listener: () => void) => {
    if (listeners.size === 0) document.addEventListener("visibilitychange", refreshWhenVisible);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  };

  const load = (): Promise<void> => {
    loading ??= request().catch(() => { loading = null; });
    return loading;
  };

  return {
    load,
    current: () => items,
    /** Starts a change through another route (e.g. a favorite group change); pass the result to `set`. */
    begin: (): number => ++latest,
    /** Takes the list that route sent back, unless a later request has started since. */
    set: (next: T[], id: number) => { if (id === latest) publish(next); },
    /** Reloads the server's list, e.g. after a change through another route failed. */
    refresh: (): Promise<void> => request().catch(() => undefined),
    async change(body: Record<string, unknown>, optimistic: T[]): Promise<void> {
      publish(optimistic);
      try {
        await request({ method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      } catch {
        await request().catch(() => undefined);
      }
    },
    useItems(): T[] {
      useEffect(() => { void load(); }, []);
      return useSyncExternalStore(subscribe, () => items, () => empty);
    },
  };
}
