/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// Which sessions were started or gone on with in TianForge. Pi, Claude and Codex keep all sessions of a computer
// in one place, also those of a terminal elsewhere or of another program, and record little about where one came
// from. The lists show all of them; the phone's home page only those from here. Written in the web process alone.
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const MAX_SESSIONS = 5_000;
const file = () => process.env.PI_WEB_SESSIONS_HERE_FILE || path.join(os.homedir(), ".pi-web", "sessions-here.json");

let known = { version: "", since: 0, ids: new Set() };
function read() {
  const stat = fs.statSync(file(), { throwIfNoEntry: false });
  const version = stat ? `${file()} ${stat.ino} ${stat.mtimeMs} ${stat.size}` : "";
  if (version && known.version === version) return known;
  let value = null;
  try { if (stat) value = JSON.parse(fs.readFileSync(file(), "utf8")); }
  catch (error) { console.warn(`[pi-web] ${file()} cannot be read: ${error.message}`); }
  if (!Number.isFinite(value?.since)) return write(Date.now(), []);
  return known = { version, since: value.since, ids: new Set(Array.isArray(value.ids) ? value.ids : []) };
}
function write(since, ids) {
  const target = file(), temp = `${target}.${crypto.randomUUID()}.tmp`;
  // Without the file the lists stay complete; only where a session came from is guessed.
  known = { version: "", since, ids: new Set(ids.slice(-MAX_SESSIONS)) };
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(temp, JSON.stringify({ since, ids: [...known.ids] }), { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, target);
    const stat = fs.statSync(target);
    known.version = `${target} ${stat.ino} ${stat.mtimeMs} ${stat.size}`;
  } catch (error) {
    console.warn(`[pi-web] ${target} cannot be written: ${error.message}`);
    try { fs.rmSync(temp, { force: true }); } catch { /* nothing was written */ }
  }
  return known;
}

/** The user sent something to this session here, or opened it in a terminal here. */
function noteHere(id) {
  if (typeof id !== "string" || !id || id.length > 128) return;
  const { since, ids } = read();
  if (!ids.has(id)) write(since, [...ids, id]);
}

/** Those from before there was this list are told by what they say themselves. */
function isHere(engine, session) {
  const { since, ids } = read();
  if (ids.has(session.id)) return true;
  const isOld = !(Date.parse(session.created ?? session.createdAt) >= since);
  // Nearly every Pi session came from here, and one of a terminal looks the same.
  if (engine === "pi") return isOld;
  // A chat here runs `claude --print`, but so do other programs.
  if (engine === "claude") return isOld && session.entrypoint === "sdk-cli";
  if (session.originator === "pi-web") return true;
  // A Codex in a terminal does not say which session it writes.
  if (!/^codex[-_](tui|cli|exec)/.test(session.originator ?? "") || !require("./agents/terminal-manager.cjs").codexTerminalAt(session.cwd, Date.parse(session.createdAt))) return false;
  noteHere(session.id);
  return true;
}

module.exports = { noteHere, isHere };
