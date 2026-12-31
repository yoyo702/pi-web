// What a Bot may see of the conversations in its projects, whoever started them: which there are, what
// state they are in, and what was said last. Read-only; starts no session.
/* eslint-disable @typescript-eslint/no-require-imports */
import { realpathSync } from "node:fs";
import { sessionState } from "./bot-engines";
import { listPiSessions, readActiveConversation, resolveSessionPath } from "./session-reader";
import type { SessionInfo } from "./types";
import type { BotEngine, BotGrant, BotToolStep, BotWork } from "./bot-types";
import { listWorktrees } from "./worktree";

export interface ProjectSession { engine: BotEngine; id: string; title: string; project: string; cwd: string; updatedAt: string; state: "running" | "waiting" | "idle";
  /** The worker is live but has no readable transcript yet. Never used to adopt a session. */
  transcript?: "pending"; recentTools?: BotToolStep[]; quietSince?: number;
}
export interface SessionMessage { role: "user" | "assistant"; text: string }

const PER_ENGINE = 15;
const WORKTREES = 12;
const MESSAGE = 3_000;
type Listed = { id: string; runtime?: { state: string } | null; title?: string | null; /** Codex */ name?: string | null; cwd?: string | null; updatedAt?: string | null };
const titleOf = (session: Listed) => (session.title || session.name || "(无标题)").replace(/\s+/g, " ").slice(0, 120);
const claude = () => require("../server/agents/claude-sessions.cjs") as {
  requireSession(id: string, cwd: string): Listed;
  readHistory(id: string, cwd: string, page: { before?: string }): { records: { type: string; isMeta?: boolean; parentToolUseId?: string; message?: { content?: unknown } }[]; cursor: string | null };
};
const codex = () => require("../server/agents/codex-sessions.cjs") as {
  withSummary(session: Listed): Listed;
  requireSession(id: string): Promise<Listed & { archived?: boolean }>;
  lastReply(id: string): Promise<string | null>;
  getSessionPreview(id: string, options: { cwd: string; limit: number }): Promise<{ recentMessages: { role: string; text?: string; content?: string }[] }>;
};

const real = (path: string) => { try { return realpathSync(path); } catch { return path; } };
type Filter = { engine?: BotEngine; query?: string; archived?: boolean; limit?: number; onlyRoot?: boolean; exclude?: (id: string) => boolean };
type CliEngine = Exclude<BotEngine, "pi">;
const { hidden } = require("../server/bot-session-index.cjs");
const { listSessionPage } = require("../server/agents/session-reads.cjs") as {
  listSessionPage(engine: CliEngine, input: { cwd: string; query?: string; limit: number; archived: boolean; cursor?: string }): Promise<{ sessions: Listed[]; nextCursor?: string | null }>;
};

/** Listing and lookup must grant exactly the same folders. Git also lists its parent
 * repository's worktrees from a subdirectory, which does not authorize those roots. */
async function grantedPlaces(grants: BotGrant[], onlyRoot = false) {
  return Promise.all(grants.filter((grant) => !grant.machine).map(async (grant) => {
    const root = real(grant.projectRoot);
    const folders = new Set([grant.projectRoot, root]);
    if (!onlyRoot) {
      const trees = await listWorktrees(root).catch(() => []);
      if (trees.some((tree) => tree.path === root)) {
        for (const tree of trees) folders.add(tree.path);
      }
    }
    return { grant, folders };
  }));
}

function projectSession(engine: BotEngine, grant: BotGrant, session: Listed): ProjectSession {
  return { engine, id: session.id, title: titleOf(session), project: grant.label, cwd: session.cwd || grant.projectRoot,
    updatedAt: session.updatedAt ?? "", state: sessionState(engine, session.id, session.runtime) };
}

const piRow = (s: SessionInfo): Listed =>
  ({ id: s.id, title: s.name || s.firstMessage, cwd: s.cwd, updatedAt: s.modified });

/** Newest first, across engines. One catalog that fails never hides the others. */
export async function listProjectSessions(grants: BotGrant[], filter: Filter = {}): Promise<ProjectSession[]> {
  const { archived = false, limit = PER_ENGINE, exclude } = filter;
  const places = await grantedPlaces(grants, filter.onlyRoot);
  if (!places.length || limit <= 0) return [];
  const query = filter.query?.trim().toLowerCase() ?? "";
  const found = new Map<string, ProjectSession>();
  const attempt = async (engine: BotEngine, run: () => Promise<void>) => {
    if (filter.engine && filter.engine !== engine) return;
    try { await run(); } catch (error) { console.warn(`[bots] ${engine} sessions could not be listed: ${error instanceof Error ? error.message : String(error)}`); }
  };
  async function readPages(engine: CliEngine, grant: BotGrant, cwd: string) {
    // A page may contain only workers. Continue through the native cursor until the
    // requested number of visible chats is reached. Never chase a repeated cursor.
    let cursor: string | undefined, left = limit;
    const seen = new Set<string>();
    do {
      const page = await listSessionPage(engine, { cwd, query, limit: Math.min(100, Math.max(20, limit)), archived, cursor });
      for (const session of page.sessions) {
        if (session.cwd ? session.cwd !== cwd : engine === "codex") continue;
        if (exclude?.(session.id)) continue;
        const key = `${engine}:${session.id}`;
        if (found.has(key)) continue;
        found.set(key, projectSession(engine, grant, { ...session, cwd: session.cwd || cwd }));
        if (--left === 0) break;
      }
      if (!page.nextCursor || seen.has(page.nextCursor)) break;
      cursor = page.nextCursor;
      seen.add(cursor);
    } while (left > 0);
  }

  await Promise.all([
    attempt("pi", async () => {
      const byFolder = new Map(places.flatMap(({ grant, folders }) => {
        const entry = { grant, left: limit };
        return [...folders].map((folder) => [folder, entry] as const);
      }));
      const sessions = (await listPiSessions()).filter((s) => !!s.archived === archived).sort((a, b) => b.modified.localeCompare(a.modified));
      for (const session of sessions) {
        const entry = byFolder.get(session.cwd);
        if (hidden(session.id) || !entry || entry.left <= 0 || exclude?.(session.id)) continue;
        const row = piRow(session);
        if (query && ![session.name, session.firstMessage, session.id].some((field) => field?.toLowerCase().includes(query))) continue;
        entry.left--;
        found.set(`pi:${row.id}`, projectSession("pi", entry.grant, row));
      }
    }),
    // Only CLI listing needs a separate catalog request per folder.
    ...places.flatMap(({ grant, folders }) => [...folders].slice(0, WORKTREES).flatMap((cwd) => [
      attempt("claude", () => readPages("claude", grant, cwd)),
      attempt("codex", () => readPages("codex", grant, cwd)),
    ])),
  ]);
  const live = (session: ProjectSession) => session.state === "idle" ? 0 : 1;
  return [...found.values()].sort((a, b) => live(b) - live(a) || b.updatedAt.localeCompare(a.updatedAt));
}

