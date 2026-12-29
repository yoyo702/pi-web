"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { buildAtInsertText, buildEntriesFromFiles, extractAtQuery, filterFileEntries, type AtQueryMatch, type FileIndexEntry } from "@/lib/file-fuzzy";

/** The server keeps its index this long, so asking again sooner brings nothing new. */
const FRESH = 10_000;

/** The files a `@` before the caret can mean. Nothing without a folder. */
export function useFileMention(cwd: string | null | undefined) {
  const { fetch } = useWorkspaceScope();
  const [query, setQuery] = useState<AtQueryMatch | null>(null);
  const [closed, setClosed] = useState(false);
  const [index, setIndex] = useState<{ cwd: string; entries: FileIndexEntry[]; truncated: boolean } | null>(null);
  const [loading, setLoading] = useState(false);
  const [remote, setRemote] = useState<{ cwd: string; query: string; matches: FileIndexEntry[] } | null>(null);
  const read = useRef<{ cwd: string; at: number } | null>(null), reading = useRef<string | null>(null);

  const text = query?.query ?? null, token = query && `${query.start}:${query.quoted ? 1 : 0}:${query.query}`;
  // Escape closes it, the next letter opens it again.
  useEffect(() => setClosed(false), [token]);
  /** Looks at the text before the caret; after every change and caret move. */
  const look = useCallback((value: string, caret: number | null) => setQuery(cwd ? extractAtQuery(value.slice(0, caret ?? value.length)) : null), [cwd]);

  const active = query !== null;
  useEffect(() => {
    if (!active || !cwd || reading.current === cwd || (read.current?.cwd === cwd && Date.now() - read.current.at < FRESH)) return;
    reading.current = cwd;
    setLoading(true);
    fetch(`/api/file-index?cwd=${encodeURIComponent(cwd)}`)
      .then((response) => { if (!response.ok) throw new Error(`file index failed: ${response.status}`); return response.json() as Promise<{ files?: string[]; truncated?: boolean }>; })
      .then((data) => { setIndex({ cwd, entries: buildEntriesFromFiles(data.files ?? []), truncated: !!data.truncated }); read.current = { cwd, at: Date.now() }; })
      // What was read before stays; the next time it opens tries again.
      .catch(() => { read.current = null; })
      .finally(() => { reading.current = null; setLoading(false); });
  }, [active, cwd, fetch]);

  // A cut-off index cannot name deep files: the server searches all of them, and the local matches show until it answers.
  const deep = !!text && !!index?.truncated && index.cwd === cwd;
  useEffect(() => {
    if (!deep || !cwd || !text) return;
    const timer = setTimeout(() => {
      fetch(`/api/file-index?cwd=${encodeURIComponent(cwd)}&q=${encodeURIComponent(text)}`)
        .then((response) => { if (!response.ok) throw new Error(`file search failed: ${response.status}`); return response.json() as Promise<{ matches?: FileIndexEntry[] }>; })
        .then((data) => setRemote({ cwd, query: text, matches: data.matches ?? [] }))
        .catch(() => { /* The next letter tries again. */ });
    }, 150);
    return () => clearTimeout(timer);
  }, [cwd, deep, fetch, text]);

  const local = useMemo(() => text !== null && index && index.cwd === cwd ? filterFileEntries(index.entries, text) : [], [cwd, index, text]);
  const answered = deep && remote?.cwd === cwd && remote.query === text;
  return {
    /** The token itself, or null without one. */
    token,
    open: active && !closed,
    matches: answered ? remote.matches : local,
    note: loading && index?.cwd !== cwd ? "Loading files…" : deep && !answered ? "Searching all files…" : index?.truncated && !text ? "Type to search all files" : undefined,
    look,
    close: useCallback(() => setClosed(true), []),
    clear: useCallback(() => setQuery(null), []),
    /** The text with the token replaced, and where the caret goes. A folder keeps its token open. */
    complete(entry: FileIndexEntry, value: string, caret: number): { value: string; caret: number } | null {
      if (!query) return null;
      const before = value.slice(0, query.start), rest = value.slice(caret), insert = buildAtInsertText(entry.path, entry.isDir, query.quoted);
      // What is inserted brings its own closing quote.
      const next = before + insert.text + (query.quoted && rest.startsWith('"') ? rest.slice(1) : rest), at = before.length + insert.cursorOffset;
      setQuery(extractAtQuery(next.slice(0, at)));
      return { value: next, caret: at };
    },
  };
}
