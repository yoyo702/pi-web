/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// Web Push for this device:
//   POST /api/push              { endpoint? } → { publicKey, subscribed, events }
//   POST /api/push/subscribe    { subscription, events? } (PushSubscription.toJSON())
//   POST /api/push/events       { endpoint, events }  (404 for an unknown device)
//   POST /api/push/unsubscribe  { endpoint }
// `events` lists what the device hears: approval, failed, completed.
// The status is a POST so the endpoint (a capability URL) stays out of logs.
// pi-web-server.js rejects cross-origin requests even without a password;
// requiring JSON also rules out form posts from other sites.
const push = require("./web-push.cjs");
const { readBody } = require("./http-body.cjs");

const PATHS = new Set(["/api/push", "/api/push/subscribe", "/api/push/events", "/api/push/unsubscribe"]);
const HUB_PATHS = new Set(["/api/push/devices", "/api/push/notices", "/api/push/live", "/api/push/history", "/api/push/receipt", "/api/push/test", "/api/push/preferences", "/api/push/view"]);
function isPath(pathname) { return PATHS.has(pathname) || (!!globalThis.__piWebHub && HUB_PATHS.has(pathname)); }
function send(res, status, body) { res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(status === 204 ? undefined : JSON.stringify(body)); }

async function handle(req, res, url, delivery) {
  if (req.method !== "POST") return send(res, 405, { error: "method not allowed" });
  if (!String(req.headers["content-type"] || "").toLowerCase().startsWith("application/json")) return send(res, 415, { error: "expected application/json" });
  let body;
  try { body = JSON.parse((await readBody(req, 16 * 1024)) || "{}"); } catch { return send(res, 400, { error: "invalid request body" }); }
  try {
    if (url.pathname === "/api/push") {
      const events = typeof body?.endpoint === "string" ? push.eventsFor(body.endpoint) : null;
      return send(res, 200, { publicKey: push.publicKey(), subscribed: events !== null, events: events ?? push.EVENTS });
    }
    if (url.pathname === "/api/push/subscribe") {
      push.subscribe(body?.subscription, { userAgent: req.headers["user-agent"], events: body?.events });
      return send(res, 204, {});
    }
    if (delivery && url.pathname === "/api/push/notices") {
      const result = delivery.notices(body || {});
      if (body?.action === "list" && body.tones === true) {
        return send(res, 200, { notices: result, tones: delivery.tones(body.endpoint, body.target) });
      }
      return send(res, result ? 200 : 400, result || { error: "Check the reminder time and conversation." });
    }
    if (delivery && url.pathname === "/api/push/devices") return send(res, 200, delivery.devices(body?.endpoint));
    if (delivery && url.pathname === "/api/push/history") return send(res, 200, delivery.history(typeof body?.endpoint === "string" ? body.endpoint : ""));
    if (typeof body?.endpoint !== "string") return send(res, 400, { error: "endpoint is required" });
    if (delivery && url.pathname === "/api/push/receipt") {
      return send(res, delivery.receipt(body.endpoint, body.deliveryId, body.status, body.channel) ? 204 : 404, {});
    }
    if (delivery && url.pathname === "/api/push/live") {
      if (!push.isSubscribed(body.endpoint)) return send(res, 404, {});
      return delivery.live(body.endpoint, res);
    }
    if (globalThis.__piWebHub && url.pathname === "/api/push/preferences") {
      const prefs = push.preferences(body.endpoint, body.preferences);
      return prefs ? send(res, 200, prefs) : send(res, 404, { error: "This device is not subscribed" });
    }
    if (globalThis.__piWebHub && url.pathname === "/api/push/view") {
      return push.updateView(body.endpoint, body.tab, body.target) ? send(res, 204, {}) : send(res, 404, { error: "Device not subscribed" });
    }
    if (globalThis.__piWebHub && url.pathname === "/api/push/test") {
      if (body.testId !== undefined && (typeof body.testId !== "string" || !/^[a-zA-Z0-9-]{1,64}$/.test(body.testId))) return send(res, 400, {});
      const status = await push.testDevice(body.endpoint, body.testId, delivery?.test);
      return send(res, status, { error: status === 429 ? "Wait 10 seconds before testing again." : status === 502 ? "Push service did not accept the request." : "Subscribe this device again." });
    }
    if (url.pathname === "/api/push/events") return push.setEvents(body.endpoint, body.events) ? send(res, 204, {}) : send(res, 404, { error: "this device is not subscribed" });
    if (url.pathname !== "/api/push/unsubscribe") return send(res, 404, { error: "Unknown push action" });
    push.unsubscribe(body.endpoint);
    return send(res, 204, {});
  } catch (error) {
    if (error?.code === "invalid_request") return send(res, 400, { error: error.message });
    console.error("[pi-web] Push request failed:", error);
    return send(res, 500, { error: "Push request failed" });
  }
}

module.exports = { isPath, handle };
