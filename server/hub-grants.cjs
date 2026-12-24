/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

/**
 * Hub access to this machine. A signed-in user creates a one-time link; the
 * hub redeems it for a long-lived grant (id + secret) and exchanges that for
 * 24-hour sessions (`h1.` tokens), sent as the ordinary session cookie.
 *
 * Grants live in `~/.pi-web/hub-grants.json` (0600; `PI_WEB_HUB_GRANTS_FILE`
 * overrides it), which holds only an HMAC of each secret. The file is read on
 * every call: a copy kept in memory by another pi-web of the same user could
 * write a revoked grant back. Its key comes from the password, so changing the
 * password ends every grant; without one it is a random key in the file.
 *
 * Links and sessions exist only in memory, on `global` because Next route
 * handlers and the custom server load separate copies of this module. After a
 * restart the hub exchanges its grant again, and a revoked grant cannot have
 * left a session behind.
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SESSION_PREFIX = "h1.";
const SESSION_TTL_MS = 1000 * 60 * 60 * 24;
const LINK_TTL_MS = 1000 * 60 * 5;
const MAX_LINKS = 32;
const MAX_NAME_LENGTH = 60;
const LAST_SEEN_RESOLUTION_MS = 1000 * 60;

const state = global.__piWebHubGrants || { links: new Map(), sessions: new Map(), seen: new Map() };
global.__piWebHubGrants = state;

// auth.cjs loads this module, so it is only reachable at call time.
const auth = () => require("./auth.cjs");

function file() {
  return process.env.PI_WEB_HUB_GRANTS_FILE || path.join(os.homedir(), ".pi-web", "hub-grants.json");
}

function isGrant(value) {
  return value && typeof value === "object" && typeof value.id === "string" && typeof value.hash === "string" && typeof value.hubName === "string"
    && typeof value.address === "string" && typeof value.createdAt === "number" && typeof value.lastSeenAt === "number";
}

// A damaged file holds no grants. One that cannot be read is an error instead:
// answering "revoked" would make the hub give up a grant that still exists.
function load() {
  let content;
  try { content = fs.readFileSync(file(), "utf8"); } catch (error) {
    if (error?.code === "ENOENT") return { key: null, grants: [] };
    throw error;
  }
  let stored = null;
  try { stored = JSON.parse(content); } catch { console.warn("[pi-web hub] ignoring a damaged hub grants file"); }
  return {
    key: typeof stored?.key === "string" && stored.key ? stored.key : null,
    grants: Array.isArray(stored?.grants) ? stored.grants.filter(isGrant) : [],
  };
}

function save({ key, grants }) {
  const target = file();
  const temp = `${target}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  // `mode` only applies to a new file, so drop a temp file left by a crash.
  fs.rmSync(temp, { force: true });
  fs.writeFileSync(temp, JSON.stringify({ ...(key ? { key } : {}), grants }), { mode: 0o600 });
  fs.renameSync(temp, target);
}

/** Null when nothing can match: no password, and no key in the file. */
function secretHash(stored, secret) {
  const key = auth().configured() ? auth().hubGrantKey() : stored.key;
  return key ? crypto.createHmac("sha256", key).update(secret).digest("base64url") : null;
}

/** A hub's name comes from the hub: keep it one short line of visible text. */
function cleanName(value) {
  const name = typeof value === "string" ? value.replace(/[\p{C}\p{Z}]+/gu, " ").trim() : "";
  return Array.from(name).slice(0, MAX_NAME_LENGTH).join("").trim() || "Hub";
}

function purgeLinks(now) {
  for (const [token, link] of state.links) if (link.expiresAt <= now) state.links.delete(token);
  while (state.links.size >= MAX_LINKS) state.links.delete(state.links.keys().next().value);
}

/** Issue a one-time token for connecting a hub. Separate from sign-in codes: neither works as the other. */
function createLinkToken() {
  const now = Date.now();
  purgeLinks(now);
  const token = crypto.randomBytes(24).toString("base64url");
  const expiresAt = now + LINK_TTL_MS;
  state.links.set(token, { expiresAt });
  return { token, expiresAt };
}

