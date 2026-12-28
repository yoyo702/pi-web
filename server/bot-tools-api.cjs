/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// POST /api/bot-tools: tool calls of a Bot's Claude or Codex chat (server/bot-tools-mcp.cjs). Like the
// terminal hooks they have no login: the chat's own token authorizes them, from this machine only.
const { readJsonBody } = require("./http-body.cjs");

function isPath(pathname) { return pathname === "/api/bot-tools"; }
function send(res, status, body) { if (res.destroyed) return; res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(body)); }

/** `isLocalAddress(name)` gets the peer address as a host name ("127.0.0.1", "[::1]"). */
async function handle(req, res, { isLocalAddress, agents = global.__tianforgeBotAgents }) {
  if (req.method !== "POST") return send(res, 405, { error: "method not allowed" });
  const remote = String(req.socket?.remoteAddress || "").toLowerCase().replace(/^::ffff:/, "");
  if (!isLocalAddress(remote.includes(":") ? `[${remote}]` : remote)) return send(res, 403, { error: "Bot tools are used from this machine only" });
  let body;
  try { body = await readJsonBody(req, 1024 * 1024); } catch (error) { return send(res, 400, { error: error.message }); }
  if (!agents) return send(res, 503, { error: "Bots are not running" });
  // The agent gave up waiting, or its process ended: a question to the user is withdrawn.
  const controller = new AbortController();
  res.on("close", () => { if (!res.writableEnded) controller.abort(); });
  try { send(res, 200, await agents.call(body?.token, body?.method, body?.params, controller.signal)); }
  catch (error) { send(res, Number(error?.status) || 500, { error: error?.message || "The tool failed" }); }
}

module.exports = { isPath, handle };
