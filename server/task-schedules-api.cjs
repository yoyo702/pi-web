/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const store = require("./task-schedules.cjs");
const { defaultScheduler } = require("./task-scheduler.cjs");
const { readJsonBody } = require("./http-body.cjs");
const terminals = require("./agents/terminal-api.cjs");
const manager = require("./agents/terminal-manager.cjs");
function isPath(pathname) { return pathname === "/api/task-schedules" || pathname.startsWith("/api/task-schedules/"); }
function send(res, status, body) { res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(status === 204 ? undefined : JSON.stringify(body)); }
async function handle(req, res, url, { isSameOrigin }) {
  if (req.method !== "GET" && !isSameOrigin(req)) return send(res, 403, { error: "cross-origin request rejected" });
  const parts = url.pathname.slice("/api/task-schedules".length).split("/").filter(Boolean);
  if (parts.length > 2 || parts.some((part) => !/^[a-z0-9-]+$/i.test(part))) return send(res, 404, { error: "not found" });
  try {
    const cwd = terminals.authorizedCwd(url.searchParams.get("cwd"));
    const scheduler = defaultScheduler();
    const [id, action] = parts;
    if (!id && req.method === "GET") {
      const snapshot = store.list(cwd);
      const available = new Set(manager.listTerminals(cwd).map((terminal) => terminal.id));
      return send(res, 200, { ...snapshot, runs: snapshot.runs.map((run) => ({ ...run, terminalAvailable: available.has(run.terminalId) })), scheduler: scheduler.state() });
    }
    if (!id && req.method !== "POST" || id && !action && !["PUT", "DELETE"].includes(req.method) || action && (req.method !== "POST" || !["run", "stop"].includes(action))) return send(res, 405, { error: "method not allowed" });
    let body;
    try { body = await readJsonBody(req, 64 * 1024); } catch (cause) { return send(res, 400, { error: cause.message }); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return send(res, 400, { error: "Expected a JSON object" });
    if (!id) return send(res, 201, { job: store.create(body, cwd) });
    if (action === "stop") { scheduler.stopRun(id, cwd); return send(res, 200, { stopped: true }); }
    if (action === "run") {
      if (!scheduler.state().available) return send(res, 503, { error: "Scheduler is not running. Restart the pi-web server to enable it." });
      return send(res, 202, { job: store.requestRun(id, cwd, body.version) });
    }
    if (req.method === "DELETE") { store.remove(id, cwd, body.version); return send(res, 200, { deleted: true }); }
    return send(res, 200, { job: store.update(id, body, cwd) });
  } catch (cause) {
    const code = cause.code;
    const status = code === "not_found" ? 404 : ["store_busy", "conflict", "run_active", "too_many_schedules"].includes(code) ? 409 : code === "forbidden_cwd" ? 403 : code === "storage_unavailable" ? 503 : cause instanceof store.ScheduleError || code?.startsWith("invalid_") ? 400 : 500;
    return send(res, status, { error: status === 500 ? "Could not update task schedules" : cause.message, code });
  }
}
module.exports = { isPath, handle };
