/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// Which sessions Bots started for their work, so that a project's lists show them apart from the user's own.
// Kept beside the ledgers, which forget old work, and also after a Bot was deleted. A session of the user's
// that a Bot went on in is still theirs and not in here.
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const MAX_SESSIONS = 10_000;
const file = () => path.join(process.env.TIANFORGE_BOTS_DIR || path.join(os.homedir(), ".tianforge", "bots"), "sessions.json");
const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

let known = { version: "", names: {}, sessions: {}, workspace: {}, access: {} };
function read() {
  const stat = fs.statSync(file(), { throwIfNoEntry: false });
  const version = stat ? `${file()} ${stat.ino} ${stat.mtimeMs} ${stat.size}` : "";
  if (known.version === version) return known;
  let value = {};
  try { if (stat) value = JSON.parse(fs.readFileSync(file(), "utf8")); }
  catch (error) { console.warn(`[bots] ${file()} cannot be read: ${error.message}`); }
  return known = { version, access: isRecord(value.access) ? value.access : {}, names: isRecord(value.names) ? value.names : {}, sessions: isRecord(value.sessions) ? value.sessions : {}, workspace: isRecord(value.workspace) ? value.workspace : {} };
}
// Workspace workers share the main chat's cwd. Keep their role even after the ordinary display index rolls over.
function write(names, sessions, workspace, access = read().access) {
  const target = file(), temp = `${target}.${crypto.randomUUID()}.tmp`;
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(temp, JSON.stringify({ names, workspace, access, sessions: Object.fromEntries(Object.entries(sessions).slice(-MAX_SESSIONS)) }), { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, target);
  } finally { fs.rmSync(temp, { force: true }); }
}

/** `ids` were started for work of this Bot. */
function noteBotSessions(bot, ids, workspaceIds = []) {
  const { names, sessions, workspace } = read();
  const fresh = ids.filter((id) => sessions[id] !== bot.id);
  const local = workspaceIds.filter((id) => workspace[id] !== bot.id);
  if (fresh.length || local.length) write({ ...names, [bot.id]: bot.name },
    { ...sessions, ...Object.fromEntries(fresh.map((id) => [id, bot.id])) },
    { ...workspace, ...Object.fromEntries(local.map((id) => [id, bot.id])) });
}
function renameBot({ id, name }) {
  const { names, sessions, workspace } = read();
  if (names[id] !== undefined && names[id] !== name) write({ ...names, [id]: name }, sessions, workspace);
}
// Work a Bot handed out, told by its first message (lib/bot-work.ts) or its folder, for sessions this list does not
// know: of a Bot that was deleted with its list, or started before the list was kept.
const HANDED_OUT = /^【Bot 派活】\s*([^：:\n]{1,60})[：:]/;
const WORK_FOLDER = /-worktrees[\\/]bot-w-[0-9a-f]{8}$/;
function workOf(session) {
  const first = [session.firstMessage, session.title, session.name].find((text) => typeof text === "string" && HANDED_OUT.test(text.trim()));
  if (first) return HANDED_OUT.exec(first.trim())[1].trim();
  return typeof session.cwd === "string" && WORK_FOLDER.test(session.cwd) ? "Bot" : null;
}

/** The session with `bot: { id, name }` when one started it; `id` is empty when only the session itself tells. */
function withBot(session) {
  if (taken(session.id)) return session;
  const { names, sessions, workspace } = read(), id = workspace[session.id] ?? sessions[session.id];
  if (typeof id === "string") return { ...session, bot: { id, name: String(names[id] ?? "Bot") } };
  const name = workOf(session);
  return name ? { ...session, bot: { id: "", name } } : session;
}

const hidden = (id) => read().access[id] === "private";
const taken = (id) => read().access[id] === "user";
function visibility(id, mode) {
  const { names, sessions, workspace, access } = read();
  const next = { ...access };
  if (mode === "project") delete next[id];
  else next[id] = mode;
  write(names, sessions, workspace, next);
}
module.exports = { hidden, taken, visibility, noteBotSessions, renameBot, withBot, isWorkspaceWorker: (id) => typeof read().workspace[id] === "string" };
