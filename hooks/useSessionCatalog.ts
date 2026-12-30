"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type Page<T> = { page: T[]; cursor: string | null };
type ReadPage<T> = (cursor?: string, wanted?: number) => Promise<Page<T>>;

const keyOf = (item: {id: string}) => "engine" in item ? String(item.engine) + ":" + item.id : item.id;

interface Refresh {
  enabled?: boolean;
  refreshKey?: number;
  /** CLI sessions change on disk too. Bot chats instead refresh on push and return to the tab. */
  poll?: boolean;
  changeKey?: string;
  debounceMs?: number;
}

/** The reader is stable until the folder or filter changes. A different reader
 * must never show the old rows, even for the render before the first effect. */
export function useSessionCatalog<T extends { id: string }>(read: ReadPage<T>, {
  enabled = true, refreshKey, poll = false, changeKey, debounceMs = 0,
}: Refresh) {
  const [result, setResult] = useState<{ read: ReadPage<T>; rows: T[]; cursor: string | null }>();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(false);
  const current = result?.read === read ? result : undefined;
  const active = useRef<ReadPage<T> | null>(null);
  const latest = useRef<symbol | null>(null), loaded = useRef(0), appending = useRef(false);

  // Only the latest request may publish. A quiet refresh covers all rows the
  // user has loaded, without racing a pending request for the next page.
  const reload = useCallback(async (quiet = false) => {
    if (active.current !== read || (quiet && appending.current)) return;
    const request = latest.current = Symbol();
    if (!quiet) setLoading(true);
    appending.current = false;
    setLoadingMore(false);
    try {
      const wanted = quiet ? loaded.current : 0;
      const rows: T[] = [], ids = new Set<string>(), cursors = new Set<string>();
      let cursor: string | null = null;
      do {
        const next = await read(cursor ?? undefined, wanted - rows.length);
        if (request !== latest.current) return;
        // A single page can mix engines whose session ids have separate namespaces.
        if (!cursor && !next.cursor) { rows.push(...next.page); break; }
        for (const row of next.page) {
          if (ids.has(keyOf(row))) continue;
          ids.add(keyOf(row));
          rows.push(row);
        }
        cursor = next.cursor;
        if (cursor && cursors.has(cursor)) throw new Error("Repeated session cursor");
        if (cursor) cursors.add(cursor);
      } while (cursor && rows.length < wanted);
      loaded.current = rows.length;
      setResult({ read, rows, cursor });
      setError(null);
      setLoadMoreError(false);
    } catch (cause) {
      if (request === latest.current) setError(cause instanceof Error ? cause.message : "Could not load sessions");
    } finally {
      if (request === latest.current) setLoading(false);
    }
  }, [read]);

  const loadMore = useCallback(async () => {
    if (active.current !== read || !current?.cursor || appending.current) return;
    const request = latest.current = Symbol();
    appending.current = true;
    setLoadingMore(true);
    setLoadMoreError(false);
    try {
      const { page, cursor } = await read(current.cursor);
      if (request !== latest.current) return;
      const ids = new Set(current.rows.map(keyOf));
      const rows = [...current.rows, ...page.filter((row) => !ids.has(keyOf(row)))];
      loaded.current = rows.length;
      setResult({ read, rows, cursor });
    } catch {
      if (request === latest.current) setLoadMoreError(true);
    } finally {
      if (request === latest.current) {
        appending.current = false;
        setLoadingMore(false);
      }
    }
  }, [current, read]);

  useEffect(() => {
    loaded.current = 0;
    setError(null);
    setLoadMoreError(false);
    if (!enabled) return;
    active.current = read;
    void reload();
    const refresh = () => { if (!document.hidden) void reload(true); };
    const timer = poll ? window.setInterval(refresh, 30_000) : undefined;
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active.current = null;
      latest.current = null;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [enabled, poll, read, refreshKey, reload]);

  const previous = useRef(changeKey);
  useEffect(() => {
    if (previous.current === changeKey) return;
    previous.current = changeKey;
    if (!enabled) return;
    if (!debounceMs) { void reload(true); return; }
    const timer = window.setTimeout(() => void reload(true), debounceMs);
    return () => window.clearTimeout(timer);
  }, [changeKey, debounceMs, enabled, reload]);

  return { sessions: current?.rows ?? [], nextCursor: current?.cursor, loaded: !!current, loading, loadingMore, error, loadMoreError, reload, loadMore };
}
