/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
// On every boot, only records left by the previous process are recoverable.
// A normal turn finishing removes its live record. Never persist commands or prompts.
const week = 7 * 86400000;
function interruptedSessions(file, now) {
  let records = [], last = "[]", broken = false;
  try {
    const contents = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(contents)) throw Error("Invalid restart records");
    records = contents.filter(row => row && ["pi", "codex", "claude"].includes(row.kind) &&
      typeof row.id === "string" && typeof row.token === "string" && typeof row.activity === "string" &&
      Number.isFinite(row.at) && now() - row.at < week).slice(-100);
    last = JSON.stringify(contents);
  } catch (err) {
    if (err.code !== "ENOENT") { broken = true; console.warn("Cannot read interrupted sessions. Restart scheduling disabled."); }
  }
  const recovered = new Set(records.map(row => row.token));
  function save(rows) {
    const data = JSON.stringify(rows);
    if (last !== data) {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = file + "." + process.pid + ".tmp";
      fs.writeFileSync(tmp, data, { mode: 0o600 });
      fs.renameSync(tmp, file);
      last = data;
    }
    records = rows;
  }
  function remove(token, kind, id) {
    if (broken || !recovered.has(token) || !records.some(r => r.token === token && now() - r.at < week &&
        (kind === undefined || (r.kind === kind && r.id === id)))) return false;
    save(records.filter(r => r.token !== token));
    recovered.delete(token);
    return true;
  }
  function capture(tasks, accepted) {
    const rows = records.filter(r => recovered.has(r.token) && !accepted.has(r.token) && now() - r.at < week &&
      !tasks.some(t => t.kind === r.kind && t.id === r.id));
    const interrupted = rows.slice();
    for (const { kind, id, progress, approval } of tasks) {
      if (!id) continue;
      const prev = records.find(r => !recovered.has(r.token) && r.kind === kind && r.id === id);
      rows.push({ kind, id, token: prev?.token ?? randomUUID(), at: progress?.updatedAt || prev?.at || now(),
        activity: approval ? "Waiting for approval" : String(progress?.activity || "Work in progress").slice(0, 100) });
    }
    save(rows.slice(-100));
    for (const token of accepted) recovered.delete(token);
    return interrupted;
  }
  return { capture, remove, broken };
}
module.exports = { interruptedSessions };
