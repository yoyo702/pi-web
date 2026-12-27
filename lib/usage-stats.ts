import { createReadStream } from "fs";
import { open, readdir, stat } from "fs/promises";
import { basename, dirname, join } from "path";
import { firstLine, record, textOf, type SessionRecord, type SessionRoots } from "./session-records";
import { emptyUsageTokens, USAGE_PROVIDERS, type UsageProvider, type UsageHour, type UsageReport, type UsageSession, type UsageTokens, type UsageTotals, usageTokenTotal } from "./usage-summary";

/** Gaps between two records longer than this are idle time, not run time. */
export const USAGE_IDLE_GAP_MS = 5 * 60_000;
const HOUR_MS = 3_600_000;
const TOP_SESSIONS = 10;
const PARSE_CONCURRENCY = 4;
const STAT_CONCURRENCY = 32;

interface HourUsage extends UsageTokens { cost: number; activeMs: number }

/** What one session file adds, per hour (ms since epoch / 1h), so any recent window can be summed. */
export interface FileUsage {
  parentSessionId?: string;
  codexQuota?: UsageReport["codexQuota"];
  provider: UsageProvider;
  sessionId: string;
  cwd: string | null;
  title: string | null;
  path: string;
  hours: Map<number, HourUsage>;
  lastActive: number;
}

const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

/** Where reading a session file stopped, so appended lines can be read on their own. */
export interface FileParse {
  /** Everything but Claude replies, which a later line can still replace. */
  usage: FileUsage;
  claudeReplies: Map<string, { at: number; tokens: UsageTokens }>;
  codexTotal: UsageTokens;
  previous: number;
  /** Bytes read: up to the end of the last whole line. */
  offset: number;
  /** The first bytes and the bytes before `offset`, to tell an appended file from a rewritten one. */
  head: string;
  tail: string;
}

const MARK_BYTES = 64;

async function bytesAt(path: string, start: number, length: number): Promise<string> {
  if (length <= 0) return "";
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, start);
    return buffer.subarray(0, bytesRead).toString("hex");
  } finally { await file.close(); }
}

/** Whole lines from byte `start` with the offset after each; a last line without a newline only if it is complete JSON. */
async function* linesFrom(path: string, start: number): AsyncGenerator<{ line: string; end: number }> {
  let pending: Buffer = Buffer.alloc(0);
  let offset = start;
  for await (const chunk of createReadStream(path, { start })) {
    let data = pending.length ? Buffer.concat([pending, chunk as Buffer]) : chunk as Buffer;
    let newline;
    while ((newline = data.indexOf(10)) !== -1) {
      offset += newline + 1;
      yield { line: data.subarray(0, newline).toString("utf8"), end: offset };
      data = data.subarray(newline + 1);
    }
    pending = data;
  }
  if (!pending.length) return;
  const line = pending.toString("utf8");
  try { JSON.parse(line); } catch { return; /* still being written */ }
  yield { line, end: offset + pending.length };
}

/**
 * Reads one Pi, Claude or Codex session file into hourly token, cost and
 * active-time buckets. Given where an earlier read stopped (`from`, left
 * unchanged), reads only the lines appended since.
 */
