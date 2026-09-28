import { createReadStream } from "fs";
import { readdir, stat } from "fs/promises";
import { basename, dirname, join } from "path";
import { createInterface } from "readline";
import { emptyUsageTokens, USAGE_PROVIDERS, type UsageProvider, type UsageHour, type UsageReport, type UsageSession, type UsageTokens, type UsageTotals, usageTokenTotal } from "./usage-summary";

/** Gaps between two records longer than this are idle time, not run time. */
export const USAGE_IDLE_GAP_MS = 5 * 60_000;
const HOUR_MS = 3_600_000;
const TOP_SESSIONS = 10;
const PARSE_CONCURRENCY = 4;
const STAT_CONCURRENCY = 32;
const TITLE_LENGTH = 120;

interface HourUsage extends UsageTokens { cost: number; activeMs: number }

/** What one session file adds, per hour (ms since epoch / 1h), so any recent window can be summed. */
export interface FileUsage {
  provider: UsageProvider;
  sessionId: string;
  cwd: string | null;
  title: string | null;
  path: string;
  hours: Map<number, HourUsage>;
  lastActive: number;
}

export interface UsageRoots { pi: string; claude: string; codex: string }

type UsageRecord = Record<string, unknown>;
const record = (value: unknown): UsageRecord | null => value && typeof value === "object" && !Array.isArray(value) ? value as UsageRecord : null;
const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
const firstLine = (text: string) => text.trim().split("\n")[0].slice(0, TITLE_LENGTH);

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => record(block)?.type === "text" ? String(record(block)?.text ?? "") : "").join("");
}

/** Reads one Pi, Claude or Codex session file into hourly token, cost and active-time buckets. */
export async function readFileUsage(provider: UsageProvider, path: string): Promise<FileUsage> {
  const usage: FileUsage = { provider, sessionId: "", cwd: null, title: null, path, hours: new Map(), lastActive: 0 };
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
  // Claude writes one line per content block of a reply, each with the reply's usage so far.
  const claudeReplies = new Map<string, { at: number; tokens: UsageTokens }>();
  let codexTotal: UsageTokens = emptyUsageTokens();
  let previous = 0;

  const lines = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line) continue;
    let entry: UsageRecord | null;
    try { entry = record(JSON.parse(line)); } catch { continue; }
    if (!entry) continue;
    const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
    if (Number.isFinite(at)) {
      if (countTime && previous && at > previous && at - previous <= USAGE_IDLE_GAP_MS) hour(at).activeMs += at - previous;
      if (at > previous) previous = at;
      usage.lastActive = Math.max(usage.lastActive, at);
    }
    const when = Number.isFinite(at) ? at : previous;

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
      if (entry.type === "session_meta") { if (!usage.sessionId) usage.sessionId = String(payload.session_id ?? payload.id ?? ""); if (!usage.cwd && typeof payload.cwd === "string") usage.cwd = payload.cwd; continue; }
      if (entry.type !== "event_msg") continue;
      if (payload.type === "user_message" && !usage.title && typeof payload.message === "string") usage.title = firstLine(payload.message) || null;
      const total = record(record(payload.info)?.total_token_usage);
      if (payload.type === "token_count" && total && when) {
        // Codex reports running totals; input_tokens includes the cached part. A total that
        // drops has restarted from zero, so all of it is new.
        const cached = count(total.cached_input_tokens);
        const next = { input: Math.max(0, count(total.input_tokens) - cached), output: count(total.output_tokens), cacheRead: cached, cacheWrite: count(total.cache_write_input_tokens) };
        const added = (key: keyof UsageTokens) => next[key] >= codexTotal[key] ? next[key] - codexTotal[key] : next[key];
        addTokens(when, { input: added("input"), output: added("output"), cacheRead: added("cacheRead"), cacheWrite: added("cacheWrite") });
        codexTotal = next;
      }
    }
  }
  for (const { at, tokens } of claudeReplies.values()) addTokens(at, tokens);
  if (!usage.sessionId) usage.sessionId = path;
  return usage;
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
async function sessionFiles(roots: UsageRoots): Promise<{ provider: UsageProvider; path: string }[]> {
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

type UsageCache = Map<string, { signature: string; usage: FileUsage }>;
declare global { var __piWebUsageCache: UsageCache | undefined }

/**
 * Usage of every session file changed since `since`. Files are re-read only
 * when their size or mtime changes; a file untouched since `since` has
 * nothing in the window and is not opened.
 */
export async function readUsage(roots: UsageRoots, since: number, cache: UsageCache = (globalThis.__piWebUsageCache ??= new Map())): Promise<FileUsage[]> {
  const files = await sessionFiles(roots);
  const listed = new Set(files.map((file) => file.path));
  for (const path of cache.keys()) if (!listed.has(path)) cache.delete(path);
  const candidates: (typeof files[number] & { signature: string })[] = [];
  await eachLimited(files, STAT_CONCURRENCY, async (file) => {
    try {
      const info = await stat(file.path);
      if (info.mtimeMs >= since) candidates.push({ ...file, signature: `${info.size}:${info.mtimeMs}` });
    } catch { /* removed since listing */ }
  });

  const results: FileUsage[] = [];
  await eachLimited(candidates, PARSE_CONCURRENCY, async (file) => {
    const cached = cache.get(file.path);
    if (cached?.signature === file.signature) { results.push(cached.usage); return; }
    try {
      const usage = await readFileUsage(file.provider, file.path);
      cache.set(file.path, { signature: file.signature, usage });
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
    const existing = sessions.get(key);
    if (existing) {
      existing.activeMs += activeMs; existing.cost += cost;
      for (const name of ["input", "output", "cacheRead", "cacheWrite"] as const) existing.tokens[name] += tokens[name];
      existing.cwd ||= file.cwd ?? "";
      existing.title ??= file.title;
      existing.lastActive = Math.max(existing.lastActive, file.lastActive);
      if (!file.path.includes("/subagents/")) existing.path = file.path;
      continue;
    }
    sessions.set(key, { provider: file.provider, id: file.sessionId, path: file.path, cwd: file.cwd ?? "", projectRoot: "", title: file.title, activeMs, tokens, cost, lastActive: file.lastActive });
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
    totals,
    providers,
    projects: [...projects.values()].sort(byTokens),
    sessions: [...sessions.values()].filter((session) => session.cwd).sort(byTokens).slice(0, TOP_SESSIONS),
    hours: [...hours.values()].filter((hour) => hour.activeMs || hour.tokens).sort((a, b) => a.hour - b.hour),
  };
}

