import { workspaceService, standalone } from "@/lib/workspace-scope";
import type { FavoriteConversation } from "./pi-web-archive";
import type { ActivityTarget } from "./rail-activity";
import type { SessionInfo } from "./types";
import type { WorkspaceStatusSnapshot } from "./workspace-status-store";

export const RECENT_CONVERSATION_LIMIT = 20;
/** Most removed conversations remembered; the oldest are forgotten first. */
export const HIDDEN_CONVERSATION_LIMIT = 200;
const FETCH_LIMIT_MAX = 200;
/** Sessions of Bots that may lie between the user's own. */
const BOT_WORK_SPARE = 50;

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
  /** Started by a Bot for its work: found by a search, but not among what the user did last. */
  botWork?: true;
  /** Neither started nor gone on with in TianForge: the same. */
  elsewhere?: true;
  target: ActivityTarget;
}

/** The fields read from `/api/claude/sessions` and `/api/codex/sessions`. */
export interface ClaudeSessionSummary { id: string; title: string; firstMessage: string | null; cwd: string | null; projectRoot?: string; updatedAt: string; runtime?: { owner: string; state: string } | null; bot?: object; here?: boolean }
export interface CodexSessionSummary { id: string; name: string; cwd: string | null; projectRoot?: string; updatedAt: string; runtime?: { owner?: string; state?: string } | null; bot?: object; here?: boolean }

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
    updatedAt: time(session.modified), ...(session.bot ? { botWork: true } : session.here === false ? { elsewhere: true } : {}),
    target: { kind: "pi", id: session.id, session },
  };
}

/** Sessions without a recorded folder can't be opened. */
export function claudeConversation(session: ClaudeSessionSummary): RecentConversation | null {
  if (!session.cwd) return null;
  const cwd = session.cwd;
  const title = firstLine(session.title) || firstLine(session.firstMessage) || "Untitled session";
  return {
    key: `claude:${session.id}`, kind: "claude", id: session.id, title, cwd,
    ...(session.projectRoot ? { projectRoot: session.projectRoot } : {}),
    updatedAt: time(session.updatedAt), ...(session.bot ? { botWork: true } : session.here === false ? { elsewhere: true } : {}),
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
    updatedAt: time(session.updatedAt), ...(session.bot ? { botWork: true } : session.here === false ? { elsewhere: true } : {}),
    ...(session.runtime?.owner === "terminal" ? { terminalRunning: true } : {}),
    target: { kind: "codex", id: session.id, cwd: session.cwd },
  };
}

/**
 * A session found in its file (usage, message search) as a list row. The Pi
 * session is enough to open it; the opener refreshes it from the session list.
 */
