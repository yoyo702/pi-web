/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const hubGrants = require("./hub-grants.cjs");

// A hub sets its own: browsers send a host's cookies to every port, so the hub
// and a pi-web on the same machine must not share one.
const COOKIE_NAME = process.env.PI_WEB_SESSION_COOKIE || "pi_web_session";
const HUB_DEVICE_PREFIX = "hub:";
const SESSION_TTL_MS = 1000 * 60 * 60 * 24;
const PAIRING_TTL_MS = 1000 * 60 * 5;
const MAX_PAIRING_TOKENS = 32;
const LOGIN_WINDOW_MS = 1000 * 60 * 15;
const MAX_LOGIN_FAILURES = 8;
const MAX_FAILURE_RECORDS = 1024;

const state = global.__piWebAuthState || {
  sessions: new Map(),
  failures: new Map(),
};
global.__piWebAuthState = state;
state.pairings ||= new Map();
// Long-lived connections (event streams, terminal sockets) check the session
// only when they open; signing a device out closes the ones it still holds.
state.connections ||= new Set();

// Session tokens are stateless HMACs, so logout must be remembered until the
// token would have expired anyway — including across restarts, or a stolen
// cookie from a signed-out browser becomes valid again. Only SHA-256 hashes of
// revoked tokens are stored.
const revokedSessionsFile = process.env.PI_WEB_REVOKED_SESSIONS_FILE || path.join(os.homedir(), ".pi-web", "revoked-sessions.json");
function tokenHash(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}
function loadRevokedSessions() {
  const revoked = new Map();
  try {
    const stored = JSON.parse(fs.readFileSync(revokedSessionsFile, "utf8"));
    const now = Date.now();
    for (const [hash, expiresAt] of Object.entries(stored)) {
      if (typeof expiresAt === "number" && expiresAt > now) revoked.set(hash, expiresAt);
    }
  } catch { /* nothing revoked yet */ }
  return revoked;
}
// Write-then-rename: a torn write would read back as "nothing signed out".
function writePrivateFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tempPath = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, content, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tempPath, file);
}

function persistRevokedSessions() {
  const now = Date.now();
  for (const [hash, expiresAt] of state.revoked) if (expiresAt <= now) state.revoked.delete(hash);
  try {
    writePrivateFile(revokedSessionsFile, JSON.stringify(Object.fromEntries(state.revoked)));
  } catch (error) {
    console.warn("[pi-web auth] could not persist session revocation:", error instanceof Error ? error.message : error);
  }
}
state.revoked ||= loadRevokedSessions();

// Signed-in devices, so a user can see where they are signed in and sign a
// device out. Keyed by token hash like the revocations; raw tokens are never
// stored. `notBefore` is the "sign out everywhere else" cutoff: every token
// issued before it is rejected.
const devicesFile = process.env.PI_WEB_AUTH_DEVICES_FILE || path.join(os.homedir(), ".pi-web", "auth-devices.json");
const LAST_SEEN_RESOLUTION_MS = 1000 * 60;
function loadDevices() {
  const devices = new Map();
  let notBefore = 0;
  try {
    const stored = JSON.parse(fs.readFileSync(devicesFile, "utf8"));
    if (typeof stored?.notBefore === "number") notBefore = stored.notBefore;
    const now = Date.now();
    for (const device of Array.isArray(stored?.devices) ? stored.devices : []) {
      if (typeof device?.hash === "string" && typeof device.expiresAt === "number" && device.expiresAt > now) devices.set(device.hash, device);
    }
  } catch { /* no devices yet */ }
  return { devices, notBefore };
}
function persistDevices() {
  const now = Date.now();
  for (const [hash, device] of state.devices) if (device.expiresAt <= now) state.devices.delete(hash);
  try {
    writePrivateFile(devicesFile, JSON.stringify({ notBefore: state.notBefore, devices: [...state.devices.values()] }));
  } catch (error) {
    console.warn("[pi-web auth] could not persist signed-in devices:", error instanceof Error ? error.message : error);
  }
}
if (!state.devices) Object.assign(state, loadDevices());

