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

let known = { version: "", names: {}, sessions: {} };
function read() {
  const stat = fs.statSync(file(), { throwIfNoEntry: false });
  const version = stat ? `${file()} ${stat.ino} ${stat.mtimeMs} ${stat.size}` : "";
  if (known.version === version) return known;
  let value = {};
  try { if (stat) value = JSON.parse(fs.readFileSync(file(), "utf8")); }
  catch (error) { console.warn(`[bots] ${file()} cannot be read: ${error.message}`); }
  return known = { version, names: isRecord(value.names) ? value.names : {}, sessions: isRecord(value.sessions) ? value.sessions : {} };
}
function write(names, sessions) {
  const target = file(), temp = `${target}.${crypto.randomUUID()}.tmp`;
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(temp, JSON.stringify({ names, sessions: Object.fromEntries(Object.entries(sessions).slice(-MAX_SESSIONS)) }), { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, target);
  } finally { fs.rmSync(temp, { force: true }); }
}

/** `ids` were started for work of this Bot. */
function noteBotSessions(bot, ids) {
  const { names, sessions } = read();
  const fresh = ids.filter((id) => sessions[id] !== bot.id);
  if (fresh.length) write({ ...names, [bot.id]: bot.name }, { ...sessions, ...Object.fromEntries(fresh.map((id) => [id, bot.id])) });
}
function renameBot({ id, name }) {
  const { names, sessions } = read();
  if (names[id] !== undefined && names[id] !== name) write({ ...names, [id]: name }, sessions);
}
/** The session with `bot: { id, name }` when one started it. */
function withBot(session) {
  const { names, sessions } = read(), id = sessions[session.id];
  return typeof id === "string" ? { ...session, bot: { id, name: String(names[id] ?? "Bot") } } : session;
}

module.exports = { noteBotSessions, renameBot, withBot };
