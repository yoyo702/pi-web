/** Client-safe types for searching message text in Pi, Claude and Codex sessions (lib/message-search.ts searches on the server). */

export type MessageSearchProvider = "pi" | "claude" | "codex";

export interface MessageSearchResult {
  provider: MessageSearchProvider;
  id: string;
  path: string;
  cwd: string;
  projectRoot: string;
  title: string | null;
  lastActive: number;
  /** Messages of the session containing the query. */
  matches: number;
  /** The newest matching message around the match, whitespace collapsed. */
  snippet: string;
  /** Where the query is in `snippet`. */
  match: { start: number; length: number };
  role: "user" | "assistant";
}

export interface MessageSearchResponse {
  results: MessageSearchResult[];
  /** More sessions may match than were read: refine the query. */
  truncated: boolean;
}

export const MESSAGE_QUERY_MAX = 200;

/** Three characters, or two when not ASCII-only (two CJK characters are a word). */
export function messageQueryReady(query: string): boolean {
  const trimmed = query.trim();
  return trimmed.length >= (/[^\x00-\x7f]/.test(trimmed) ? 2 : 3) && trimmed.length <= MESSAGE_QUERY_MAX;
}