// Move the password out of process.env as soon as the server loads auth so
// agent bash tools and spawned CLIs (which inherit process.env) never see it.
// Next route handlers run in this same process and share `state` via global.
if (process.env.PI_WEB_PASSWORD) {
  state.password = process.env.PI_WEB_PASSWORD;
  delete process.env.PI_WEB_PASSWORD;
}
// Sign sessions with a key derived from the password rather than the password
// itself, so a leaked cookie signature oracle never equals the login secret.
state.signingKey ||= state.password ? crypto.createHmac("sha256", state.password).update("pi-web-session-signing-v1").digest() : null;

function configured() {
  return Boolean(state.password);
}

/** The key hub grant secrets are hashed with, kept apart from session signatures; null without a password. */
function hubGrantKey() {
  return state.signingKey ? crypto.createHmac("sha256", state.signingKey).update("pi-web-hub-grants-v1").digest() : null;
}

function safeEqual(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string" || !expected) return false;
  const actualBuffer = Buffer.from(actual);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(actualBuffer, expectedBuffer);
}

function parseCookies(header) {
  const values = Object.create(null);
  if (!header) return values;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    try {
      values[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      // Malformed percent-encoding in an unrelated cookie must not crash the server.
    }
  }
  return values;
}

function getSession(token) {
  if (!token) return null;
  if (hubGrants.isSessionToken(token)) return hubGrants.getSession(token);
  // Revocation is checked before the cache: a device signed out from another
  // browser must stop working at once, not when the cache entry expires.
  const hash = state.revoked.size > 0 ? tokenHash(token) : null;
  const revokedUntil = hash ? state.revoked.get(hash) : undefined;
  if (revokedUntil) {
    if (revokedUntil > Date.now()) { state.sessions.delete(token); return null; }
    state.revoked.delete(hash);
  }
  const session = state.sessions.get(token);
  if (session?.expiresAt <= Date.now()) {
    state.sessions.delete(token);
  } else if (session) {
    return issuedBeforeCutoff(session) ? null : session;
  }
  const verified = verifySessionToken(token);
  return verified && !issuedBeforeCutoff(verified) ? verified : null;
}

function issuedBeforeCutoff(session) {
  return state.notBefore > 0 && session.expiresAt - SESSION_TTL_MS <= state.notBefore;
}

function header(req, name) {
  const value = req?.headers?.get ? req.headers.get(name) : req?.headers?.[name];
  return typeof value === "string" ? value : "";
}

function sessionToken(req) {
  return parseCookies(header(req, "cookie"))[COOKIE_NAME];
}

/** Who is signing in, for the device list. */
function requestMeta(req, via) {
  return { userAgent: header(req, "user-agent").slice(0, 300), address: clientKey(req), via };
}

function getSessionFromRequest(req) {
  const token = sessionToken(req);
  const session = getSession(token);
  if (session?.grantId) {
    // This may find the grant revoked, which ends the session.
    hubGrants.touch(session.grantId);
    return getSession(token);
  }
  if (session) touchDevice(token, session, req);
  return session;
}

/** The hub acting in this request, also without a password; null for browsers. */
function getHubFromRequest(req) {
  const session = getSession(sessionToken(req));
  return session?.grantId ? { grantId: session.grantId, hubName: session.hubName } : null;
}

/** Whether the request names a hub session, valid or not. */
function isHubRequest(req) {
  return hubGrants.isSessionToken(sessionToken(req));
}

/** Whether to refuse a request for want of a valid session. Without a password
 * that is only a hub whose session ended: serving it like any local request
 * would leave a revoked hub working. */
function signInRequired(req) {
  return (configured() || isHubRequest(req)) && !getSessionFromRequest(req);
}

/** Record when a device was last seen, at most once a minute. Sessions from
 * before the device list existed are added on first use. */
function touchDevice(token, session, req) {
  const hash = tokenHash(token);
  const now = Date.now();
  const device = state.devices.get(hash);
  if (device) {
    if (now - device.lastSeenAt < LAST_SEEN_RESOLUTION_MS) return;
    device.lastSeenAt = now;
  } else {
    state.devices.set(hash, { hash, id: hash.slice(0, 16), createdAt: now, lastSeenAt: now, expiresAt: session.expiresAt, ...requestMeta(req, "unknown") });
  }
  persistDevices();
}