export function sessionFileConversation(session: { provider: ConversationKind; id: string; path: string; cwd: string; projectRoot: string; title: string | null; lastActive: number }): RecentConversation {
  const title = session.title || "Untitled session";
  const base = { key: `${session.provider}:${session.id}`, id: session.id, title, cwd: session.cwd, ...(session.projectRoot ? { projectRoot: session.projectRoot } : {}), updatedAt: session.lastActive };
  if (session.provider === "pi") return { ...base, kind: "pi", target: { kind: "pi", id: session.id, session: { path: session.path, id: session.id, cwd: session.cwd, created: "", modified: "", messageCount: 0, firstMessage: title, ...(session.projectRoot ? { projectRoot: session.projectRoot } : {}) } } };
  if (session.provider === "claude") return { ...base, kind: "claude", target: { kind: "claude", id: session.id, cwd: session.cwd, title } };
  return { ...base, kind: "codex", target: { kind: "codex", id: session.id, cwd: session.cwd } };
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

/**
 * The quick switcher's conversations: with no query the active project's (all
 * of them without one), otherwise those of any project whose title or project
 * folder name contains the query. Newest first.
 */
export function matchConversations(conversations: RecentConversation[], query: string, active: { cwd: string | null; projectRoot: string | null }, limit = RECENT_CONVERSATION_LIMIT): RecentConversation[] {
  const needle = query.trim().toLowerCase();
  const folderName = (conversation: RecentConversation) => (conversation.projectRoot ?? conversation.cwd).split("/").filter(Boolean).at(-1) ?? "";
  const own = conversations.filter((conversation) => !conversation.botWork && !conversation.elsewhere);
  const matches = needle
    ? conversations.filter((conversation) => `${conversation.title}\n${folderName(conversation)}`.toLowerCase().includes(needle))
    : active.cwd ? own.filter((conversation) => conversation.cwd === active.cwd || (active.projectRoot !== null && (conversation.projectRoot ?? conversation.cwd) === active.projectRoot)) : own;
  return [...matches].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
}

/**
 * Starred conversations as list rows, most recently active first: the loaded
 * conversation when a source returned it (archived ones too), else the stored
 * snapshot for Claude and Codex, which open by id and folder. A starred Pi
 * session its source didn't return was deleted or can't be opened, so it is
 * left out.
 */
export function resolveFavorites(favorites: readonly FavoriteConversation[], loaded: readonly RecentConversation[]): RecentConversation[] {
  const byKey = new Map(loaded.map((conversation) => [conversation.key, conversation]));
  return favorites.flatMap((favorite): RecentConversation[] => {
    const known = byKey.get(`${favorite.kind}:${favorite.id}`);
    if (known) return [known];
    if (favorite.kind === "pi") return [];
    const base = { key: `${favorite.kind}:${favorite.id}`, id: favorite.id, title: favorite.title || "Untitled session", cwd: favorite.cwd, ...(favorite.projectRoot ? { projectRoot: favorite.projectRoot } : {}), updatedAt: 0 };
    return [favorite.kind === "claude"
      ? { ...base, kind: "claude", target: { kind: "claude", id: favorite.id, cwd: favorite.cwd, title: base.title } }
      : { ...base, kind: "codex", target: { kind: "codex", id: favorite.id, cwd: favorite.cwd } }];
  }).sort((a, b) => b.updatedAt - a.updatedAt);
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

export const recentListFor = workspaceService(scope => {
  const { fetch } = scope;
  /**
   * The newest conversations of every kind and project, leaving out removed
   * ones, archived Pi sessions and those of `archivedProjects` (project roots): `limit` in all, or with `perKind` `limit` of each kind (so many of
   * one kind can't crowd out the others). Starred ones (`favorites`) also come
   * back in `favorites`, whatever their project or age; the caller leaves them
   * out of the recent rows while they are starred. A source that fails is left
   * out and named in `failed`.
   */
  async function loadRecentConversations(options: { fetchImpl?: typeof fetch; signal?: AbortSignal; limit?: number; hidden?: HiddenConversations; perKind?: boolean; archivedProjects?: ReadonlySet<string>; favorites?: readonly FavoriteConversation[] } = {}): Promise<{ conversations: RecentConversation[]; favorites: RecentConversation[]; failed: ConversationKind[] }> {
    const fetchImpl = options.fetchImpl ?? fetch;
    const limit = options.limit ?? RECENT_CONVERSATION_LIMIT;
    const hidden = options.hidden ?? {};
    const favorites = options.favorites ?? [];
    const archivedProjects = options.archivedProjects ?? new Set<string>();
    // Removed and starred conversations may all come from one source; ask each for enough to still fill the list.
    // Archived projects can hold any number of the newest conversations: fetch the most.
    const fetchLimit = String(archivedProjects.size ? FETCH_LIMIT_MAX : Math.min(FETCH_LIMIT_MAX, limit + Object.keys(hidden).length + favorites.length + BOT_WORK_SPARE));
    const archivedPi = new Set<string>();
    const sources: Array<[ConversationKind, Promise<RecentConversation[]>]> = [
      ["pi", getJson<{ sessions: SessionInfo[] }>(fetchImpl, "/api/sessions", options.signal).then(({ sessions }) => sessions.map((session) => {
        if (session.archived) archivedPi.add(`pi:${session.id}`);
        return piConversation(session);
      }))],
      ["codex", getJson<{ sessions: CodexSessionSummary[] }>(fetchImpl, `/api/codex/sessions?${new URLSearchParams({ limit: fetchLimit })}`, options.signal).then(({ sessions }) => sessions.flatMap((session) => codexConversation(session) ?? []))],
      ["claude", getJson<{ sessions: ClaudeSessionSummary[] }>(fetchImpl, `/api/claude/sessions?${new URLSearchParams({ all: "true", limit: fetchLimit })}`, options.signal).then(({ sessions }) => sessions.flatMap((session) => claudeConversation(session) ?? []))],
    ];
    const settled = await Promise.allSettled(sources.map(([, promise]) => promise));
    const failed = sources.flatMap(([kind], index) => settled[index].status === "rejected" ? [kind] : []);
    const loaded = settled.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
    const starred = resolveFavorites(favorites.filter((favorite) => !failed.includes(favorite.kind)), loaded.flat());
    const lists = loaded.map((list) => list.filter((conversation) => (options.perKind || (!conversation.botWork && !conversation.elsewhere)) && !archivedPi.has(conversation.key) && !archivedProjects.has(conversation.projectRoot ?? conversation.cwd)));
    const conversations = options.perKind
      ? mergeRecentConversations(lists.map((list) => mergeRecentConversations([list], limit, hidden)), Infinity)
      : mergeRecentConversations(lists, limit, hidden);
    return { conversations, favorites: starred, failed };
  }

  return { loadRecentConversations };
});

export const { loadRecentConversations } = recentListFor(standalone);
