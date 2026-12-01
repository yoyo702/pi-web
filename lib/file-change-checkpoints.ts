import { createHash, randomUUID } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const MAX_CHECKPOINT_BYTES = 256 * 1024;
const MAX_FILES = 200;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const idPattern = /^[a-f0-9-]{36}$/;
export interface FileChangeCheckpoint {
  version: 1;
  path: string;
  before: string | null;
  beforeHash: string | null;
  afterHash: string;
}
const directory = () => process.env.PI_WEB_CHANGE_CHECKPOINTS_DIR || join(homedir(), ".pi-web", "change-checkpoints");
export const contentHash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export function checkpointText(bytes: Buffer): boolean {
  if (bytes.length > MAX_CHECKPOINT_BYTES || bytes.includes(0)) return false;
  try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); return true; } catch { return false; }
}

/** Refuse links/devices and bound the read even if a file grows after stat(). */
export function readCheckpointFile(path: string): { bytes: Buffer; mode: number; ino: number; dev: number } | null {
  let fd;
  try {
    const entry = lstatSync(path);
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > MAX_CHECKPOINT_BYTES) throw new Error("A checkpoint requires a small regular file without links");
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.size > MAX_CHECKPOINT_BYTES || opened.ino !== entry.ino || opened.dev !== entry.dev) throw new Error("File changed while opening it");
    const bytes = Buffer.alloc(MAX_CHECKPOINT_BYTES + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) break;
      offset += count;
    }
    const result = bytes.subarray(0, offset);
    if (!checkpointText(result)) throw new Error("A checkpoint requires bounded UTF-8 text");
    return { bytes: result, mode: opened.mode, ino: opened.ino, dev: opened.dev };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
}

function prune(dir: string) {
  const files = readdirSync(dir).filter((name) => /^[a-f0-9-]{36}\.(json|bak)$/.test(name)).map((name) => {
    const path = join(dir, name), info = statSync(path);
    return { path, size: info.size, modified: info.mtimeMs };
  }).sort((a, b) => b.modified - a.modified);
  let bytes = 0;
  files.forEach((file, index) => {
    if (index >= MAX_FILES || bytes + file.size > MAX_TOTAL_BYTES) rmSync(file.path, { force: true });
    else bytes += file.size;
  });
}

function save(data: string | Buffer, extension: "json" | "bak") {
  const dir = directory(), id = randomUUID();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${id}.${extension}`), temporary = `${path}.tmp`;
  try {
    writeFileSync(temporary, data, { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
    prune(dir);
    return { id, path };
  } finally { rmSync(temporary, { force: true }); }
}

/** Private bounded snapshots; only an opaque reference goes into conversation JSONL. */
export function saveFileChangeCheckpoint(path: string, before: Buffer | null, after: Buffer): string | undefined {
  if (before !== null && !checkpointText(before) || !checkpointText(after)) return;
  try {
    const checkpoint: FileChangeCheckpoint = { version: 1, path: resolve(path), before: before === null ? null : before.toString("base64"), beforeHash: before === null ? null : contentHash(before), afterHash: contentHash(after) };
    return save(JSON.stringify(checkpoint), "json").id;
  } catch { return undefined; } // Capturing a recovery record must not fail the SDK tool.
}

export function readFileChangeCheckpoint(id: string): FileChangeCheckpoint | null {
  if (!idPattern.test(id)) return null;
  try {
    const path = join(directory(), `${id}.json`);
    if (statSync(path).size > MAX_CHECKPOINT_BYTES * 2) return null;
    const saved = JSON.parse(readFileSync(path, "utf8")) as FileChangeCheckpoint;
    if (saved.version !== 1 || typeof saved.path !== "string" || !/^[a-f0-9]{64}$/.test(saved.afterHash)) return null;
    if (saved.before === null) return saved.beforeHash === null ? saved : null;
    if (typeof saved.before !== "string" || !/^[a-f0-9]{64}$/.test(saved.beforeHash ?? "")) return null;
    const bytes = Buffer.from(saved.before, "base64");
    return checkpointText(bytes) && bytes.toString("base64") === saved.before && contentHash(bytes) === saved.beforeHash ? saved : null;
  } catch { return null; }
}

export function saveRevertBackup(bytes: Buffer): string {
  if (!checkpointText(bytes)) throw new Error("Backup exceeds the text limit");
  return save(bytes, "bak").path;
}
