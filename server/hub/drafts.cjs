/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const hash = text => crypto.createHash("sha256").update(text).digest("hex");
const TOMBSTONE_MS = 30 * 86400000;
const MAX_FILES = 4096;
const MAX_BYTES = 32 * 1024 * 1024;

// One private directory per machine. No paths, conversation ids or text in names.
function createDrafts(dir, { readText, writeFile, HubStoreError }) {
  const root = path.join(dir, "drafts");
  const folder = id => path.join(root, hash(id));
  const usage = new Map();
  function parse(raw) {
    try {
      const item = JSON.parse(raw);
      if (typeof item?.revision === "string" && typeof item.value === "string") return item;
    } catch { /* Do not log JSON parser errors containing the user's draft. */ }
    throw new HubStoreError("hub_data_damaged", "Draft is unreadable.");
  }
  function scan(id) {
    const now = Date.now();
    const cached = usage.get(id);
    if (cached && now - cached.at < 3600000) return cached;
    const stats = { at: now, count: 0, bytes: 0 };
    const base = folder(id);
    for (const name of fs.existsSync(base) ? fs.readdirSync(base) : []) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const file = path.join(base, name);
      const stat = fs.statSync(file);
      if (now - stat.mtimeMs > TOMBSTONE_MS) {
        const saved = parse(readText(file));
        if (saved.value === "" && now - saved.updatedAt > TOMBSTONE_MS) {
          fs.unlinkSync(file);
          continue;
        }
      }
      stats.count++;
      stats.bytes += stat.size;
    }
    usage.set(id, stats);
    return stats;
  }
  function draft(id, key, base, value, known) {
    const stats = scan(id);
    const directory = folder(id);
    const target = path.join(directory, hash(key) + ".json");
    let raw = readText(target);
    if (raw === null) {
      // Import pre-release flat files only when the exact owner and key are known.
      const old = path.join(root, hash(JSON.stringify([id, key])) + ".json");
      const legacy = readText(old);
      if (legacy !== null) {
        raw = JSON.stringify({ ...parse(legacy), updatedAt: Date.now() });
        writeFile(directory, target, raw);
        fs.unlinkSync(old);
        stats.count++;
        stats.bytes += Buffer.byteLength(raw);
      }
    }
    const { revision, value: text } = raw === null ? { revision: "", value: "" } : parse(raw);
    if (value === undefined && known === revision) return { revision, unchanged: true };
    const current = { revision, value: text };
    if (value === undefined || value === text) return current;
    // A retired tombstone never accepts a stale nonempty base.
    if (base !== revision) return { ...current, conflict: true };
    const next = { revision: crypto.randomUUID(), value };
    const content = JSON.stringify({ ...next, updatedAt: Date.now() });
    const delta = Buffer.byteLength(content) - Buffer.byteLength(raw ?? "");
    if ((raw === null && stats.count >= MAX_FILES) || (delta > 0 && stats.bytes + delta > MAX_BYTES)) {
      throw new HubStoreError("draft_quota", "Hub draft storage is full.");
    }
    writeFile(directory, target, content);
    if (raw === null) stats.count++;
    stats.bytes += delta;
    return next;
  }
  return {
    draft,
    stats(id) { return { ...scan(id), maxFiles: MAX_FILES, maxBytes: MAX_BYTES }; },
    remove(id) { usage.delete(id); fs.rmSync(folder(id), { recursive: true, force: true }); },
  };
}
module.exports = { createDrafts };
