"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

// Pending auto-advance wakes for development tasks (phase 3): one entry per (main chat, task) with
// the reasons not yet delivered, plus the chats the user stopped (holds). Private (0600), atomically
// replaced, at most MAX_WAKES entries and MAX_HOLDS holds (oldest dropped).
// PI_WEB_DEV_TASKS_WAKES_FILE overrides ~/.pi-web/dev-tasks-wakes.json; tests and e2e always set
// it. Delivery lives in lib/dev-tasks-wake.ts. Single process: there is no cross-process lock; only
// the one pi-web server process reads and writes this file.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const MAX_WAKES = 500;
const MAX_HOLDS = 500;
const MAX_REASONS = 20;
const MAX_REASON = 500;

const defaultFile = () => process.env.PI_WEB_DEV_TASKS_WAKES_FILE || path.join(os.homedir(), ".pi-web", "dev-tasks-wakes.json");
const string = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max;

function valid(entry) {
  return entry && typeof entry === "object" && string(entry.id, 100) && string(entry.cwd, 4096) && string(entry.taskId, 200)
    && string(entry.sessionId, 200) && string(entry.createdAt, 40) && Array.isArray(entry.reasons) && entry.reasons.every((reason) => string(reason, MAX_REASON))
    && (entry.attempts === undefined || (Number.isSafeInteger(entry.attempts) && entry.attempts >= 0)) && (entry.parkedAt === undefined || string(entry.parkedAt, 40));
}

// File: {version: 1, entries: [...], holds: {<sessionId>: <heldAt ISO>}}. A hold is the user's Stop
// on that chat: its wakes stay stored but undelivered (also across restarts) until released.
// An entry counts its failed delivery attempts that started a run (`attempts`); at the dispatcher's
// cap it is parked (`parkedAt`) until a user action unparks it.
function createWakeStore(file = defaultFile) {
  function read() {
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(file(), "utf8")); }
    catch (error) {
      if (error && error.code !== "ENOENT") {
        console.warn(`[dev-tasks wakes] ignoring unreadable ${file()}: ${error.message}`);
        // The next write replaces it with an empty list (the user's Stop holds included): keep the bytes beside it.
        try { fs.copyFileSync(file(), `${file()}.corrupt`); fs.chmodSync(`${file()}.corrupt`, 0o600); } catch { /* Nothing to keep. */ }
      }
      return { entries: [], holds: {} };
    }
    const holds = {};
    if (parsed?.holds && typeof parsed.holds === "object" && !Array.isArray(parsed.holds)) {
      for (const [sessionId, at] of Object.entries(parsed.holds)) if (string(sessionId, 200) && string(at, 40)) holds[sessionId] = at;
    }
    return { entries: Array.isArray(parsed?.entries) ? parsed.entries.filter(valid).slice(-MAX_WAKES) : [], holds };
  }
  function write({ entries, holds }) {
    const target = file();
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    const temp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
    // Oldest holds are dropped first (ISO times sort chronologically).
    const kept = Object.fromEntries(Object.entries(holds).sort((a, b) => a[1].localeCompare(b[1])).slice(-MAX_HOLDS));
    try {
      fs.writeFileSync(temp, JSON.stringify({ version: 1, entries: entries.slice(-MAX_WAKES), holds: kept }), { mode: 0o600, flag: "wx" });
      fs.chmodSync(temp, 0o600);
      fs.renameSync(temp, target);
    } finally { fs.rmSync(temp, { force: true }); }
  }
  const list = () => read().entries;
  /** Adds a reason to the (session, task) entry, creating it when missing (the first cwd is kept). Returns the entry. */
  function enqueue({ cwd, taskId, sessionId, reason }) {
    const text = String(reason ?? "").trim().slice(0, MAX_REASON) || "任务有新进展";
    const state = read();
    let entry = state.entries.find((item) => item.sessionId === sessionId && item.taskId === taskId);
    if (entry) {
      if (!entry.reasons.includes(text)) entry.reasons = [...entry.reasons, text].slice(-MAX_REASONS);
    } else {
      entry = { id: crypto.randomUUID(), cwd, taskId, sessionId, reasons: [text], createdAt: new Date().toISOString() };
      if (!valid(entry)) throw new Error("Invalid wake");
      state.entries.push(entry);
    }
    write(state);
    return entry;
  }
  /** Removes the delivered reasons of an entry; reasons added meanwhile stay pending. */
  function consume(id, reasons) {
    const delivered = new Set(reasons);
    const state = read();
    const entry = state.entries.find((item) => item.id === id);
    if (!entry) return;
    entry.reasons = entry.reasons.filter((reason) => !delivered.has(reason));
    // Delivered: reasons added meanwhile start with a fresh attempt count.
    delete entry.attempts;
    delete entry.parkedAt;
    if (!entry.reasons.length) state.entries = state.entries.filter((item) => item.id !== id);
    write(state);
  }
  /** One more failed attempt that started a run; parks the entry at `max`. Returns the entry (null when gone). */
  function noteFailedAttempt(id, max) {
    const state = read();
    const entry = state.entries.find((item) => item.id === id);
    if (!entry) return null;
    entry.attempts = (entry.attempts ?? 0) + 1;
    if (entry.attempts >= max && !entry.parkedAt) entry.parkedAt = new Date().toISOString();
    write(state);
    return entry;
  }
  /** A user action: the chat's parked entries (only `taskId`'s when given) may be delivered again. Returns how many were parked. */
  function unpark(sessionId, taskId) {
    const state = read();
    let parked = 0, changed = false;
    for (const entry of state.entries) {
      if (entry.sessionId !== sessionId || (taskId !== undefined && entry.taskId !== taskId)) continue;
      if (entry.parkedAt) parked++;
      if (entry.parkedAt || entry.attempts) { delete entry.parkedAt; delete entry.attempts; changed = true; }
    }
    if (changed) write(state);
    return parked;
  }
  function remove(id) {
    const state = read();
    if (!state.entries.some((item) => item.id === id)) return;
    state.entries = state.entries.filter((item) => item.id !== id);
    write(state);
  }
  /** The user stopped this chat: hold its wakes until release(). */
  function hold(sessionId) {
    if (!string(sessionId, 200)) return;
    const state = read();
    if (state.holds[sessionId]) return;
    state.holds[sessionId] = new Date().toISOString();
    write(state);
  }
  /** Returns true when a hold was released. */
  function release(sessionId) {
    const state = read();
    if (!state.holds[sessionId]) return false;
    delete state.holds[sessionId];
    write(state);
    return true;
  }
  const isHeld = (sessionId) => Boolean(read().holds[sessionId]);
  /** Entries and holds in one read (the task list's read-only wake status). */
  const snapshot = () => read();
  /** Entries whose chat is not held (what a startup kick would deliver). */
  const deliverable = () => { const state = read(); return state.entries.filter((entry) => !state.holds[entry.sessionId]); };
  return { list, enqueue, consume, noteFailedAttempt, unpark, remove, hold, release, isHeld, snapshot, deliverable, file };
}

const store = createWakeStore();
module.exports = { createWakeStore, MAX_WAKES, MAX_HOLDS, MAX_REASONS, ...store };
