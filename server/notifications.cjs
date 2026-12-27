/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

/**
 * Activity notifications (a Codex/Claude/Pi turn finished or failed, Codex or Claude waits for
 * approval, a terminal ended), shared by every browser. Entries and their read
 * state are kept in `~/.pi-web/notifications.json` so a phone and a PC see the
 * same list, and the list survives restarts. Next route handlers and the
 * custom server can load separate copies of this module, so state lives on
 * `global`. Changes are pushed as `notifications` snapshots on the status SSE;
 * new entries also go to subscribed devices as system notifications (web-push.cjs).
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const workspaceStatus = require("./workspace-status.cjs");
const push = require("./web-push.cjs");

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 200;
const KINDS = new Set(["codex", "claude", "pi", "terminal"]);
const EVENTS = new Set(["completed", "failed", "approval"]);

function file() {
  return process.env.PI_WEB_NOTIFICATIONS_FILE || path.join(os.homedir(), ".pi-web", "notifications.json");
}

const state = global.__piWebNotifications || { entries: null };
global.__piWebNotifications = state;

function isEntry(value) {
  return value && typeof value === "object" && typeof value.id === "string" && KINDS.has(value.kind) && EVENTS.has(value.event)
    && typeof value.targetId === "string" && typeof value.createdAt === "number";
}

function load() {
  if (state.entries) return state.entries;
  try {
    const parsed = JSON.parse(fs.readFileSync(file(), "utf8"));
    state.removed = Array.isArray(parsed?.removed) ? parsed.removed.filter(validRemoval) : [];
    state.entries = Array.isArray(parsed?.notifications) ? parsed.notifications.filter(isEntry) : [];
  } catch (error) {
    if (error?.code !== "ENOENT") console.warn(`[pi-web] Ignoring unreadable notifications file: ${error.message}`);
    state.entries = [];
  }
  return state.entries;
}

// Send explicit, text-free removal events on Hub samples. A missing entry
// alone may simply have aged out of the node's bounded notification list.
function validRemoval(row) {
  return row && ["pi","claude","codex"].includes(row.kind) && typeof row.id === "string" &&
    row.id.length <= 200 && Number.isFinite(row.at) && row.at >= Date.now() - MAX_AGE_MS;
}
function recordRemoval(kind, id, notificationsOnly = false) {
  const row = {kind, id, at: Date.now(), ...(notificationsOnly && {notificationsOnly})};
  if (!validRemoval(row)) return;
  state.removed = [...(state.removed || []).filter(r => validRemoval(r) && (r.kind !== kind || r.id !== id)), row].slice(-1000);
}
function save() {
  const target = file();
  const temp = `${target}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(temp, JSON.stringify({ version: 1, notifications: state.entries, ...(state.removed?.length && { removed: state.removed }) }), { mode: 0o600 });
    fs.renameSync(temp, target);
  } catch (error) {
    // The list still works in memory; it just will not survive a restart.
    console.warn(`[pi-web] Unable to save notifications: ${error.message}`);
  }
}

/** Drops entries older than 7 days and keeps the newest 200. Entries are stored oldest first. */
function prune(now = Date.now()) {
  const entries = load();
  const kept = entries.filter((entry) => now - entry.createdAt < MAX_AGE_MS).slice(-MAX_ENTRIES);
  if (kept.length === entries.length) return false;
  state.entries = kept;
  return true;
}

function text(value, max) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

/**
 * Records one event. Older unread entries for the same target are marked read:
 * only the latest state of a chat, session or terminal needs attention.
 */