function isLoopbackAddress(address) {
  if (!address) return false;
  const normalized = address.replace(/^::ffff:/, "");
  return normalized === "127.0.0.1" || normalized === "::1";
}

/** Whether a proxy on this machine, such as Tailscale Serve, took this request over HTTPS. From elsewhere the header is only a claim. */
function isBehindLocalTls(req) {
  return isLoopbackAddress(req?.socket?.remoteAddress) && header(req, "x-forwarded-proto") === "https";
}

/** Whether the sign-in cookie may be Secure: browsers do not keep such a cookie from a page over plain HTTP,
 * so nobody could sign in there. `url` has the protocol of this server. */
function usesHttps(req, url) {
  if (url.protocol === "https:") return true;
  return isBehindLocalTls(req) && ![header(req, "origin"), header(req, "referer")].some((page) => page.startsWith("http:"));
}

/**
 * Rate-limit key for login attempts. The direct socket peer is always trusted.
 * X-Forwarded-For is only honored when that peer is loopback AND the operator
 * has explicitly opted in via PI_WEB_TRUST_PROXY=1 — otherwise X-Forwarded-For
 * is client-controlled whenever the server is exposed directly, and unconditionally
 * trusting it behind a local reverse proxy (Tailscale Serve, nginx) has the
 * opposite problem: every request's peer is 127.0.0.1, so one person's failed
 * logins would key-collide with (and lock out) everyone else.
 *
 * This assumes a single trusted local proxy that appends the address it observed
 * to X-Forwarded-For (e.g. nginx's $proxy_add_x_forwarded_for) rather than replacing
 * the header outright, so the RIGHT-most entry is the one the proxy itself saw and
 * the client cannot control — a client that sends its own X-Forwarded-For only gets
 * to control entries to the left of that, which are ignored here.
 */
function clientKey(req) {
  const remoteAddress = req?.socket?.remoteAddress || null;
  if (process.env.PI_WEB_TRUST_PROXY === "1" && isLoopbackAddress(remoteAddress)) {
    const forwardedFor = req?.headers?.["x-forwarded-for"];
    const hops = typeof forwardedFor === "string" ? forwardedFor.split(",").map((hop) => hop.trim()).filter(Boolean) : [];
    const lastHop = hops[hops.length - 1];
    if (lastHop) return lastHop;
  }
  return remoteAddress || "local";
}

function isRateLimited(key) {
  const record = state.failures.get(key);
  if (!record) return false;
  if (record.resetAt <= Date.now()) {
    state.failures.delete(key);
    return false;
  }
  return record.count >= MAX_LOGIN_FAILURES;
}

function recordFailure(key) {
  const now = Date.now();
  const record = state.failures.get(key);
  if (!record || record.resetAt <= now) {
    state.failures.delete(key);
    if (state.failures.size >= MAX_FAILURE_RECORDS) {
      // Records are inserted in resetAt order, so expired ones sit at the front.
      for (const [existing, value] of state.failures) {
        if (value.resetAt > now) break;
        state.failures.delete(existing);
      }
      if (state.failures.size >= MAX_FAILURE_RECORDS) state.failures.delete(state.failures.keys().next().value);
    }
    state.failures.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    record.count += 1;
  }
}

function clearFailures(key) {
  state.failures.delete(key);
}

function verifyPassword(value) {
  return safeEqual(value, state.password);
}

function sessionSignature(value) {
  return crypto.createHmac("sha256", state.signingKey || "").update(value).digest("base64url");
}

function verifySessionToken(token) {
  if (!configured() || typeof token !== "string") return null;
  const match = /^(v1)\.(\d{10,16})\.([A-Za-z0-9_-]{22,})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!match) return null;
  const [, version, expiresText, nonce, signature] = match;
  const signed = `${version}.${expiresText}.${nonce}`;
  if (!safeEqual(signature, sessionSignature(signed))) return null;
  const expiresAt = Number(expiresText);
  return Number.isSafeInteger(expiresAt) && expiresAt > Date.now() ? { expiresAt } : null;
}

