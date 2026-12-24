/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// Signing in and out over HTTP, for pi-web and for the hub. Loading this loads
// auth.cjs, which reads its environment once.
const auth = require("./auth.cjs");
const { readJsonBody, readFormBody } = require("./http-body.cjs");

const LOGIN_NOTICE = "This TianForge instance is password protected. Signing in grants access to local projects and terminal sessions.";
const AUTH_PATHS = new Set(["/api/auth/session", "/api/auth/login", "/api/auth/logout", "/api/auth/pair", "/login", "/pair"]);

function isAuthPath(pathname) { return AUTH_PATHS.has(pathname); }

/** Files a browser may load before it is signed in. */
function isPublicAsset(pathname) {
  // Only immutable build assets are public. Other /_next/ endpoints (e.g.
  // the image optimizer, which can fetch local API routes) need a session.
  return pathname.startsWith("/_next/static/")
    || pathname === "/favicon.ico"
    || pathname === "/manifest.webmanifest"
    || pathname === "/icon-192.png"
    || pathname === "/icon-512.png"
    || pathname === "/apple-touch-icon.png"
    || /^\/instance-icon\/(180|192|512)\.png$/.test(pathname);
}

function writeJson(res, status, body, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

function writeLoginPage(res, status = 200, errorMessage = "", notice = LOGIN_NOTICE) {
  const error = errorMessage ? `<p role="alert" class="error">${String(errorMessage).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</p>` : "";
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark light"><title>Sign in to TianForge pi</title><style>:root{color-scheme:dark;--bg:#111318;--panel:#191c22;--border:#30343d;--text:#f2f3f5;--muted:#a6acb8;--accent:#2563eb}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,sans-serif}main{min-height:100vh;min-height:100dvh;display:grid;place-items:center;padding:20px}form{width:min(100%,360px);padding:24px;border:1px solid var(--border);border-radius:10px;background:var(--panel);box-shadow:0 14px 40px #0003}h1{margin:0;font-size:18px}h1 small{margin-left:.32em;color:var(--muted);font-size:.56em;font-weight:650;letter-spacing:.02em}p{margin:8px 0 20px;color:var(--muted);font-size:13px;line-height:1.5}label{display:grid;gap:7px;color:var(--muted);font-size:12px}input{width:100%;padding:10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--text);font:inherit}button{width:100%;margin-top:18px;padding:10px 12px;border:0;border-radius:6px;background:var(--accent);color:#fff;font-weight:600}.error{margin:12px 0 0;color:#f87171;font-size:12px}</style></head><body><main><form action="/login" method="post"><h1>Sign in to TianForge<small>pi</small></h1><p>${notice}</p><label>Password<input autofocus name="password" type="password" autocomplete="current-password" required></label>${error}<button type="submit">Sign in</button></form></main></body></html>`;
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Length": Buffer.byteLength(html), "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'", "X-Content-Type-Options": "nosniff" });
  res.end(html);
}

function writePairingErrorPage(res, message) {
  const safeMessage = String(message).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark light"><title>TianForge pairing</title><style>:root{color-scheme:dark;--bg:#111318;--panel:#191c22;--border:#30343d;--text:#f2f3f5;--muted:#a6acb8;--accent:#2563eb}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,sans-serif}main{min-height:100vh;min-height:100dvh;display:grid;place-items:center;padding:20px}section{width:min(100%,360px);padding:24px;border:1px solid var(--border);border-radius:10px;background:var(--panel);box-shadow:0 14px 40px #0003}h1{margin:0;font-size:18px}h1 small{margin-left:.32em;color:var(--muted);font-size:.56em}p{margin:10px 0 18px;color:var(--muted);font-size:13px;line-height:1.5}a{display:block;padding:10px 12px;border-radius:6px;background:var(--accent);color:#fff;text-align:center;text-decoration:none;font-weight:600}</style></head><body><main><section><h1>TianForge<small>pi</small></h1><p>${safeMessage}</p><a href="/login">Use password instead</a></section></main></body></html>`;
  res.writeHead(401, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Length": Buffer.byteLength(html), "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; navigate-to 'self'; base-uri 'none'; frame-ancestors 'none'", "X-Content-Type-Options": "nosniff" });
  res.end(html);
}

function readJson(req) {
  return readJsonBody(req, 16 * 1024);
}

function readForm(req) {
  return readFormBody(req, 16 * 1024);
}

function loginRequestMetadata(req) {
  let refererHost = null;
  try { refererHost = req.headers.referer ? new URL(req.headers.referer).host : null; } catch { refererHost = "invalid"; }
  return { host: req.headers.host || null, origin: req.headers.origin || null, fetchSite: req.headers["sec-fetch-site"] || null, refererHost };
}

function isOpaqueLoginForm(req) {
  const contentType = String(req.headers["content-type"] || "").toLowerCase();
  return req.headers.origin === "null"
    && !req.headers["sec-fetch-site"]
    && !req.headers.referer
    && contentType.startsWith("application/x-www-form-urlencoded");
}

/** Answers the paths of `isAuthPath`. `notice` is the text of the sign-in page. */
async function handleAuthRequest(req, res, url, { notice } = {}) {
  if (url.pathname === "/pair" && req.method === "GET") {
    if (!auth.configured()) {
      res.writeHead(303, { Location: "/", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
      res.end();
      return;
    }
    const session = auth.redeemPairingToken(url.searchParams.get("token"), auth.requestMeta(req, "pair"));
    if (!session) return writePairingErrorPage(res, "This sign-in QR code has expired or was already used. Generate a new one from your computer.");
    res.writeHead(303, { Location: "/", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "Set-Cookie": auth.cookieValue(session.token, session.expiresAt, url.protocol === "https:") });
    res.end();
    return;
  }
  if (url.pathname === "/api/auth/pair" && req.method === "POST") {
    if (!auth.configured()) return writeJson(res, 200, { passwordRequired: false });
    if (!auth.getSessionFromRequest(req)) return writeJson(res, 401, { error: "authentication required" });
    if (!auth.isSameOrigin(req)) return writeJson(res, 403, { error: "cross-origin request rejected" });
    const pairing = auth.createPairingToken();
    return writeJson(res, 200, { passwordRequired: true, ...pairing });
  }
  if (url.pathname === "/login" && req.method === "GET") {
    if (url.searchParams.has("password")) {
      res.writeHead(303, { Location: "/login", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
      res.end();
      return;
    }
    if (auth.configured() && auth.getSessionFromRequest(req)) { res.writeHead(303, { Location: "/" }); res.end(); return; }
    writeLoginPage(res, 200, "", notice);
    return;
  }
  if (url.pathname === "/login" && req.method === "POST") {
    if (!auth.isSameOrigin(req) && !isOpaqueLoginForm(req)) {
      console.warn("[pi-web auth] rejected login origin", loginRequestMetadata(req));
      return writeLoginPage(res, 403, "This browser sent an unexpected origin. Reload this login page and try again.", notice);
    }
    if (!auth.configured()) { res.writeHead(303, { Location: "/" }); res.end(); return; }
    const key = auth.clientKey(req);
    if (auth.isRateLimited(key)) return writeLoginPage(res, 429, "Too many failed login attempts; try again later.", notice);
    let body;
    try { body = await readForm(req); } catch (error) { return writeLoginPage(res, 400, error.message, notice); }
    if (!auth.verifyPassword(body?.password)) {
      auth.recordFailure(key);
      return writeLoginPage(res, 401, "Invalid password.", notice);
    }
    auth.clearFailures(key);
    const { token, expiresAt } = auth.createSession(auth.requestMeta(req, "password"));
    res.writeHead(303, { Location: "/", "Cache-Control": "no-store", "Set-Cookie": auth.cookieValue(token, expiresAt, url.protocol === "https:") });
    res.end();
    return;
  }
  if (url.pathname === "/api/auth/session" && req.method === "GET") {
    writeJson(res, 200, { authenticated: auth.configured() ? Boolean(auth.getSessionFromRequest(req)) : true, passwordRequired: auth.configured() });
    return;
  }
  if (url.pathname === "/api/auth/logout" && req.method === "POST") {
    if (!auth.isSameOrigin(req)) return writeJson(res, 403, { error: "cross-origin mutation rejected" });
    auth.revokeSessionFromRequest(req);
    return writeJson(res, 200, { authenticated: false }, { "Set-Cookie": auth.clearCookie(url.protocol === "https:") });
  }
  if (url.pathname === "/api/auth/login" && req.method === "POST") {
    if (!auth.isSameOrigin(req)) return writeJson(res, 403, { error: "cross-origin mutation rejected" });
    if (!auth.configured()) return writeJson(res, 200, { authenticated: true, passwordRequired: false });
    const key = auth.clientKey(req);
    if (auth.isRateLimited(key)) return writeJson(res, 429, { error: "too many failed login attempts; try again later" });
    let body;
    try { body = await readJson(req); } catch (error) { return writeJson(res, 400, { error: error.message }); }
    if (!auth.verifyPassword(body?.password)) {
      auth.recordFailure(key);
      return writeJson(res, 401, { error: "invalid password" });
    }
    auth.clearFailures(key);
    const { token, expiresAt } = auth.createSession(auth.requestMeta(req, "password"));
    return writeJson(res, 200, { authenticated: true, passwordRequired: true }, { "Set-Cookie": auth.cookieValue(token, expiresAt, url.protocol === "https:") });
  }
  writeJson(res, 405, { error: "method not allowed" });
}

/** POST /api/client-error: a script error in a browser, for the log. */
function handleClientError(req, res) {
  if (auth.configured() && !auth.getSessionFromRequest(req)) return writeJson(res, 401, { error: "authentication required" });
  void readJson(req).then((body) => {
    const diagnostic = { type: String(body?.type || "error").slice(0, 40), message: String(body?.message || "Unknown client error").slice(0, 500), file: String(body?.file || "").slice(0, 300), line: Number(body?.line) || 0, column: Number(body?.column) || 0, userAgent: String(body?.userAgent || req.headers["user-agent"] || "").slice(0, 300) };
    console.warn("[pi-web client error]", diagnostic);
    writeJson(res, 204, {});
  }).catch(() => writeJson(res, 400, { error: "invalid diagnostic" }));
}

module.exports = { writeJson, isAuthPath, isPublicAsset, handleAuthRequest, handleClientError };