export async function parseSessionFile(provider: UsageProvider, path: string, from?: FileParse): Promise<FileParse> {
  const parse: FileParse = from ? structuredClone(from) : {
    usage: { provider, sessionId: "", cwd: null, title: null, path, hours: new Map(), lastActive: 0 },
    claudeReplies: new Map(), codexTotal: emptyUsageTokens(), previous: 0, offset: 0, head: "", tail: "",
  };
  const { usage, claudeReplies } = parse;
  // Claude subagents run inside their parent session: count their tokens, not their time twice.
  const subagent = provider === "claude" && basename(dirname(path)) === "subagents";
  const countTime = !subagent;
  // A Claude session is its file name (`<id>.jsonl`, subagents under `<id>/subagents/`); a resumed
  // or forked session's records can carry another session's id.
  if (provider === "claude") usage.sessionId = subagent ? basename(dirname(dirname(path))) : basename(path, ".jsonl");
  const hour = (at: number) => {
    const key = Math.floor(at / HOUR_MS);
    let bucket = usage.hours.get(key);
    if (!bucket) usage.hours.set(key, bucket = { ...emptyUsageTokens(), cost: 0, activeMs: 0 });
    return bucket;
  };
  const addTokens = (at: number, tokens: UsageTokens, cost = 0) => {
    const bucket = hour(at);
    bucket.input += tokens.input; bucket.output += tokens.output; bucket.cacheRead += tokens.cacheRead; bucket.cacheWrite += tokens.cacheWrite;
    bucket.cost += cost;
  };

  for await (const { line, end } of linesFrom(path, parse.offset)) {
    parse.offset = end;
    if (!line) continue;
    let entry: SessionRecord | null;
    try { entry = record(JSON.parse(line)); } catch { continue; }
    if (!entry) continue;
    const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
    if (Number.isFinite(at)) {
      if (countTime && parse.previous && at > parse.previous && at - parse.previous <= USAGE_IDLE_GAP_MS) hour(at).activeMs += at - parse.previous;
      if (at > parse.previous) parse.previous = at;
      usage.lastActive = Math.max(usage.lastActive, at);
    }
    const when = Number.isFinite(at) ? at : parse.previous;

    if (provider === "pi") {
      if (entry.type === "session") { usage.sessionId = String(entry.id ?? ""); if (typeof entry.cwd === "string") usage.cwd = entry.cwd; continue; }
      if (entry.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) { usage.title = firstLine(entry.name); continue; }
      const message = record(entry.message);
      if (entry.type !== "message" || !message) continue;
      if (message.role === "user" && !usage.title) usage.title = firstLine(textOf(message.content)) || null;
      const tokens = record(message.usage);
      if (message.role === "assistant" && tokens && when) {
        addTokens(when, { input: count(tokens.input), output: count(tokens.output), cacheRead: count(tokens.cacheRead), cacheWrite: count(tokens.cacheWrite) }, count(record(tokens.cost)?.total));
      }
    } else if (provider === "claude") {
      if (!usage.cwd && typeof entry.cwd === "string") usage.cwd = entry.cwd;
      const message = record(entry.message);
      if (!message) continue;
      if (entry.type === "user" && !usage.title && !entry.isMeta && !entry.isSidechain) {
        const text = textOf(message.content);
        if (!text.trimStart().startsWith("<")) usage.title = firstLine(text) || null;
      }
      const tokens = record(message.usage);
      if (entry.type === "assistant" && tokens && when) {
        const id = typeof message.id === "string" ? message.id : `line:${claudeReplies.size}`;
        claudeReplies.set(id, { at: claudeReplies.get(id)?.at ?? when, tokens: {
          input: count(tokens.input_tokens), output: count(tokens.output_tokens),
          cacheRead: count(tokens.cache_read_input_tokens), cacheWrite: count(tokens.cache_creation_input_tokens),
        } });
      }
    } else {
      const payload = record(entry.payload);
      if (!payload) continue;
      if (entry.type === "session_meta") {
        const spawn = record(record(record(payload.source)?.subagent)?.thread_spawn);
        if (typeof spawn?.parent_thread_id === "string") usage.parentSessionId = spawn.parent_thread_id;
        if (!usage.sessionId) usage.sessionId = String(payload.session_id ?? payload.id ?? ""); if (!usage.cwd && typeof payload.cwd === "string") usage.cwd = payload.cwd; continue; }
      if (entry.type !== "event_msg") continue;
      if (payload.type === "user_message" && !usage.title && typeof payload.message === "string") usage.title = firstLine(payload.message) || null;
      if (payload.type === "token_count" && Number.isFinite(at)) {
        const limits = record(payload.rate_limits);
        const windows = (["primary","secondary"] as const).flatMap(window => {
          const info = record(limits?.[window]);
          const used = info?.used_percent;
          const resetsAt = count(info?.resets_at) * 1000;
          if (typeof used !== "number" || !Number.isFinite(used) || used<0 || used>100 ||
            !resetsAt || resetsAt>8.64e15) return [];
          return [{ window, at, minutes:count(info?.window_minutes), remaining:100-used, resetsAt }];
        });
        if (windows.length && at >= (usage.codexQuota?.[0]?.at ?? 0)) usage.codexQuota = windows;
      }
      const total = record(record(payload.info)?.total_token_usage);
      if (payload.type === "token_count" && total && when) {
        // Codex reports running totals; input_tokens includes the cached part. A total that
        // drops has restarted from zero, so all of it is new.
        const cached = count(total.cached_input_tokens);
        const next = { input: Math.max(0, count(total.input_tokens) - cached), output: count(total.output_tokens), cacheRead: cached, cacheWrite: count(total.cache_write_input_tokens) };
        const added = (key: keyof UsageTokens) => next[key] >= parse.codexTotal[key] ? next[key] - parse.codexTotal[key] : next[key];
        addTokens(when, { input: added("input"), output: added("output"), cacheRead: added("cacheRead"), cacheWrite: added("cacheWrite") });
        parse.codexTotal = next;
      }
    }
  }
  if (!parse.head) parse.head = await bytesAt(path, 0, MARK_BYTES);
  parse.tail = await bytesAt(path, Math.max(0, parse.offset - MARK_BYTES), Math.min(parse.offset, MARK_BYTES));
  return parse;
}