/** `meta` ({ userAgent, address, via }) describes the device in the device list. */
function createSession(meta = {}) {
  // Always after the sign-out cutoff, even within the same millisecond.
  const now = Math.max(Date.now(), state.notBefore + 1);
  const expiresAt = now + SESSION_TTL_MS;
  const unsigned = `v1.${expiresAt}.${crypto.randomBytes(24).toString("base64url")}`;
  const token = `${unsigned}.${sessionSignature(unsigned)}`;
  state.sessions.set(token, { expiresAt });
  const hash = tokenHash(token);
  state.devices.set(hash, { hash, id: hash.slice(0, 16), createdAt: now, lastSeenAt: now, expiresAt,
    userAgent: String(meta.userAgent || "").slice(0, 300), address: String(meta.address || ""), via: meta.via || "password" });
  persistDevices();
  return { token, expiresAt };
}

/** Signed-in devices and hubs, most recently active first; `current` marks the
 * caller's. Without a password there are only hubs. */
function listDevices(req) {
  const token = sessionToken(req);
  const currentHash = token ? tokenHash(token) : null;
  const currentGrantId = getHubFromRequest(req)?.grantId;
  const now = Date.now();
  const devices = [...(configured() ? state.devices.values() : [])]
    .filter((device) => device.expiresAt > now)
    .map(({ hash, ...device }) => ({ ...device, current: hash === currentHash }));
  const hubs = hubGrants.listGrants()
    .map(({ grantId, hubName, ...grant }) => ({ id: HUB_DEVICE_PREFIX + grantId, via: "hub", name: hubName, ...grant, current: grantId === currentGrantId }));
  return [...devices, ...hubs].sort((a, b) => b.lastSeenAt - a.lastSeenAt);
}

/** Sign one device or hub out. Returns null for an unknown id. */
function revokeDevice(req, id) {
  if (id.startsWith(HUB_DEVICE_PREFIX)) {
    const grantId = id.slice(HUB_DEVICE_PREFIX.length);
    const current = getHubFromRequest(req)?.grantId === grantId;
    return hubGrants.revokeGrant(grantId, req) ? { current } : null;
  }
  const entry = [...state.devices].find(([, device]) => device.id === id);
  if (!entry) return null;
  const [hash, device] = entry;
  state.devices.delete(hash);
  state.revoked.set(hash, device.expiresAt);
  persistRevokedSessions();
  persistDevices();
  closeRevokedConnections(req);
  const token = sessionToken(req);
  return { current: Boolean(token) && tokenHash(token) === hash };
}

/** Sign out every device and hub but the caller's. A browser gets a fresh
 * session; a hub keeps the one it has and gets null. When the hubs' removal
 * could not be saved, everyone is still signed out, then it throws that error
 * with the result as `session`. */
function revokeOtherDevices(req) {
  const token = sessionToken(req);
  const current = token ? state.devices.get(tokenHash(token)) : undefined;
  const hub = getHubFromRequest(req);
  let failure = null;
  try { hubGrants.revokeAllExcept(hub?.grantId ?? null); } catch (error) { failure = error; }
  state.notBefore = Date.now();
  state.devices.clear();
  state.sessions.clear();
  let fresh = null;
  if (hub) persistDevices();
  else {
    fresh = createSession(current ? { userAgent: current.userAgent, address: current.address, via: current.via } : requestMeta(req, "password"));
    // This browser keeps its open streams and terminals under its new session.
    for (const connection of state.connections) if (connection.token === token) connection.token = fresh.token;
  }
  closeRevokedConnections(req);
  if (failure) throw Object.assign(failure, { session: fresh });
  return fresh;
}

/** Remember a long-lived connection so signing its device out can close it; a
 * hub's also without a password. Returns the function to call once the
 * connection ends. */
function trackConnection(req, close) {
  const token = sessionToken(req);
  if (!token || (!configured() && !hubGrants.isSessionToken(token))) return () => {};
  const connection = { req, token, close };
  state.connections.add(connection);
  return () => { state.connections.delete(connection); };
}

