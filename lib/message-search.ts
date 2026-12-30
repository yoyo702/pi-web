import { sessionIndex } from "./bot-store";
import { execFile } from "child_process";
import { createReadStream } from "fs";
import { stat } from "fs/promises";
import { basename, join } from "path";
import { createInterface } from "readline";
import { promisify } from "util";
import type { MessageSearchProvider, MessageSearchResponse, MessageSearchResult } from "./message-search-summary";
import { firstLine, record, textOf, type SessionRoots } from "./session-records";

const execFileAsync = promisify(execFile);
const RESULT_LIMIT = 30;
const FILES_READ_LIMIT = 150;
const READ_CONCURRENCY = 4;
/** No new file is started after this; a common word can match most of the gigabytes. */
const READ_TIME_LIMIT_MS = 2500;
const SNIPPET_BEFORE = 40;
const SNIPPET_AFTER = 90;
/** Records read for a session's folder and title before only lines holding the query are parsed. */
const HEADER_LINES = 200;
/** Text Claude Code puts in a user turn: nothing but `<command-name>`, `<local-command-stdout>`, `<system-reminder>`… blocks. */
const INJECTED_TEXT = /^(?:\s*<([a-z]+(?:-[a-z]+)+)\b[^>]*>[\s\S]*?<\/\1>)+\s*$/;

/** The folders to search and the CLI whose sessions they hold. */
function searchFolders(roots: SessionRoots): { provider: MessageSearchProvider; dir: string }[] {
  return [
    { provider: "pi", dir: join(roots.pi, "sessions") },
    { provider: "claude", dir: join(roots.claude, "projects") },
    { provider: "codex", dir: join(roots.codex, "sessions") },
  ];
}

/**
 * Session files whose raw JSON contains `needle` (JSON-escaped, any case):
 * `git grep` reads the gigabytes of tool output far faster than parsing
 * would; what matched is then checked against the message text only.
 */
async function candidateFiles(folders: ReturnType<typeof searchFolders>, needle: string, signal?: AbortSignal) {
  let failed = false;
  const found = await Promise.all(folders.map(async ({ provider, dir }) => {
    // That CLI isn't used here.
    if (!(await stat(dir).catch(() => null))?.isDirectory()) return [];
    try {
      const { stdout } = await execFileAsync("git", ["-C", dir, "grep", "--no-index", "-l", "-z", "-F", "-i", "-e", needle, "--", "*.jsonl"], { signal, maxBuffer: 16 * 1024 * 1024, timeout: 30_000 });
      return stdout.split("\0").filter(Boolean)
        // Claude subagents' work shows in their parent session.
        .filter((path) => !path.includes("/subagents/"))
        .map((path) => ({ provider, path: join(dir, path) }));
    } catch (error) {
      if (signal?.aborted) throw error;
      // Exit 1: nothing matched. Anything else (no git, too slow) leaves this folder unsearched.
      if ((error as { code?: unknown }).code !== 1) failed = true;
      return [];
    }
  }));
  const files = await Promise.all(found.flat().map(async (file) => {
    try { return { ...file, mtimeMs: (await stat(file.path)).mtimeMs }; } catch { return null; }
  }));
  return { failed, files: files.filter((file) => file !== null).sort((a, b) => b.mtimeMs - a.mtimeMs) };
}

/** `text` around the first `query` (lower-cased) in it, or null. */
export function messageSnippet(text: string, query: string): { snippet: string; match: { start: number; length: number } } | null {
  const flat = text.replace(/\s+/g, " ").trim();
  const at = flat.toLowerCase().indexOf(query);
  if (at < 0) return null;
  const start = Math.max(0, at - SNIPPET_BEFORE);
  const end = Math.min(flat.length, at + query.length + SNIPPET_AFTER);
  const prefix = start > 0 ? "…" : "";
  return { snippet: `${prefix}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`, match: { start: prefix.length + at - start, length: query.length } };
}

