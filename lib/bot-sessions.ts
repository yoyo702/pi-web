// What a Bot may see of the conversations in its projects, whoever started them: which there are, what
// state they are in, and what was said last. Read-only; starts no session.
/* eslint-disable @typescript-eslint/no-require-imports */
import { realpathSync } from "node:fs";
import { sessionState } from "./bot-engines";
import { listAllSessions, resolveSessionPath } from "./session-reader";
import { readSessionFileEntries } from "./session-file-cache";
import type { BotEngine, BotGrant } from "./bot-types";
import { archivedPiSessionIds } from "./pi-web-archive";
import { listWorktrees } from "./worktree";

export interface ProjectSession { engine: BotEngine; id: string; title: string; project: string; cwd: string; updatedAt: string; state: "running" | "waiting" | "idle" }
export interface SessionMessage { role: "user" | "assistant"; text: string }

const PER_ENGINE = 15;
const WORKTREES = 12;
const MESSAGE = 3_000;
type Listed = { id: string; title?: string | null; /** Codex */ name?: string | null; cwd?: string | null; updatedAt?: string | null };
const titleOf = (session: Listed) => (session.title || session.name || "(无标题)").replace(/\s+/g, " ").slice(0, 120);
const claude = () => require("../server/agents/claude-sessions.cjs") as {
  listSessions(input: { cwd: string; query?: string; limit: number; archived?: boolean }): { sessions: Listed[] };
  requireSession(id: string, cwd: string): Listed;
  readHistory(id: string, cwd: string, page: { before?: string }): { records: { type: string; isMeta?: boolean; parentToolUseId?: string; message?: { content?: unknown } }[]; cursor: string | null };
};
const codex = () => require("../server/agents/codex-sessions.cjs") as {
  listSessions(input: { cwd: string; query?: string; limit: number; archived?: boolean }): Promise<{ sessions: Listed[] }>;
  requireSession(id: string): Promise<Listed & { archived?: boolean }>;
  lastReply(id: string): Promise<string | null>;
  getSessionPreview(id: string): Promise<{ recentMessages: { role: string; text?: string; content?: string }[] }>;
};

const real = (path: string) => { try { return realpathSync(path); } catch { return path; } };
/** Where sessions of a project may run: its folder, by either name when it is reached through a link, and its worktrees. */
async function foldersOf(grant: BotGrant): Promise<string[]> {
  const worktrees = await listWorktrees(grant.projectRoot).then((all) => all.slice(0, WORKTREES).map((worktree) => worktree.path), () => []);
  return [...new Set([grant.projectRoot, real(grant.projectRoot), ...worktrees])];
}

/** Newest first, across engines. One catalog that fails never hides the others. */
export async function listProjectSessions(grants: BotGrant[], filter: { engine?: BotEngine; query?: string; archived?: boolean; limit?: number } = {}): Promise<ProjectSession[]> {
  const { archived = false, limit = PER_ENGINE } = filter;
  const found: ProjectSession[] = [], query = filter.query?.trim().toLowerCase() ?? "";
  const add = (engine: BotEngine, grant: BotGrant, session: Listed) => found.push({ engine, id: session.id, title: titleOf(session), project: grant.label, cwd: session.cwd ?? grant.projectRoot, updatedAt: session.updatedAt ?? "", state: sessionState(engine, session.id) });
  const attempt = async (engine: BotEngine, run: () => Promise<void>) => {
    if (filter.engine && filter.engine !== engine) return;
    try { await run(); } catch (error) { console.warn(`[bots] ${engine} sessions could not be listed: ${error instanceof Error ? error.message : String(error)}`); }
  };
  const places = await Promise.all(grants.map(async (grant) => ({ grant, folders: await foldersOf(grant) })));
  await Promise.all([
    attempt("pi", async () => {
      const byRoot = new Map(places.flatMap(({ grant, folders }) => { const entry = { grant, left: limit }; return folders.map((folder) => [folder, entry] as const); }));
      const putAway = archivedPiSessionIds();
      const sessions = (await listAllSessions()).filter((session) => putAway.has(session.id) === archived).sort((a, b) => b.modified.localeCompare(a.modified));
      for (const session of sessions) {
        const entry = byRoot.get(session.projectRoot ?? session.cwd) ?? byRoot.get(session.cwd);
        const title = session.name || session.firstMessage;
        if (!entry || entry.left <= 0 || (query && !title.toLowerCase().includes(query))) continue;
        entry.left--;
        add("pi", entry.grant, { id: session.id, title, cwd: session.cwd, updatedAt: session.modified });
      }
    }),
    ...places.flatMap(({ grant, folders }) => folders.flatMap((cwd) => [
      attempt("claude", async () => { for (const session of claude().listSessions({ cwd, query, limit, archived }).sessions) add("claude", grant, session); }),
      attempt("codex", async () => { for (const session of (await codex().listSessions({ cwd, query, limit, archived })).sessions) add("codex", grant, session); }),
    ])),
  ]);
  // A linked folder lists the same session under both names.
  const once = [...new Map(found.map((session) => [`${session.engine}:${session.id}`, session])).values()];
  const live = (session: ProjectSession) => session.state === "idle" ? 0 : 1;
  return once.sort((a, b) => live(b) - live(a) || b.updatedAt.localeCompare(a.updatedAt));
}

