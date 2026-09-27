import type { ProjectWorkspace } from "./project-workspaces";
import type { ActivityTarget } from "./rail-activity";
import type { SessionInfo } from "./types";
import type { WorkspaceStatusSnapshot } from "./workspace-status-store";

export const RECENT_CONVERSATION_LIMIT = 20;
/** Most removed conversations remembered; the oldest are forgotten first. */
export const HIDDEN_CONVERSATION_LIMIT = 200;
const FETCH_LIMIT_MAX = 200;

/** Conversations removed from the recent list: key -> last activity when removed. */
export type HiddenConversations = Record<string, number>;

/** Removed until the conversation has newer activity. */
export function isHiddenConversation(conversation: RecentConversation, hidden: HiddenConversations): boolean {
  const removedAt = hidden[conversation.key];
  return removedAt !== undefined && conversation.updatedAt <= removedAt;
}

/** Adds a removal, keeping the newest `HIDDEN_CONVERSATION_LIMIT`. */
export function hideConversation(hidden: HiddenConversations, conversation: RecentConversation): HiddenConversations {
  const entries = Object.entries({ ...hidden, [conversation.key]: conversation.updatedAt });
  return Object.fromEntries(entries.sort((a, b) => b[1] - a[1]).slice(0, HIDDEN_CONVERSATION_LIMIT));
}

export type ConversationKind = "pi" | "claude" | "codex";

/** One Pi session, Claude session or Codex thread in the activity center's recent list. */
export interface RecentConversation {
  key: string;
  kind: ConversationKind;
  id: string;
  title: string;
  cwd: string;
  projectRoot?: string;
  updatedAt: number;
  /** A Claude or Codex session a terminal is resuming; the status stream only knows chat processes. */
  terminalRunning?: boolean;
  target: ActivityTarget;
}

/** The fields read from `/api/claude/sessions` and `/api/codex/sessions`. */
export interface ClaudeSessionSummary { id: string; title: string; firstMessage: string | null; cwd: string | null; updatedAt: string; runtime?: { owner: string; state: string } | null }
export interface CodexSessionSummary { id: string; name: string; cwd: string | null; projectRoot?: string; updatedAt: string; runtime?: { owner?: string; state?: string } | null }

const time = (value: string | undefined | null) => {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
};

const firstLine = (text: string | null | undefined) => (text ?? "").trim().split("\n")[0];

export function piConversation(session: SessionInfo): RecentConversation {
  return {
    key: `pi:${session.id}`, kind: "pi", id: session.id,
    title: firstLine(session.name) || firstLine(session.firstMessage) || "Untitled session",
    cwd: session.cwd, ...(session.projectRoot ? { projectRoot: session.projectRoot } : {}),
    updatedAt: time(session.modified),
    target: { kind: "pi", id: session.id, session },
  };
}

/** `queriedCwd` stands in for sessions without a recorded cwd. */
export function claudeConversation(session: ClaudeSessionSummary, queriedCwd: string): RecentConversation {
  const cwd = session.cwd || queriedCwd;
  const title = firstLine(session.title) || firstLine(session.firstMessage) || "Untitled session";
  return {
    key: `claude:${session.id}`, kind: "claude", id: session.id, title, cwd,
    updatedAt: time(session.updatedAt),
    ...(session.runtime?.owner === "terminal" && session.runtime.state === "running" ? { terminalRunning: true } : {}),
    target: { kind: "claude", id: session.id, cwd, title },
  };
}

/** The server always names a thread (falling back to its first message); threads without a folder can't be opened. */
export function codexConversation(session: CodexSessionSummary): RecentConversation | null {
  if (!session.cwd) return null;
  return {
    key: `codex:${session.id}`, kind: "codex", id: session.id,
    title: firstLine(session.name) || "Untitled session",
    cwd: session.cwd, ...(session.projectRoot ? { projectRoot: session.projectRoot } : {}),
    updatedAt: time(session.updatedAt),
    ...(session.runtime?.owner === "terminal" ? { terminalRunning: true } : {}),
    target: { kind: "codex", id: session.id, cwd: session.cwd },
  };
}