const textOf = (content: unknown): string => typeof content === "string" ? content
  : Array.isArray(content) ? content.map((block) => block?.type === "text" ? String(block.text ?? "") : "").filter(Boolean).join("\n") : "";

/** The latest prompts and replies, oldest first; tool calls and their output are left out. */
export async function readProjectSession(engine: BotEngine, id: string, cwd: string, limit = 10, max = MESSAGE): Promise<SessionMessage[]> {
  if (limit <= 0) return [];
  let messages: SessionMessage[] = [];
  const push = (role: string, content: string) => { const text = content.trim(); if (text && (role === "user" || role === "assistant")) messages.push({ role, text: text.length > max ? `${text.slice(0, max)}…` : text }); };
  if (engine === "pi") {
    const file = await resolveSessionPath(id);
    if (!file) throw new Error("没有这个会话");
    for (const message of readActiveConversation(file, id, cwd)) push(message.role, textOf(message.content));
  } else if (engine === "claude") {
    let before: string | undefined;
    const pages: SessionMessage[][] = [];
    // A page of a tool-heavy turn can hold no text at all.
    for (let page = 0; page < 8 && pages.flat().length < limit; page++) {
      const { records, cursor } = claude().readHistory(id, cwd, { before });
      messages = [];
      for (const record of records) if (!record.isMeta && !record.parentToolUseId) push(record.type, textOf(record.message?.content));
      pages.unshift(messages);
      if (!cursor) break;
      before = cursor;
    }
    messages = pages.flat();
  } else for (const message of (await codex().getSessionPreview(id, { cwd, limit })).recentMessages) push(message.role, message.text ?? message.content ?? "");
  return messages.slice(-limit);
}

/** What a chat that has come to rest said last, in full up to `max`; null when it did not end with a reply. */
export async function readLastReply(engine: BotEngine, id: string, cwd: string, max: number): Promise<string | null> {
  if (engine === "codex") return (await codex().lastReply(id))?.slice(0, max) ?? null;
  const last = (await readProjectSession(engine, id, cwd, 4, max)).at(-1);
  return last?.role === "assistant" ? last.text : null;
}

/** Finds a session in the granted projects by id; throws when it is somewhere else. */
export async function findProjectSession(grants: BotGrant[], engine: BotEngine, id: string,
  live?: () => BotWork | undefined): Promise<ProjectSession & { grant: BotGrant }> {
  if (hidden(id)) throw new Error("会话仅在所属 Bot 的 Tasks 中可见");
  const places = await grantedPlaces(grants);
  if (engine === "claude") {
    for (const { grant, folders } of places) for (const cwd of folders) {
      let session: Listed;
      try { session = claude().requireSession(id, cwd); }
      catch { continue; }
      return { ...projectSession(engine, grant, { ...session, cwd }), grant };
    }
  } else if (places.length) {
    const locate = (cwd?: string | null) => places.find(({ folders }) => cwd && folders.has(cwd))?.grant;
    if (engine === "pi") {
      const session = (await listPiSessions()).find((item) => item.id === id);
      const grant = locate(session?.cwd);
      if (grant && session) return { ...projectSession(engine, grant, piRow(session)), grant };
    } else {
      const session = await codex().requireSession(id).catch(() => undefined);
      const grant = locate(session?.cwd);
      if (grant && session) return { ...projectSession(engine, grant, codex().withSummary(session)), grant };
    }
  }
  // Pi may not create a file until the first response. Resolve the task again
  // after asynchronous discovery, using the same project/worktree boundary.
  const work = live?.();
  if (work && work.sessionId === id && work.engine === engine && work.cwd && !work.machine &&
      !work.adopted && !work.takeover && !work.privateChat && !work.stopWanted && !work.once &&
      (work.status === "running" || work.status === "waiting_user") && !hidden(id)) {
    const cwd = work.cwd;
    const place = places.find(({ grant, folders }) => grant.projectRoot === work.projectRoot && folders.has(cwd));
    if (place) {
      const recentTools = work.recentTools;
      const last = Math.max(work.runAt ?? work.createdAt, work.askedAt ?? 0, recentTools?.at(-1)?.at ?? 0);
      return { engine, id, cwd, grant: place.grant, project: place.grant.label, title: work.title,
        state: work.status === "waiting_user" ? "waiting" : "running", updatedAt: new Date(last).toISOString(),
        transcript: "pending", recentTools, quietSince: work.quietSince };
    }
  }
  throw new Error(`授权的项目里没有编号为 ${id} 的 ${engine} 会话`);
}