const textOf = (content: unknown): string => typeof content === "string" ? content
  : Array.isArray(content) ? content.map((block) => block?.type === "text" ? String(block.text ?? "") : "").filter(Boolean).join("\n") : "";

/** The latest prompts and replies, oldest first; tool calls and their output are left out. */
export async function readProjectSession(engine: BotEngine, id: string, cwd: string, limit = 10, max = MESSAGE): Promise<SessionMessage[]> {
  let messages: SessionMessage[] = [];
  const push = (role: string, content: string) => { const text = content.trim(); if (text && (role === "user" || role === "assistant")) messages.push({ role, text: text.length > max ? `${text.slice(0, max)}…` : text }); };
  if (engine === "pi") {
    const file = await resolveSessionPath(id);
    if (!file) throw new Error("没有这个会话");
    for (const entry of readSessionFileEntries(file) as { type: string; message?: { role: string; content?: unknown } }[]) if (entry.type === "message" && entry.message) push(entry.message.role, textOf(entry.message.content));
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
  } else for (const message of (await codex().getSessionPreview(id)).recentMessages) push(message.role, message.text ?? message.content ?? "");
  return messages.slice(-limit);
}

/** What a chat that has come to rest said last, in full up to `max`; null when it did not end with a reply. */
export async function readLastReply(engine: BotEngine, id: string, cwd: string, max: number): Promise<string | null> {
  if (engine === "codex") return (await codex().lastReply(id))?.slice(0, max) ?? null;
  const last = (await readProjectSession(engine, id, cwd, 4, max)).at(-1);
  return last?.role === "assistant" ? last.text : null;
}

/** Finds a session in the granted projects by id; throws when it is somewhere else. */
export async function findProjectSession(grants: BotGrant[], engine: BotEngine, id: string): Promise<ProjectSession & { grant: BotGrant }> {
  const places = await Promise.all(grants.map(async (item) => ({ item, folders: await foldersOf(item) })));
  const inside = (cwd?: string | null, root?: string) => places.find(({ folders }) => folders.some((folder) => folder === root || folder === cwd))?.item;
  let session: Listed | undefined, grant: BotGrant | undefined;
  if (engine === "pi") {
    const found = (await listAllSessions()).find((item) => item.id === id);
    if (found) { session = { id, title: found.name || found.firstMessage, cwd: found.cwd, updatedAt: found.modified }; grant = inside(found.cwd, found.projectRoot); }
  } else if (engine === "codex") {
    session = await codex().requireSession(id).catch(() => undefined);
    grant = inside(session?.cwd);
  } else for (const { item, folder } of places.flatMap(({ item, folders }) => folders.map((folder) => ({ item, folder })))) {
    try { session = { ...claude().requireSession(id, folder), cwd: folder }; grant = item; break; } catch { /* Not in this folder. */ }
  }
  if (!session || !grant) throw new Error(`授权的项目里没有编号为 ${id} 的 ${engine} 会话`);
  return { engine, id, title: titleOf(session), project: grant.label, cwd: session.cwd ?? grant.projectRoot, updatedAt: session.updatedAt ?? "", state: sessionState(engine, id), grant };
}
