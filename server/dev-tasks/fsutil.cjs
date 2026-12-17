"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

// Filesystem helpers shared by the development-task core. Copied with it to
// <project>/dev-tasks/tool/: no application dependencies.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const MAX_FILE = 128 * 1024;
const fail = (status, message) => { const error = new Error(message); error.status = status; throw error; };
const hash = (text) => crypto.createHash("sha256").update(text).digest("hex");
const missing = (error) => error && error.code === "ENOENT";

function newId(title) {
  const slug = String(title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 45) || "task";
  return `${new Date().toISOString().slice(0, 10)}-${slug}-${crypto.randomUUID().slice(0, 8)}`;
}
function segment(value) {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9_-]{0,89}$/.test(value)) fail(400, "Invalid task ID");
  return value;
}
function text(value, name, limit, empty = false) {
  if (typeof value !== "string" || value.length > limit || (!empty && !value.trim())) fail(400, `Invalid ${name}`);
  return value.trim();
}
function safeDirectory(folder, create = false) {
  try {
    const stat = fs.lstatSync(folder);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail(400, "Development record folders must be real directories, not symbolic links");
  } catch (error) {
    if (!missing(error)) throw error;
    if (!create) return false;
    try { fs.mkdirSync(folder, { mode: 0o700 }); }
    catch (cause) { if (cause.code !== "EEXIST") throw cause; }
    return safeDirectory(folder);
  }
  return true;
}
function read(file, optional = false) {
  let fd;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) fail(400, "Development records must be regular files, not symbolic links");
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const current = fs.fstatSync(fd);
    if (!current.isFile() || current.size > MAX_FILE) fail(400, "Development record exceeds 128 KiB");
    const buffer = Buffer.alloc(MAX_FILE + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const count = fs.readSync(fd, buffer, bytes, buffer.length - bytes, bytes);
      if (count === 0) break;
      bytes += count;
    }
    if (bytes > MAX_FILE) fail(400, "Development record exceeds 128 KiB");
    return buffer.subarray(0, bytes).toString("utf8");
  } catch (error) { if (optional && missing(error)) return null; throw error; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
function atomic(file, content) {
  if (Buffer.byteLength(content) > MAX_FILE) fail(400, "Development record exceeds 128 KiB");
  // Validate an existing target before replacing it (including links and devices).
  const previous = read(file, true);
  const mode = previous === null ? 0o600 : fs.lstatSync(file).mode & 0o777;
  const temp = path.join(path.dirname(file), `.write-${crypto.randomUUID()}`);
  try {
    // Flushed before the rename, so a power loss leaves the old record or the new one, never an empty file.
    const fd = fs.openSync(temp, "wx", mode);
    try { fs.writeSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.chmodSync(temp, mode); fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}
function releaseOwned(file, fd) {
  try {
    const owned = fs.fstatSync(fd);
    let current;
    try { current = fs.lstatSync(file); } catch (error) { if (!missing(error)) throw error; }
    if (current && owned.dev === current.dev && owned.ino === current.ino) fs.unlinkSync(file);
  } finally { fs.closeSync(fd); }
}
// Every lock is held for one synchronous operation: one older than this is a leftover, whatever its PID says
// (PIDs are reused) or whether its file is empty (a crash between create and write).
const STALE_LOCK_MS = 60_000;
function lockAged(file) {
  try { return Date.now() - fs.lstatSync(file).mtimeMs > STALE_LOCK_MS; } catch { return false; }
}
function lock(base, operation) {
  const file = path.join(base.directory, ".write.lock");
  let fd;
  try {
    try { fd = fs.openSync(file, "wx", 0o600); }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      // Serialize stale-lock recovery: two reclaimers must never unlink a
      // replacement lock acquired by a live writer after checking the old PID.
      const recoveryFile = path.join(base.directory, ".write-reclaim.lock");
      let recoveryFd;
      try {
        try { recoveryFd = fs.openSync(recoveryFile, "wx", 0o600); }
        catch (cause) {
          if (cause.code !== "EEXIST") throw cause;
          // A reclaimer that died leaves its lock behind; one more attempt after removing an aged one.
          if (!lockAged(recoveryFile)) fail(409, "Development records are recovering a write lock; retry shortly");
          try { fs.unlinkSync(recoveryFile); recoveryFd = fs.openSync(recoveryFile, "wx", 0o600); }
          catch { fail(409, "Development records are recovering a write lock; retry shortly"); }
        }
        fs.writeFileSync(recoveryFd, String(process.pid));
        const value = read(file, true);
        if (value !== null) {
          const pid = Number(value);
          const aged = lockAged(file);
          if (!Number.isSafeInteger(pid) || pid < 1) { if (!aged) fail(409, "Development records are locked; retry shortly"); }
          else {
            let dead = false;
            try { process.kill(pid, 0); } catch (cause) { dead = cause.code === "ESRCH"; }
            if (!dead && !aged) fail(409, "Development records are being updated; retry shortly");
          }
          fs.unlinkSync(file);
        }
        try { fd = fs.openSync(file, "wx", 0o600); }
        catch (cause) { if (cause.code === "EEXIST") fail(409, "Development records are being updated; retry shortly"); throw cause; }
      } finally { if (recoveryFd !== undefined) releaseOwned(recoveryFile, recoveryFd); }
    }
    fs.writeFileSync(fd, String(process.pid));
    return operation();
  } finally { if (fd !== undefined) releaseOwned(file, fd); }
}

module.exports = { STALE_LOCK_MS, MAX_FILE, newId, fail, hash, missing, segment, text, safeDirectory, read, atomic, lock };