/** The file's usage with its Claude replies, each counted once. */
export function fileUsageOf(parse: FileParse): FileUsage {
  const sessionId = parse.usage.sessionId || parse.usage.path;
  if (!parse.claudeReplies.size) return { ...parse.usage, sessionId };
  const hours = new Map([...parse.usage.hours].map(([key, bucket]) => [key, { ...bucket }]));
  for (const { at, tokens } of parse.claudeReplies.values()) {
    const key = Math.floor(at / HOUR_MS);
    let bucket = hours.get(key);
    if (!bucket) hours.set(key, bucket = { ...emptyUsageTokens(), cost: 0, activeMs: 0 });
    bucket.input += tokens.input; bucket.output += tokens.output; bucket.cacheRead += tokens.cacheRead; bucket.cacheWrite += tokens.cacheWrite;
  }
  return { ...parse.usage, sessionId, hours };
}

/**
 * Whether `parse` still describes the start of the file: it only grew since.
 * Session files are appended to or rewritten whole (repair); an in-place edit
 * of the same length between the two marks would go unnoticed.
 */
async function onlyAppended(path: string, parse: FileParse, size: number): Promise<boolean> {
  if (size < parse.offset) return false;
  const [head, tail] = await Promise.all([
    bytesAt(path, 0, MARK_BYTES),
    bytesAt(path, Math.max(0, parse.offset - MARK_BYTES), Math.min(parse.offset, MARK_BYTES)),
  ]);
  return head.startsWith(parse.head) && tail === parse.tail;
}

/** `.jsonl` files at most `depth` folders below `dir`. */
async function jsonlFiles(dir: string, depth: number): Promise<string[]> {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return []; }
  const nested = await Promise.all(entries.map(async (entry) => {
    const path = join(dir, entry.name);
    if (entry.isFile() && entry.name.endsWith(".jsonl")) return [path];
    if (entry.isDirectory() && depth > 0) return jsonlFiles(path, depth - 1);
    return [];
  }));
  return nested.flat();
}

/** Session files of each CLI: Pi `sessions/<cwd>/`, Claude `projects/<cwd>/` (and `<session>/subagents/`), Codex `sessions/Y/M/D/` and `archived_sessions/`. */
async function sessionFiles(roots: SessionRoots): Promise<{ provider: UsageProvider; path: string }[]> {
  const [pi, claude, codex, archived] = await Promise.all([
    jsonlFiles(join(roots.pi, "sessions"), 1),
    jsonlFiles(join(roots.claude, "projects"), 3),
    jsonlFiles(join(roots.codex, "sessions"), 3),
    jsonlFiles(join(roots.codex, "archived_sessions"), 0),
  ]);
  return [
    ...pi.map((path) => ({ provider: "pi" as const, path })),
    ...claude.map((path) => ({ provider: "claude" as const, path })),
    ...[...codex, ...archived].map((path) => ({ provider: "codex" as const, path })),
  ];
}

/** Runs `task` over `items`, at most `limit` at a time. */
async function eachLimited<T>(items: T[], limit: number, task: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await task(items[next++]);
  }));
}

type UsageCache = Map<string, { signature: string; parse: FileParse; usage: FileUsage }>;
declare global { var __piWebUsageCache: UsageCache | undefined }

/**
 * Usage of every session file changed since `since`. A file is read again
 * only when its size or mtime changes, and then only the lines appended
 * since (all of it if it was rewritten); a file untouched since `since` has
 * nothing in the window and is not opened.
 */
export async function readUsage(roots: SessionRoots, since: number, cache: UsageCache = (globalThis.__piWebUsageCache ??= new Map())): Promise<FileUsage[]> {
  const files = await sessionFiles(roots);
  const listed = new Set(files.map((file) => file.path));
  for (const path of cache.keys()) if (!listed.has(path)) cache.delete(path);
  const candidates: (typeof files[number] & { size: number; signature: string })[] = [];
  await eachLimited(files, STAT_CONCURRENCY, async (file) => {
    try {
      const info = await stat(file.path);
      if (info.mtimeMs >= since) candidates.push({ ...file, size: info.size, signature: `${info.size}:${info.mtimeMs}` });
    } catch { /* removed since listing */ }
  });

  const results: FileUsage[] = [];
  await eachLimited(candidates, PARSE_CONCURRENCY, async (file) => {
    const cached = cache.get(file.path);
    if (cached?.signature === file.signature) { results.push(cached.usage); return; }
    try {
      const from = cached && await onlyAppended(file.path, cached.parse, file.size) ? cached.parse : undefined;
      const parse = await parseSessionFile(file.provider, file.path, from);
      const usage = fileUsageOf(parse);
      cache.set(file.path, { signature: file.signature, parse, usage });
      results.push(usage);
    } catch { /* a file removed or unreadable mid-scan has no usage */ }
  });
  return results;
}

