"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

// After listen, server/pi-web-server.js starts the dev-task wake dispatcher (lib/dev-tasks-wake.ts,
// a Next-side module) with one internal loopback POST — only when wakes are pending, so a dev
// server compiles no route when there is nothing to deliver. The request carries the server's
// internal token (global, never in process.env); the server admits WAKES_PATH only with it.
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");

const WAKES_PATH = "/api/development-tasks/wakes";
const WILDCARD = new Set(["0.0.0.0", "::", "[::]", ""]);

function defaultRequest(options) {
  const transport = options.protocol === "https:" ? https : http;
  const req = transport.request({ ...options, rejectUnauthorized: false, timeout: 120_000 }, (res) => {
    res.resume();
    if (res.statusCode !== 200) console.warn(`[dev-tasks wakes] starting the dispatcher answered ${res.statusCode}`);
  });
  req.on("timeout", () => req.destroy(new Error("timed out")));
  req.on("error", (error) => console.warn(`[dev-tasks wakes] could not start the dispatcher: ${error.message}`));
  req.end("{}");
}

/** Whether a Bot (lib/bots.ts) has a schedule, work that was waiting or running, or an outcome its chat has not heard of. */
function botsPending(root = process.env.TIANFORGE_BOTS_DIR || path.join(os.homedir(), ".tianforge", "bots")) {
  let names = [];
  try { names = fs.readdirSync(root); } catch { return false; }
  return names.some((name) => {
    try {
      if (JSON.parse(fs.readFileSync(path.join(root, name, "bot.json"), "utf8")).schedules?.some((schedule) => schedule.enabled)) return true;
      const list = (file) => { try { return JSON.parse(fs.readFileSync(path.join(root, name, file), "utf8")); } catch { return []; } };
      if (list("handoffs.json").some((handoff) => handoff.status === "running")) return true;
      const { works = [] } = list("work.json");
      return works.some((work) => work.reportPending || ["queued", "running", "waiting_user", "checking"].includes(work.status));
    } catch { return false; }
  });
}

/**
 * `address`: the listening server's `server.address()`. The request goes to loopback for wildcard
 * and loopback binds, else to the bound interface address itself — never to a hostname that DNS
 * could resolve elsewhere, so the internal token never leaves this machine.
 * Returns true when the kick was sent (wakes pending and delivery enabled). Never throws.
 */
function kickDevTaskWakes({ address, tls, token, store = require("./dev-tasks-wakes-store.cjs"), bots = botsPending, request = defaultRequest }) {
  if (process.env.PI_WEB_DEV_TASKS_WAKES_DISABLED === "1" || !token) return false;
  if (!address || typeof address !== "object" || !address.port) return false;
  let pending = 0;
  try { pending = (store.deliverable ? store.deliverable() : store.list()).length; } catch { pending = 0; }
  if (!pending && !bots()) return false;
  const port = address.port;
  const bare = String(address.address || "").replace(/^\[|\]$/g, "");
  const hostname = WILDCARD.has(bare) || bare.startsWith("127.") || bare === "::ffff:127.0.0.1" ? "127.0.0.1" : bare;
  const hostHeader = `${hostname.includes(":") ? `[${hostname}]` : hostname}:${port}`;
  try {
    request({ protocol: tls ? "https:" : "http:", hostname, port, path: WAKES_PATH, method: "POST",
      headers: { host: hostHeader, "content-type": "application/json", "x-pi-web-internal": token } });
  } catch (error) { console.warn(`[dev-tasks wakes] could not start the dispatcher: ${error.message}`); return false; }
  return true;
}

module.exports = { kickDevTaskWakes, botsPending, WAKES_PATH };
