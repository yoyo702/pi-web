import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";

/**
 * What the session list shows about each Pi session (title, times, counts).
 *
 * The SDK's listing parses every conversation in full, which takes seconds of
 * the one server process with gigabytes of history. Keep the result per file,
 * also on disk so it survives a restart: a file with the same inode, size and
 * mtime is not opened, one that grew only has its new lines parsed, and any
 * other change parses it again. Results match SessionManager.listAll().
 */

const VERSION = 1;
const CHECK_BYTES = 4096;
const MAX_CONCURRENT_READS = 10;
const NEWLINE = 0x0a;

export interface SessionFileInfo {
  path: string;
  id: string;
  cwd: string;
  name: string | undefined;
  parentSessionPath: string | undefined;
  created: string;
  modified: string;
  messageCount: number;
  firstMessage: string;
}

/** Collected line by line, so appended lines can be added later. */
interface SessionState {
  id: string;
  cwd: string;
  timestamp?: string;
  parentSession?: string;
  name?: string;
  messageCount: number;
  firstMessage: string;
  lastActivity: number;
}

interface CachedFile {
  ino: number;
  size: number;
  mtimeMs: number;
  /** Bytes in `state` that appended lines can continue from; 0 when the file has to be parsed again. */
  offset: number;
  /** Hash of the first bytes and those before `offset`: shows whether the file was only appended to. */
  check: string;
  /** null: not a session file. */
  state: SessionState | null;
}

interface SessionLine {
  type?: unknown;
  id?: string;
  cwd?: unknown;
  timestamp?: string;
  parentSession?: string;
  name?: string;
  message?: { role?: unknown; content?: string | { type?: string; text?: string }[]; timestamp?: unknown };
}

declare global {
  // Outlives a hot reload, so the records may come from another version of this file.
  var __piSessionInfoCache: { version: number; files: Map<string, CachedFile> } | undefined;
  var __piSessionInfoScan: Promise<unknown> | undefined;
}

function cacheFilePath(): string {
  return process.env.PI_WEB_SESSION_INFO_FILE || join(homedir(), ".pi-web", "session-info.json");
}

function isCachedFile(value: unknown): value is CachedFile {
  if (!value || typeof value !== "object") return false;
  const file = value as CachedFile;
  if (![file.ino, file.size, file.mtimeMs, file.offset].every(Number.isFinite) || typeof file.check !== "string") return false;
  if (file.state === null) return true;
  const state = file.state;
  return !!state && typeof state === "object"
    && [state.id, state.cwd, state.firstMessage].every((text) => typeof text === "string")
    && [state.timestamp, state.parentSession, state.name].every((text) => text === undefined || typeof text === "string")
    && [state.messageCount, state.lastActivity].every(Number.isFinite);
}

async function loadCache(): Promise<Map<string, CachedFile>> {
  try {
    const saved = JSON.parse(await readFile(cacheFilePath(), "utf8")) as { version?: unknown; files?: Record<string, unknown> };
    if (saved.version !== VERSION) return new Map();
    return new Map(Object.entries(saved.files ?? {}).filter((entry): entry is [string, CachedFile] => isCachedFile(entry[1])));
  } catch {
    return new Map(); // Missing or damaged: the conversations are parsed again.
  }
}

async function saveCache(files: Map<string, CachedFile>): Promise<void> {
  const target = cacheFilePath();
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(temporary, JSON.stringify({ version: VERSION, files: Object.fromEntries(files) }), { mode: 0o600, flag: "wx" });
    await rename(temporary, target);
  } catch (error) {
    // The list itself is complete; only the next restart is slower.
    console.warn("[pi-web] could not save the session list cache:", error instanceof Error ? error.message : error);
    await rm(temporary, { force: true }).catch(() => {});
  }
}

