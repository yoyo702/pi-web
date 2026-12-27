import { resolve } from "node:path";

type Page = { data: { id: string; path?: string; archived?: boolean }[]; nextCursor?: string | null };
type List = (params: { cursor?: string; limit: number; archived: false }) => Promise<Page>;

// One forward-only catalog scan per search. Parallel file readers share the
// current page. Never use a match from a stale file or a previous search.
export function searchCatalog(list: List, signal: AbortSignal) {
  const paths = new Map<string, string>();
  const seen = new Set<string>();
  let cursor: string | undefined, page: Promise<void> | undefined;
  let done = false,
    partial = false;
  async function advance(deadline: number) {
    const remaining = deadline - Date.now();
    if (remaining <= 0 || signal.aborted || seen.size >= 20) {
      partial = done = true;
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel: () => void = () => {};
    try {
      const stop = new Promise<never>((_, reject) => {
        cancel = () => reject(Error("Search stopped"));
        timer = setTimeout(cancel, remaining);
        signal.addEventListener("abort", cancel, { once: true });
      });
      const result = await Promise.race([list({ cursor, limit: 100, archived: false }), stop]);
      for (const row of result.data) {
        if (row.path && !row.archived) paths.set(row.id, resolve(row.path));
      }
      cursor = result.nextCursor || undefined;
      if (!cursor) done = true;
      else if (seen.has(cursor)) partial = done = true;
      else seen.add(cursor);
    } catch {
      partial = done = true;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
    }
  }
  return {
    async accepts(hit: { id: string; path: string }, deadline: number) {
      while (!paths.has(hit.id) && !done) {
        page ??= advance(deadline).finally(() => {
          page = undefined;
        });
        await page;
      }
      return !signal.aborted && paths.get(hit.id) === resolve(hit.path);
    },
    partial: () => partial,
  };
}
