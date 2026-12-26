/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// Connecting this machine to a hub (hub-grants.cjs):
//   POST   /api/hub-link/create   — signed-in page, not a hub: { token, expiresAt } of a one-time link
//   POST   /api/hub-link/redeem   — hub, { token, hubName }: { grantId, secret, ...machine }
//   POST   /api/hub-link/session  — hub, { grantId, secret }: { token, expiresAt, ...machine }
//   DELETE /api/hub-link/grant    — hub session: remove its own grant
// The hub's server calls redeem and session without a login; the link and the
// grant authorize them, and wrong ones count as failed sign-ins. A grants file
// that cannot be used answers 503, never "grant_revoked".
const os = require("node:os");
const auth = require("./auth.cjs");
const hubGrants = require("./hub-grants.cjs");
const { readJsonBody } = require("./http-body.cjs");
const { version } = require("../package.json");

const pairings = require("./confirmed-pairing.cjs").createPairings();
const PUBLIC_PATHS = new Set(["/api/hub-link/redeem", "/api/hub-link/session"]);
/** Handled before the login check. */
function isPublicPath(pathname) { return PUBLIC_PATHS.has(pathname); }
function isPath(pathname) { return isPublicPath(pathname) || pathname === "/api/hub-link/pair" || pathname === "/api/hub-link/create" || pathname === "/api/hub-link/grant"; }
function send(res, status, body) { res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(body)); }

function machine() {
  return { machineName: (process.env.PI_WEB_INSTANCE_NAME ?? "").trim() || os.hostname(), version, protocol: 1 };
}

async function handle(req, res, url) {
  try { return await dispatch(req, res, url); } catch (error) {
    if (!(error instanceof hubGrants.HubGrantsError)) throw error;
    return send(res, 503, { error: error.message, code: error.code });
  }
}

async function dispatch(req, res, url) {
  if (req.method !== (url.pathname === "/api/hub-link/grant" ? "DELETE" : "POST")) return send(res, 405, { error: "method not allowed" });
  if (url.pathname === "/api/hub-link/pair") return pairings.manage(req, res);
  if (isPublicPath(url.pathname)) return handleHubServer(req, res, url);
  if (auth.signInRequired(req)) return send(res, 401, { error: "authentication required" });
  // Also without a password.
  if (!auth.isSameOrigin(req)) return send(res, 403, { error: "cross-origin mutation rejected" });
  const hub = auth.getHubFromRequest(req);
  if (url.pathname === "/api/hub-link/create") {
    // Or a hub could prepare its own return before it is revoked.
    if (hub) return send(res, 403, { error: "Create hub links on the machine itself, not through a hub" });
    return send(res, 200, hubGrants.createLinkToken());
  }
  if (!hub) return send(res, 401, { error: "A hub session is required", code: "hub_session_required" });
  return send(res, 200, { revoked: hubGrants.revokeGrant(hub.grantId, req) });
}

async function handleHubServer(req, res, url) {
  // Browsers never call these. Refusing them before anything is counted keeps
  // another site from using up its visitor's sign-in attempts.
  if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) return send(res, 403, { error: "only a hub server can call this" });
  if (!String(req.headers["content-type"] || "").toLowerCase().startsWith("application/json")) return send(res, 415, { error: "expected application/json" });
  const key = auth.clientKey(req);
  let body;
  try { body = await readJsonBody(req, 4 * 1024); } catch (error) { return send(res, 400, { error: error.message }); }
  // The limit is shared with passwords, and behind a proxy by all clients. It must not keep out
  // a hub that may come in: links and secrets are random and too long to be guessed.
  const refuse = (answer) => {
    if (auth.isRateLimited(key)) return send(res, 429, { error: "too many failed attempts; try again later" });
    auth.recordFailure(key);
    return send(res, 401, answer);
  };
  if (url.pathname === "/api/hub-link/redeem") {
    const grant = typeof body?.token === "string" && body.token.length === 37 && body.token.startsWith("pair_")
      ? pairings.claim(body.token, body.proof, body.hubName, key, ({ name, address }) =>
        hubGrants.issueGrant({ hubName: name, address }))
      : hubGrants.redeemLinkToken(body?.token, { hubName: body?.hubName, address: key });
    if (grant?.pending) return send(res, 202, { pending: grant.pending });
    if (grant) return send(res, 200, { ...grant, ...machine() });
    return refuse({ error: "This hub link has expired or was already used. Create a new one on the machine.", code: "invalid_link" });
  }
  const session = hubGrants.openSession(body?.grantId, body?.secret, { origin: key });
  if (session) return send(res, 200, { ...session, ...machine() });
  return refuse({ error: "This machine no longer accepts the hub. Connect it again with a new link.", code: "grant_revoked" });
}

module.exports = { isPath, isPublicPath, handle, machine };