/** Exchange a link token, exactly once, for a grant. Its secret is returned only here. */
function redeemLinkToken(token, { hubName, address } = {}) {
  const link = state.links.get(token);
  if (!link) return null;
  state.links.delete(token);
  const now = Date.now();
  if (link.expiresAt <= now) return null;
  const stored = load();
  if (!auth().configured()) stored.key ||= crypto.randomBytes(32).toString("base64url");
  const grantId = crypto.randomUUID();
  const secret = crypto.randomBytes(32).toString("base64url");
  stored.grants.push({ id: grantId, hash: secretHash(stored, secret), hubName: cleanName(hubName), address: String(address || ""), createdAt: now, lastSeenAt: now });
  save(stored);
  return { grantId, secret };
}

/** Open a session for a grant; `origin` is the address the hub connects from. Null when the grant is gone or the secret is wrong. */
function openSession(grantId, secret, { origin } = {}) {
  if (typeof grantId !== "string" || typeof secret !== "string") return null;
  const stored = load();
  const grant = stored.grants.find((candidate) => candidate.id === grantId);
  if (!grant || !auth().safeEqual(secretHash(stored, secret), grant.hash)) return null;
  const now = Date.now();
  for (const [token, session] of state.sessions) if (session.expiresAt <= now) state.sessions.delete(token);
  const token = SESSION_PREFIX + crypto.randomBytes(32).toString("base64url");
  const expiresAt = now + SESSION_TTL_MS;
  state.sessions.set(token, { grantId, hubName: grant.hubName, expiresAt });
  recordUse(grantId, now, origin);
  return { token, expiresAt };
}

/** Whether a cookie names a hub session, valid or not. */
function isSessionToken(token) {
  return typeof token === "string" && token.startsWith(SESSION_PREFIX);
}

function getSession(token) {
  const session = state.sessions.get(token);
  if (!session) return null;
  if (session.expiresAt > Date.now()) return { ...session };
  state.sessions.delete(token);
  return null;
}

/** End one session; its grant can open another. */
function closeSession(token) {
  state.sessions.delete(token);
}

function endSessions(isEnded, except) {
  for (const [token, session] of state.sessions) if (isEnded(session.grantId)) state.sessions.delete(token);
  auth().closeRevokedConnections(except);
}

/** Record that a hub is in use, at most once a minute. */
function touch(grantId) {
  const now = Date.now();
  if (now - (state.seen.get(grantId) ?? 0) >= LAST_SEEN_RESOLUTION_MS) recordUse(grantId, now);
}

function recordUse(grantId, now, address) {
  state.seen.set(grantId, now);
  try {
    const stored = load();
    const grant = stored.grants.find((candidate) => candidate.id === grantId);
    // Revoked by another pi-web of the same user.
    if (!grant) return endSessions((id) => id === grantId);
    grant.lastSeenAt = now;
    if (address) grant.address = String(address);
    save(stored);
  } catch (error) {
    console.warn("[pi-web hub] could not record hub use:", error instanceof Error ? error.message : error);
  }
}

function listGrants() {
  return load().grants.map(({ id, hubName, address, createdAt, lastSeenAt }) => ({ grantId: id, hubName, address, createdAt, lastSeenAt }));
}

/** Remove a grant, its sessions and their open connections, except `except` — the
 * request doing the revoking, which still has to answer. False for an unknown id. */
function revokeGrant(grantId, except) {
  const stored = load();
  const grants = stored.grants.filter((grant) => grant.id !== grantId);
  const found = grants.length < stored.grants.length;
  if (found) save({ ...stored, grants });
  state.seen.delete(grantId);
  endSessions((id) => id === grantId, except);
  return found;
}

/** Remove every grant but `grantId` (null for all), and links nobody used yet:
 * one of them would let a signed-out device's hub back in. */
function revokeAllExcept(grantId) {
  state.links.clear();
  const stored = load();
  const grants = stored.grants.filter((grant) => grant.id === grantId);
  if (grants.length < stored.grants.length) save({ ...stored, grants });
  for (const id of state.seen.keys()) if (id !== grantId) state.seen.delete(id);
  endSessions((id) => id !== grantId);
}

module.exports = { createLinkToken, redeemLinkToken, openSession, isSessionToken, getSession, closeSession, touch, listGrants, revokeGrant, revokeAllExcept };