/** Close connections whose session is no longer valid, except `except` — the
 * request doing the signing out, which still has to answer. */
function closeRevokedConnections(except) {
  for (const connection of state.connections) {
    if (connection.req === except || getSession(connection.token)) continue;
    state.connections.delete(connection);
    try { connection.close(); } catch { /* already closed */ }
  }
}

function purgePairingTokens(now = Date.now()) {
  for (const [token, pairing] of state.pairings) {
    if (pairing.expiresAt <= now) state.pairings.delete(token);
  }
  while (state.pairings.size >= MAX_PAIRING_TOKENS) {
    const oldest = state.pairings.keys().next().value;
    if (!oldest) break;
    state.pairings.delete(oldest);
  }
}

/** Issue a short-lived bearer token for transferring login to another device. */
function createPairingToken() {
  const now = Date.now();
  purgePairingTokens(now);
  const token = crypto.randomBytes(24).toString("base64url");
  const expiresAt = now + PAIRING_TTL_MS;
  state.pairings.set(token, { expiresAt });
  return { token, expiresAt };
}

/** Redeem a pairing token exactly once and return a normal authenticated session. */
function redeemPairingToken(token, meta = {}) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(token)) return null;
  const pairing = state.pairings.get(token);
  if (!pairing) return null;
  state.pairings.delete(token);
  if (pairing.expiresAt <= Date.now()) return null;
  return createSession({ ...meta, via: "pair" });
}

function revokeSessionFromRequest(req) {
  const token = sessionToken(req);
  if (!token) return;
  if (hubGrants.isSessionToken(token)) {
    hubGrants.closeSession(token);
    closeRevokedConnections(req);
    return;
  }
  const session = getSession(token);
  state.sessions.delete(token);
  if (session?.expiresAt > Date.now()) {
    const hash = tokenHash(token);
    state.revoked.set(hash, session.expiresAt);
    persistRevokedSessions();
    if (state.devices.delete(hash)) persistDevices();
    closeRevokedConnections(req);
  }
}

function isSameOrigin(req) {
  const origin = req.headers?.get ? req.headers.get("origin") : req.headers?.origin;
  const host = req.headers?.get ? req.headers.get("host") : req.headers?.host;
  if (!host) return false;
  const normalizedHost = String(host).toLowerCase();
  if (origin && origin !== "null") {
    try {
      return new URL(origin).host.toLowerCase() === normalizedHost;
    } catch {
      return false;
    }
  }
  const fetchSite = req.headers?.get ? req.headers.get("sec-fetch-site") : req.headers?.["sec-fetch-site"];
  if (fetchSite === "same-origin" || fetchSite === "none") return true;
  const referer = req.headers?.get ? req.headers.get("referer") : req.headers?.referer;
  if (referer) {
    try { return new URL(referer).host.toLowerCase() === normalizedHost; } catch { return false; }
  }
  // Non-browser clients commonly omit all three headers. Preserve API/CLI
  // compatibility; authenticated mutations still require the session cookie.
  return !origin && !fetchSite;
}

function cookieValue(token, expiresAt, secure) {
  const expires = new Date(expiresAt).toUTCString();
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Expires=${expires}; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure ? "; Secure" : ""}`;
}

function clearCookie(secure) {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
}

module.exports = {
  COOKIE_NAME,
  configured,
  hubGrantKey,
  safeEqual,
  isBehindLocalTls,
  usesHttps,
  clientKey,
  isRateLimited,
  recordFailure,
  clearFailures,
  verifyPassword,
  createSession,
  sessionValidity(req) {
    const token = sessionToken(req);
    return () => !configured() || Boolean(getSession(token));
  },
  createPairingToken,
  redeemPairingToken,
  getSessionFromRequest,
  getHubFromRequest,
  isHubRequest,
  signInRequired,
  revokeSessionFromRequest,
  requestMeta,
  listDevices,
  revokeDevice,
  revokeOtherDevices,
  trackConnection,
  closeRevokedConnections,
  isSameOrigin,
  cookieValue,
  clearCookie,
};