const emptyTotals = (): UsageTotals => ({ sessions: 0, activeMs: 0, tokens: emptyUsageTokens(), cost: 0 });
function addTo(totals: UsageTotals, session: Pick<UsageSession, "activeMs" | "tokens" | "cost">) {
  totals.sessions += 1;
  totals.activeMs += session.activeMs;
  for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) totals.tokens[key] += session.tokens[key];
  totals.cost += session.cost;
}

/**
 * Sums the hours since `since` per session (Claude subagent files join their
 * session), per project and per CLI. `projectRootOf` maps a session folder to
 * its project (worktrees join their main checkout).
 */
export function summarizeUsage(files: FileUsage[], since: number, projectRootOf: (cwd: string) => string): UsageReport {
  const codexQuota = files.map(f=>f.codexQuota).filter(q=>q?.length && q[0].at >= since)
    .sort((a,b)=>(b?.[0].at ?? 0)-(a?.[0].at ?? 0))[0];
  const firstHour = Math.floor(since / HOUR_MS);
  const sessions = new Map<string, UsageSession>();
  const hours = new Map<number, UsageHour>();
  for (const file of files) {
    let activeMs = 0, cost = 0;
    const tokens = emptyUsageTokens();
    for (const [key, bucket] of file.hours) {
      if (key < firstHour) continue;
      let hour = hours.get(key);
      if (!hour) hours.set(key, hour = { hour: key * HOUR_MS, activeMs: 0, tokens: 0, cost: 0 });
      hour.activeMs += bucket.activeMs; hour.cost += bucket.cost; hour.tokens += usageTokenTotal(bucket);
      activeMs += bucket.activeMs; cost += bucket.cost;
      tokens.input += bucket.input; tokens.output += bucket.output; tokens.cacheRead += bucket.cacheRead; tokens.cacheWrite += bucket.cacheWrite;
    }
    if (!activeMs && !tokens.input && !tokens.output && !tokens.cacheRead && !tokens.cacheWrite) continue;
    const key = `${file.provider}:${file.sessionId}`;
    const childTokens = file.provider === "claude" && basename(dirname(file.path)) === "subagents" ? usageTokenTotal(tokens) : 0;
    const existing = sessions.get(key);
    if (existing) {
      if (childTokens) existing.childTokens = (existing.childTokens ?? 0) + childTokens;
      existing.activeMs += activeMs; existing.cost += cost;
      for (const name of ["input", "output", "cacheRead", "cacheWrite"] as const) existing.tokens[name] += tokens[name];
      existing.cwd ||= file.cwd ?? "";
      existing.title ??= file.title;
      existing.lastActive = Math.max(existing.lastActive, file.lastActive);
      if (!file.path.includes("/subagents/")) existing.path = file.path;
      continue;
    }
    sessions.set(key, { ...(childTokens && {childTokens}), ...(file.parentSessionId && {parentSessionId:file.parentSessionId}), provider: file.provider, id: file.sessionId, path: file.path, cwd: file.cwd ?? "", projectRoot: "", title: file.title, activeMs, tokens, cost, lastActive: file.lastActive });
  }

  const totals = emptyTotals();
  const providers = Object.fromEntries(USAGE_PROVIDERS.map((provider) => [provider, emptyTotals()])) as Record<UsageProvider, UsageTotals>;
  const projects = new Map<string, UsageReport["projects"][number]>();
  for (const session of sessions.values()) {
    session.projectRoot = session.cwd ? projectRootOf(session.cwd) : "";
    addTo(totals, session);
    addTo(providers[session.provider], session);
    if (!session.projectRoot) continue;
    let project = projects.get(session.projectRoot);
    if (!project) projects.set(session.projectRoot, project = { projectRoot: session.projectRoot, cwd: session.cwd, ...emptyTotals() });
    addTo(project, session);
  }
  const byTokens = <T extends { tokens: UsageTokens }>(a: T, b: T) => usageTokenTotal(b.tokens) - usageTokenTotal(a.tokens);
  return {
    since,
    ...(codexQuota && { codexQuota }),
    totals,
    providers,
    projects: [...projects.values()].sort(byTokens),
    sessions: [...sessions.values()].filter((session) => session.cwd).sort(byTokens).slice(0, TOP_SESSIONS),
    hours: [...hours.values()].filter((hour) => hour.activeMs || hour.tokens).sort((a, b) => a.hour - b.hour),
  };
}

