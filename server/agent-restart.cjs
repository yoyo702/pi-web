/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const { activity } = require("./agent-activity.cjs");
const { interruptedSessions } = require("./interrupted-sessions.cjs");
const { randomUUID } = require("node:crypto");
const bus = require("./workspace-status.cjs");
const { readBody } = require("./http-body.cjs");
const { writeJson } = require("./auth-http.cjs");

const grace = 10000;
function createRestart({ file, restart, inspect = activity, now = Date.now, notify = () => bus.notify("server_code") }) {
  const { capture, remove, broken } = interruptedSessions(file, now);
  let status = {}, stopped = false;
  let waiting = false, idleAt = null, writes = 0;
  const boot = randomUUID();
  // The persisted token survives a failed start or a crash before acceptance.
  const claims = new Map();
  function reserve(kind, id, token) {
    if (stopped || broken || status.error || !kind || !id ||
        inspect().tasks.some(t => t.kind === kind && t.id === id)) return false;
    if (claims.has(token) || !status.interrupted?.some(row =>
      row.token === token && row.kind === kind && row.id === id)) return false;
    const claim = { kind, id };
    claims.set(token, claim);
    idleAt = null;
    tick();
    return accepted => {
      if (claims.get(token) !== claim || claim.accepted) return;
      if (accepted) claim.accepted = true;
      else claims.delete(token);
      tick();
    };
  }
  function update() {
    if (stopped || broken) return;
    const { tasks, terminals, pending } = inspect();
    // Commit the accepted token and the live turn in one atomic snapshot.
    // If persistence fails, leave the claim locked for the next tick to retry.
    const reserved = [...claims.values()].filter(row => !row.accepted);
    const accepted = new Set([...claims].filter(([, row]) => row.accepted).map(([token]) => token));
    const interrupted = capture(tasks.filter(task =>
      !reserved.some(row => task.kind === row.kind && task.id === row.id)), accepted)
      .filter(row => !claims.has(row.token));
    for (const token of accepted) claims.delete(token);
    const busy = tasks.length + pending + writes + claims.size;
    if (!waiting || busy || terminals) idleAt = null;
    else idleAt ??= now();
    const seconds = idleAt === null ? null : Math.max(0, Math.ceil((idleAt + grace - now()) / 1000));
    const next = { boot, enabled: !!restart, waiting, busy, terminals, seconds, interrupted };
    if (JSON.stringify(status) !== JSON.stringify(next)) { status = next; notify(); }
    if (seconds === 0) { stopped = true; restart(); }
  }
  function tick() {
    try { update(); } catch (err) {
      idleAt = null;
      if (!status.error) console.warn("Agent restart check failed:", err.message);
      if (!status.error || status.waiting !== waiting) {
        status = { ...status, waiting, seconds: null, error: true };
        notify();
      }
    }
  }
  function track(res) {
    writes++;
    idleAt = null;
    res.once("close", () => { writes--; });
  }
  function change({ action, token, boot: expected } = {}) {
    if (stopped || broken || expected !== boot) return 409;
    if (action === "cancel") waiting = false;
    else if (action === "schedule" && restart && !status.error) waiting = true;
    else if (action === "dismiss") {
      if (claims.has(token) || !remove(token)) return 409;
    } else return 400;
    tick();
    return 200;
  }
  async function handle(req, res) {
    if (req.method !== "POST") return writeJson(res, 405, { error: "POST required" });
    let data;
    try { data = JSON.parse(await readBody(req, 2048)); } catch { return writeJson(res, 400, { error: "Invalid request" }); }
    const code = change(data ?? {});
    return writeJson(res, code, code === 200 ? status : { error: "State changed. Refresh and try again." });
  }
  return { reserve, tick, track, change, handle, snapshot: () => status, stop() { waiting = false; tick(); stopped = true; } };
}
module.exports = { createRestart, activity };