function add({ kind, event, targetId, cwd, projectRoot, title, detail, path: targetPath, replyPending, source, elapsedMs, editFiles }) {
  if (!KINDS.has(kind) || !EVENTS.has(event) || typeof targetId !== "string" || !targetId) return null;
  const entries = load();
  // A dev-task notice (source "dev-task") is not an answer to a chat's pending reply hint: older entries
  // stay as they are. Lookups of "the chat's latest entry" skip dev-task entries (see replyPendingIn, SessionSidebar).
  const devTask = source === "dev-task";
  // It also leaves older entries unread/unchanged: it is separate from the chat's own outcomes. And a
  // later ordinary entry never marks a dev-task notice read: it stays unread until the user views it.
  if (!devTask) for (const entry of entries) if (entry.kind === kind && entry.targetId === targetId && entry.source !== "dev-task") { entry.read = true; if (entry.replyPending) entry.replyPending = false; }
  const safeDetail = replyPending === true && typeof detail === "string" ? detail.replace(/\r\n?/g, "\n").trim().slice(0, 800) : text(detail, 300);
  const entry = {
    id: crypto.randomUUID(),
    kind,
    event,
    targetId,
    cwd: typeof cwd === "string" ? cwd : "",
    // Set when it differs from cwd (a Pi session in a worktree).
    ...(typeof projectRoot === "string" && projectRoot && projectRoot !== cwd ? { projectRoot } : {}),
    title: text(title, 120) || targetId,
    // A Pi session file, so the browser can open the session.
    ...(typeof targetPath === "string" && targetPath ? { path: targetPath } : {}),
    ...(safeDetail ? { detail: safeDetail } : {}),
    ...(Number.isSafeInteger(elapsedMs) && elapsedMs >= 0 && { elapsedMs }),
    ...(Array.isArray(editFiles) && editFiles.length && { editFiles: editFiles.slice(0, 12)
      .filter(file => typeof file === "string").map(file => text(file.split(/[\\/]/).pop(), 100)).filter(Boolean) }),
    createdAt: Date.now(),
    read: false,
    ...(devTask ? { source: "dev-task" } : {}),
    ...(replyPending === true && event === "completed" ? { replyPending: true } : {}),
  };
  entries.push(entry);
  prune();
  save();
  workspaceStatus.notify("notifications");
  void push.send(entry);
  return entry;
}

/** Read receipts never answer a question. Only a new prompt or an explicit dismissal clears this hint. */
function resolveReplies({ kind, targetId, ids } = {}) {
  const wanted = new Set(Array.isArray(ids) ? ids : []);
  let changed = 0;
  for (const entry of load()) {
    if (!entry.replyPending || !(wanted.has(entry.id) || (entry.kind === kind && entry.targetId === targetId))) continue;
    entry.replyPending = false;
    changed++;
  }
  if (changed) { save(); workspaceStatus.notify("notifications"); }
  return changed;
}

/** Marks `ids` (or every entry with `all`) read; returns how many changed. */
function markRead({ ids, all = false } = {}) {
  const wanted = new Set(Array.isArray(ids) ? ids : []);
  let changed = 0;
  for (const entry of load()) {
    if (entry.read || (!all && !wanted.has(entry.id))) continue;
    entry.read = true;
    changed += 1;
  }
  if (changed) {
    save();
    workspaceStatus.notify("notifications");
  }
  return changed;
}

// Old builds left notifications behind on delete. Do not infer deletion from
// an incomplete catalog, an archived chat, or a temporarily unavailable root.
function pruneMissingPi(root, known) {
  const entries = load();
  const remaining = entries.filter(entry => {
    if (entry.kind !== "pi" || known.has(entry.targetId) || typeof entry.path !== "string" ||
        !entry.path.endsWith(".jsonl") || path.dirname(path.dirname(entry.path)) !== root) return true;
    try { fs.lstatSync(entry.path); return true; }
    catch (cause) {
      if (cause.code !== "ENOENT") return true;
      try { return !fs.statSync(path.dirname(entry.path)).isDirectory(); }
      catch { return true; }
    }
  });
  if (entries.length === remaining.length) return;
  for (const entry of entries) if (!remaining.includes(entry)) recordRemoval(entry.kind, entry.targetId, true);
  state.entries = remaining;
  save();
  workspaceStatus.notify("notifications");
}

function removeTarget(kind, targetId, cwd) {
  if (cwd) {
    try { global.__piWebForgetQueue?.({ kind, id:targetId, cwd }); }
    catch { console.warn("[pi-web] Could not clear the deleted conversation queue."); }
  }
  const entries = load();
  const remaining = entries.filter(entry => entry.kind !== kind || entry.targetId !== targetId);
  recordRemoval(kind, targetId);
  state.entries = remaining;
  save();
  workspaceStatus.notify("notifications");
}

/** Newest first. */
function list() {
  if (prune()) save();
  return [...load()].reverse();
}

function snapshot(options) {
  const notifications = list();
  return { notifications, ...(options?.taskDetails && state.removed?.length && { removed: state.removed.filter(validRemoval) }), unread: notifications.filter((entry) => !entry.read).length };
}
workspaceStatus.registerProvider("notifications", snapshot);

function _resetForTests() {
  state.entries = null;
  state.removed = [];
  workspaceStatus.registerProvider("notifications", snapshot);
}

module.exports = { pruneMissingPi, removeTarget, add, markRead, resolveReplies, list, MAX_AGE_MS, MAX_ENTRIES, _resetForTests };