/** Adds one line to the state; returns null when the file turns out not to be a session. */
function addLine(state: SessionState | undefined, line: Buffer): SessionState | null | undefined {
  let entry: SessionLine | null;
  try {
    entry = JSON.parse(line.toString("utf8")) as SessionLine | null;
  } catch {
    return state; // Skip malformed lines, like the SDK.
  }
  if (!entry) return state;
  if (!state) {
    if (entry.type !== "session" || typeof entry.id !== "string") return null;
    return {
      id: entry.id,
      cwd: typeof entry.cwd === "string" ? entry.cwd : "",
      timestamp: typeof entry.timestamp === "string" ? entry.timestamp : undefined,
      parentSession: typeof entry.parentSession === "string" ? entry.parentSession : undefined,
      messageCount: 0,
      firstMessage: "",
      lastActivity: 0,
    };
  }
  if (entry.type === "session_info") state.name = entry.name?.trim() || undefined;
  if (entry.type !== "message") return state;
  state.messageCount++;
  const message = entry.message;
  if (!message || !("content" in message) || (message.role !== "user" && message.role !== "assistant")) return state;
  // Through Date, so a number no date can hold is NaN and ignored.
  const time = new Date(typeof message.timestamp === "number" ? message.timestamp : entry.timestamp ?? "").getTime();
  if (time > state.lastActivity) state.lastActivity = time;
  if (!state.firstMessage && message.role === "user") {
    state.firstMessage = typeof message.content === "string"
      ? message.content
      : (message.content ?? []).filter((block) => block.type === "text").map((block) => block.text).join(" ");
  }
  return state;
}

async function readCheck(handle: FileHandle, offset: number): Promise<string> {
  const length = Math.min(CHECK_BYTES, offset);
  const hash = createHash("sha256");
  for (const position of [0, offset - length]) {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, position);
    hash.update(buffer.subarray(0, bytesRead));
  }
  return hash.digest("hex");
}

async function readFileInfo(path: string, cached: CachedFile | undefined): Promise<CachedFile> {
  const handle = await open(path, "r");
  try {
    const { ino, size, mtimeMs } = await handle.stat();
    const appended = cached?.state && cached.offset > 0 && cached.ino === ino && size > cached.size
      && await readCheck(handle, cached.offset) === cached.check;
    let state: SessionState | null | undefined = appended ? { ...cached.state! } : undefined;
    let offset = appended ? cached.offset : 0;
    let pending: Buffer[] = [];
    if (offset < size) {
      for await (const chunk of handle.createReadStream({ start: offset, end: size - 1, autoClose: false }) as AsyncIterable<Buffer>) {
        let lineStart = 0;
        let newline = chunk.indexOf(NEWLINE);
        while (newline !== -1 && state !== null) {
          const end = chunk.subarray(lineStart, newline);
          const line = pending.length ? Buffer.concat([...pending, end]) : end;
          pending = [];
          state = addLine(state, line);
          offset += line.length + 1;
          lineStart = newline + 1;
          newline = chunk.indexOf(NEWLINE, lineStart);
        }
        if (state === null) break;
        if (lineStart < chunk.length) pending.push(chunk.subarray(lineStart));
      }
    }
    // A last line without a newline counts when it is complete, as in the SDK.
    // It may also still be written, so the next change parses the whole file.
    if (pending.length && state !== null) {
      state = addLine(state, Buffer.concat(pending));
      offset = 0;
    }
    return { ino, size, mtimeMs, offset, check: await readCheck(handle, offset), state: state ?? null };
  } finally {
    await handle.close();
  }
}

function toInfo(path: string, { state, mtimeMs }: CachedFile): SessionFileInfo[] {
  if (!state) return [];
  const started = Date.parse(state.timestamp ?? "");
  const modified = new Date(state.lastActivity || (Number.isNaN(started) ? mtimeMs : started)).toISOString();
  return [{
    path,
    id: state.id,
    cwd: state.cwd,
    name: state.name,
    parentSessionPath: state.parentSession,
    created: Number.isNaN(started) ? modified : new Date(started).toISOString(),
    modified,
    messageCount: state.messageCount,
    firstMessage: state.firstMessage || "(no messages)",
  }];
}

