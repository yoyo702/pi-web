/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// Signed-in devices and hubs. Dispatched after the server's session and
// same-origin checks, so with a password every caller here is signed in.
// Without one there are only hubs to list and sign out.
//   GET  /api/auth/devices               — { passwordRequired, devices }
//   POST /api/auth/devices/revoke        — { id }: sign that device out
//   POST /api/auth/devices/revoke-others — sign out every other device
const auth = require("./auth.cjs");
const { readBody } = require("./http-body.cjs");

function isPath(pathname) { return pathname === "/api/auth/devices" || pathname === "/api/auth/devices/revoke" || pathname === "/api/auth/devices/revoke-others"; }
function send(res, status, body, headers = {}) { res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers }); res.end(JSON.stringify(body)); }

async function handle(req, res, url) {
  const hubsOnly = !auth.configured();
  if (hubsOnly) {
    if (url.pathname === "/api/auth/devices" && req.method === "GET") return send(res, 200, { passwordRequired: false, devices: auth.listDevices(req) });
    if (url.pathname !== "/api/auth/devices/revoke" || req.method !== "POST") return send(res, 409, { passwordRequired: false, devices: [] });
    // The server checks this only when a password is set.
    if (!auth.isSameOrigin(req)) return send(res, 403, { error: "cross-origin mutation rejected" });
  }
  const secure = url.protocol === "https:";
  if (url.pathname === "/api/auth/devices") {
    if (req.method !== "GET") return send(res, 405, { error: "method not allowed" });
    return send(res, 200, { passwordRequired: true, devices: auth.listDevices(req) });
  }
  if (req.method !== "POST") return send(res, 405, { error: "method not allowed" });
  if (url.pathname === "/api/auth/devices/revoke-others") {
    const fresh = auth.revokeOtherDevices(req);
    if (!fresh) return send(res, 200, { devices: auth.listDevices(req) });
    const { token, expiresAt } = fresh;
    return send(res, 200, { devices: auth.listDevices({ headers: { cookie: `${auth.COOKIE_NAME}=${encodeURIComponent(token)}` } }) }, { "Set-Cookie": auth.cookieValue(token, expiresAt, secure) });
  }
  let body;
  try { body = JSON.parse((await readBody(req, 4 * 1024)) || "{}"); } catch { return send(res, 400, { error: "invalid request body" }); }
  if (typeof body?.id !== "string" || !body.id) return send(res, 400, { error: "id required" });
  if (hubsOnly && !body.id.startsWith("hub:")) return send(res, 409, { passwordRequired: false, devices: [] });
  const revoked = auth.revokeDevice(req, body.id);
  if (!revoked) return send(res, 404, { error: "That device is already signed out" });
  return send(res, 200, { current: revoked.current }, revoked.current ? { "Set-Cookie": auth.clearCookie(secure) } : {});
}

module.exports = { isPath, handle };