/** The session's id, folder and title, and its user and assistant messages containing `query` (lower-cased). */
async function searchFile(provider: MessageSearchProvider, path: string, mtimeMs: number, query: string, needle: string, signal?: AbortSignal): Promise<MessageSearchResult | null> {
  const result: MessageSearchResult = { provider, id: provider === "claude" ? basename(path, ".jsonl") : "", path, cwd: "", projectRoot: "", title: null, lastActive: mtimeMs, matches: 0, snippet: "", match: { start: 0, length: 0 }, role: "user" };
  const check = (text: string, role: "user" | "assistant") => {
    const found = messageSnippet(text, query);
    if (!found) return;
    result.matches += 1;
    // Records are in order: the newest match shows.
    Object.assign(result, found, { role });
  };
  const lines = createInterface({ input: createReadStream(path, { encoding: "utf8", signal }), crlfDelay: Infinity });
  let read = 0;
  for await (const line of lines) {
    // Only a line holding the query, or one that may name the session, is worth parsing.
    const header = ((!result.cwd || !result.title) && read++ < HEADER_LINES) || (provider === "pi" && line.includes('"session_info"'));
    if (!header && !line.toLowerCase().includes(needle)) continue;
    let entry;
    try { entry = record(JSON.parse(line)); } catch { continue; }
    if (!entry) continue;
    if (provider === "pi") {
      if (entry.type === "session") { result.id = String(entry.id ?? ""); result.cwd = typeof entry.cwd === "string" ? entry.cwd : ""; continue; }
      if (entry.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) { result.title = firstLine(entry.name); continue; }
      const message = record(entry.message);
      if (entry.type !== "message" || !message || (message.role !== "user" && message.role !== "assistant")) continue;
      const text = textOf(message.content);
      if (message.role === "user" && !result.title) result.title = firstLine(text) || null;
      check(text, message.role);
    } else if (provider === "claude") {
      if (!result.cwd && typeof entry.cwd === "string") result.cwd = entry.cwd;
      const message = record(entry.message);
      if (!message || entry.isSidechain || (entry.type !== "user" && entry.type !== "assistant")) continue;
      const text = textOf(message.content);
      // Command output, reminders and other injected text are tags only; a compaction summary is flagged.
      if (entry.type === "user" && (entry.isMeta || entry.isCompactSummary || INJECTED_TEXT.test(text))) continue;
      if (entry.type === "user" && !result.title) result.title = firstLine(text) || null;
      check(text, entry.type);
    } else {
      const payload = record(entry.payload);
      if (!payload) continue;
      if (entry.type === "session_meta") { result.id ||= String(payload.session_id ?? payload.id ?? ""); if (!result.cwd && typeof payload.cwd === "string") result.cwd = payload.cwd; continue; }
      if (entry.type !== "event_msg" || typeof payload.message !== "string") continue;
      if (payload.type === "user_message") {
        if (!result.title) result.title = firstLine(payload.message) || null;
        check(payload.message, "user");
      } else if (payload.type === "agent_message") check(payload.message, "assistant");
    }
  }
  if (!result.matches || !result.id || !result.cwd) return null;
  return result;
}

/**
 * Pi, Claude and Codex sessions whose user or assistant messages contain
 * `query` (any case; tool calls and their output don't count), newest
 * first. The newest matching files are read until `limit` sessions match
 * (or for about READ_TIME_LIMIT_MS; `truncated` then says more may match).
 */
export async function searchMessages(roots: SessionRoots, query: string, options: { signal?: AbortSignal; limit?: number; accept?: (hit: MessageSearchResult, deadline: number) => Promise<boolean> } = {}): Promise<MessageSearchResponse> {
  const limit = options.limit ?? RESULT_LIMIT;
  const lower = query.trim().toLowerCase();
  // Raw lines hold the text JSON-escaped (quotes, backslashes, newlines).
  const needle = JSON.stringify(lower).slice(1, -1);
  const { failed, files: candidates } = await candidateFiles(searchFolders(roots), needle, options.signal);
  const results: MessageSearchResult[] = [];
  const deadline = Date.now() + READ_TIME_LIMIT_MS;
  let next = 0;
  await Promise.all(Array.from({ length: READ_CONCURRENCY }, async () => {
    while (next < Math.min(candidates.length, FILES_READ_LIMIT) && results.length < limit) {
      if (options.signal?.aborted || Date.now() > deadline) return;
      const file = candidates[next++];
      try {
        const found = await searchFile(file.provider, file.path, file.mtimeMs, lower, needle, options.signal);
        if (found && !sessionIndex().hidden(found.id) && (!options.accept || await options.accept(found, deadline))) results.push(found);
      } catch { /* removed or unreadable since the search began */ }
    }
  }));
  options.signal?.throwIfAborted();
  // Sessions split over several files (Codex archives a copy) show once.
  const unique = new Map<string, MessageSearchResult>();
  for (const result of results) {
    const key = `${result.provider}:${result.id}`;
    const seen = unique.get(key);
    if (!seen || result.lastActive > seen.lastActive) unique.set(key, result);
  }
  return {
    results: [...unique.values()].sort((a, b) => b.lastActive - a.lastActive).slice(0, limit),
    // A folder not searched, files left unread, or files read at once past the limit.
    truncated: failed || next < candidates.length || unique.size > limit,
  };
}