/** Whether a failed read means the file or folder no longer exists, rather than being unreadable for now. */
function isGone(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** The session files; folders that exist but could not be read are added to `unreadable`. */
async function sessionFiles(sessionsDir: string, unreadable: string[]): Promise<string[]> {
  const read = (dir: string) => readdir(dir, { withFileTypes: true }).catch((error) => {
    if (!isGone(error)) unreadable.push(dir);
    return [];
  });
  const dirs = (await read(sessionsDir)).filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => join(sessionsDir, entry.name));
  const perDirectory = await Promise.all(dirs.map(async (dir) => {
    const files = (await read(dir)).map((entry) => entry.name);
    return files.filter((file) => file.endsWith(".jsonl")).sort((a, b) => b.localeCompare(a)).map((file) => join(dir, file));
  }));
  return perDirectory.flat();
}

/**
 * Every session in the folders under `sessionsDir`, latest first.
 *
 * Scans run one after another: each checks every file itself, so it sees all
 * changes made before the call, but reuses what the one before it parsed.
 */
export function listSessionInfos(sessionsDir: string): Promise<SessionFileInfo[]> {
  const scan = (globalThis.__piSessionInfoScan ?? Promise.resolve()).then(() => scanSessions(sessionsDir));
  globalThis.__piSessionInfoScan = scan.then(() => {}, () => {});
  return scan;
}

// Serialize with scans so an older in-flight save cannot resurrect a deleted title.
export function forgetSessionInfo(path: string): Promise<void> {
  const task = (globalThis.__piSessionInfoScan ?? Promise.resolve()).then(async () => {
    const kept = globalThis.__piSessionInfoCache;
    const files = kept?.version === VERSION ? kept.files : await loadCache();
    if (files.delete(path)) await saveCache(files);
  });
  globalThis.__piSessionInfoScan = task.catch(() => {});
  return task;
}

async function scanSessions(sessionsDir: string): Promise<SessionFileInfo[]> {
  const unreadable: string[] = [];
  const paths = await sessionFiles(sessionsDir, unreadable);
  const kept = globalThis.__piSessionInfoCache;
  const previous = kept?.version === VERSION ? kept.files : await loadCache();
  const records = new Array<CachedFile | undefined>(paths.length);
  let changed = false;
  let next = 0;
  await Promise.all(Array.from({ length: MAX_CONCURRENT_READS }, async () => {
    while (next < paths.length) {
      const index = next++;
      const path = paths[index];
      const cached = previous.get(path);
      try {
        const { ino, size, mtimeMs } = await stat(path);
        if (cached && cached.ino === ino && cached.size === size && cached.mtimeMs === mtimeMs) {
          records[index] = cached;
          continue;
        }
        records[index] = await readFileInfo(path, cached);
        changed = true;
      } catch (error) {
        // Left out of this list, and tried again next time.
        if (!isGone(error)) unreadable.push(path);
      }
    }
  }));

  const files = new Map<string, CachedFile>();
  paths.forEach((path, index) => { const record = records[index]; if (record) files.set(path, record); });
  const sessions = [...files].flatMap(([path, record]) => toInfo(path, record))
    .sort((left, right) => Date.parse(right.modified) - Date.parse(left.modified));
  // Keep the records behind a passing read error, or all of them would be parsed again afterwards.
  if (unreadable.length) {
    for (const [path, record] of previous) {
      if (!files.has(path) && unreadable.some((failed) => path === failed || path.startsWith(failed + sep))) files.set(path, record);
    }
  }
  globalThis.__piSessionInfoCache = { version: VERSION, files };
  // Deleted sessions must not stay in the saved file either.
  if (changed || files.size !== previous.size) await saveCache(files);
  return sessions;
}
