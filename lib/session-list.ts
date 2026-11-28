import type { SessionInfo } from "./types";

export interface SessionLineage {
  isFork: boolean;
  parent: SessionInfo | null;
  root: SessionInfo;
  depth: number;
  missingParent: boolean;
  lineageComplete: boolean;
}

export function getSessionDisplayTitle(session: SessionInfo): string {
  return session.name || session.firstMessage.slice(0, 50) || session.id.slice(0, 12);
}

/** Sessions whose display title or first message contains `query` (case-insensitive). Empty query returns `sessions` unchanged. */
export function filterSessionsByQuery(sessions: SessionInfo[], query: string): SessionInfo[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return sessions;
  return sessions.filter((session) => `${getSessionDisplayTitle(session)} ${session.firstMessage ?? ""}`.toLowerCase().includes(needle));
}

/** Keep the visible ancestry of search hits, without crossing group/project or
 * archive boundaries. `sessions` is already scoped to the current list. */
export function withSessionSearchAncestors(sessions: SessionInfo[], matches: SessionInfo[], scopeOf: (session: SessionInfo) => string): SessionInfo[] {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const included = new Set(matches.map((session) => session.id));
  const visited = new Set<string>();
  for (const match of matches) {
    let current = match;
    const scope = scopeOf(match);
    while (current.parentSessionId && !visited.has(current.id)) {
      visited.add(current.id);
      const parent = byId.get(current.parentSessionId);
      if (!parent || scopeOf(parent) !== scope) break;
      included.add(parent.id);
      current = parent;
    }
  }
  return sessions.filter((session) => included.has(session.id));
}

export function sortSessionsByRecent(sessions: SessionInfo[]): SessionInfo[] {
  return [...sessions].sort((a, b) => {
    const modified = b.modified.localeCompare(a.modified);
    if (modified !== 0) return modified;
    return b.created.localeCompare(a.created) || a.id.localeCompare(b.id);
  });
}

export function resolveSessionLineage(session: SessionInfo, sessions: SessionInfo[] | ReadonlyMap<string, SessionInfo>): SessionLineage {
  const byId: ReadonlyMap<string, SessionInfo> = Array.isArray(sessions)
    ? new Map(sessions.map((candidate) => [candidate.id, candidate]))
    : sessions;
  const directParent = session.parentSessionId ? byId.get(session.parentSessionId) ?? null : null;
  if (!session.parentSessionId) {
    return { isFork: false, parent: null, root: session, depth: 0, missingParent: false, lineageComplete: true };
  }
  if (!directParent) {
    return { isFork: true, parent: null, root: session, depth: 1, missingParent: true, lineageComplete: false };
  }

  let root = directParent;
  let depth = 1;
  let lineageComplete = true;
  const visited = new Set([session.id]);
  while (root.parentSessionId && !visited.has(root.id)) {
    visited.add(root.id);
    const parent = byId.get(root.parentSessionId);
    if (!parent || visited.has(parent.id)) {
      lineageComplete = false;
      break;
    }
    root = parent;
    depth += 1;
  }
  if (root.parentSessionId && visited.has(root.id)) lineageComplete = false;
  return { isFork: true, parent: directParent, root, depth, missingParent: false, lineageComplete };
}