/** Newest first, one entry per conversation, without removed ones, at most `limit`. */
export function mergeRecentConversations(lists: RecentConversation[][], limit = RECENT_CONVERSATION_LIMIT, hidden: HiddenConversations = {}): RecentConversation[] {
  const byKey = new Map<string, RecentConversation>();
  for (const conversation of lists.flat()) {
    const known = byKey.get(conversation.key);
    if (!known || known.updatedAt < conversation.updatedAt) byKey.set(conversation.key, conversation);
  }
  return [...byKey.values()].filter((conversation) => !isHiddenConversation(conversation, hidden)).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
}

/** "working" or "approval" while the conversation runs, from the live status stream; null otherwise. */
export function conversationState(conversation: RecentConversation, snapshot: Pick<WorkspaceStatusSnapshot, "runningSessionIds" | "codexRuntimes" | "claudeRuntimes">): "working" | "approval" | null {
  const fromRuntime = (state: string | undefined) => state === "approval" ? "approval" : state === "running" ? "working" : null;
  if (conversation.kind === "pi") return snapshot.runningSessionIds?.includes(conversation.id) ? "working" : null;
  const chat = conversation.kind === "codex"
    ? snapshot.codexRuntimes?.find((runtime) => runtime.threadId === conversation.id)?.state
    : snapshot.claudeRuntimes?.find((runtime) => runtime.sessionId === conversation.id)?.state;
  return fromRuntime(chat) ?? (conversation.terminalRunning ? "working" : null);
}

async function getJson<T>(fetchImpl: typeof fetch, url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetchImpl(url, { signal, cache: "no-store" });
  if (!response.ok) throw new Error(`${url} failed (${response.status})`);
  return await response.json() as T;
}

/**
 * The newest conversations of every kind: Pi sessions and Codex threads of all
 * projects, Claude sessions of the open workspaces (Claude's list needs a
 * folder), leaving out removed ones. A source that fails is left out and named
 * in `failed`.
 */
export async function loadRecentConversations(workspaces: ProjectWorkspace[], options: { fetchImpl?: typeof fetch; signal?: AbortSignal; limit?: number; hidden?: HiddenConversations } = {}): Promise<{ conversations: RecentConversation[]; failed: ConversationKind[] }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const limit = options.limit ?? RECENT_CONVERSATION_LIMIT;
  const hidden = options.hidden ?? {};
  // Removed conversations may all come from one source; ask each for enough to still fill the list.
  const fetchLimit = String(Math.min(FETCH_LIMIT_MAX, limit + Object.keys(hidden).length));
  const claudeFolders = [...new Set(workspaces.flatMap((workspace) => [workspace.projectRoot, workspace.cwd]).filter(Boolean))];
  const sources: Array<[ConversationKind, Promise<RecentConversation[]>]> = [
    ["pi", getJson<{ sessions: SessionInfo[] }>(fetchImpl, "/api/sessions", options.signal).then(({ sessions }) => sessions.map(piConversation))],
    ["codex", getJson<{ sessions: CodexSessionSummary[] }>(fetchImpl, `/api/codex/sessions?${new URLSearchParams({ limit: fetchLimit })}`, options.signal).then(({ sessions }) => sessions.flatMap((session) => codexConversation(session) ?? []))],
    ["claude", Promise.allSettled(claudeFolders.map((cwd) => getJson<{ sessions: ClaudeSessionSummary[] }>(fetchImpl, `/api/claude/sessions?${new URLSearchParams({ cwd, limit: fetchLimit })}`, options.signal)
      .then(({ sessions }) => sessions.map((session) => claudeConversation(session, cwd)))))
      .then((results) => {
        // One folder failing (e.g. no longer authorized) only drops that folder.
        if (results.length > 0 && results.every((result) => result.status === "rejected")) throw (results[0] as PromiseRejectedResult).reason;
        return results.flatMap((result) => result.status === "fulfilled" ? result.value : []);
      })],
  ];
  const settled = await Promise.allSettled(sources.map(([, promise]) => promise));
  const failed = sources.flatMap(([kind], index) => settled[index].status === "rejected" ? [kind] : []);
  const lists = settled.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
  return { conversations: mergeRecentConversations(lists, limit, hidden), failed };
}
