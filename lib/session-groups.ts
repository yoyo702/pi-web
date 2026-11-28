import type { SessionInfo } from "./types";

/** Pi-web organization metadata; independent of a session's fork ancestry. */
export interface SessionGroup {
  id: string;
  name: string;
  projectRoot: string;
  sessionIds: string[];
  revision: number;
}

export const SESSION_GROUP_NAME_MAX = 60;
const groupIndexes = new WeakMap<readonly SessionGroup[], Map<string, SessionGroup>>();

export function sessionProjectLabel(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) || path;
}

/** Ignore stale metadata for a session whose actual project has changed. */
export function sessionGroupFor(session: SessionInfo, groups: readonly SessionGroup[]): SessionGroup | undefined {
  // Server list snapshots are immutable. Build once per snapshot rather than
  // scanning every group's membership for every sidebar row and keystroke.
  let index = groupIndexes.get(groups);
  if (!index) {
    index = new Map();
    for (const group of groups) for (const id of group.sessionIds) if (!index.has(id)) index.set(id, group);
    groupIndexes.set(groups, index);
  }
  const group = index.get(session.id);
  return group?.projectRoot === (session.projectRoot ?? session.cwd) ? group : undefined;
}

/** A whole fork tree includes archived descendants and forks assigned to other
 * feature groups, but never follows a link into a different project. */
export function sessionForkSubtree(sessions: readonly SessionInfo[], rootId: string): SessionInfo[] {
  const root = sessions.find((session) => session.id === rootId);
  if (!root) return [];
  const project = root.projectRoot ?? root.cwd;
  const children = new Map<string, SessionInfo[]>();
  for (const session of sessions) {
    if (!session.parentSessionId || (session.projectRoot ?? session.cwd) !== project) continue;
    const siblings = children.get(session.parentSessionId) ?? [];
    siblings.push(session);
    children.set(session.parentSessionId, siblings);
  }
  const result: SessionInfo[] = [];
  const seen = new Set<string>();
  const pending = [root];
  while (pending.length) {
    const session = pending.pop()!;
    if (seen.has(session.id)) continue;
    seen.add(session.id); result.push(session);
    pending.push(...(children.get(session.id) ?? []).slice().reverse());
  }
  return result;
}

export function sessionGroupActivity(sessions: readonly SessionInfo[], runningIds: ReadonlySet<string>, replyIds: ReadonlySet<string>) {
  let running = 0, replyPending = 0;
  const seen = new Set<string>();
  for (const session of sessions) {
    if (seen.has(session.id)) continue;
    seen.add(session.id);
    if (runningIds.has(session.id)) running++;
    else if (replyIds.has(session.id)) replyPending++;
  }
  return { running, replyPending };
}
