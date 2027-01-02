/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

/**
 * One machine's port on the hub: a browser signed in to the hub uses that
 * machine's pi-web as if it had opened it directly.
 *
 * Every request passes the same checks in the same order, WebSockets included:
 * Host, hub session, origin. The origin matters because browsers send a host's
 * cookies to all its ports, so another machine's page carries a valid session.
 * The checks and the machine must read a request the same way, so what is
 * forwarded is the parsed URL and the merged headers, never the original text.
 *
 * Bodies are streamed. A request is repeated only if it is a GET or HEAD
 * without a body, and the browser never gets the machine's 401: that is about
 * the hub's session there, not the user's.
 */
const http = require("node:http");
const auth = require("../auth.cjs");
const { readBody } = require("../http-body.cjs");
const { MACHINE_COOKIE, HubUpstreamError, upstreamError, closedWhileKept } = require("./upstream.cjs");

const KEEP_ALIVE_MS = 30_000;
const MAX_EARLY_BYTES = 64 * 1024;
const RESTART_MESSAGE = "The machine restarted. Try again.";
const RESTARTED = { status: 503, body: { error: RESTART_MESSAGE }, message: RESTART_MESSAGE };
/** For a page's event stream while the machine is away. An error would end an EventSource for good; after an answer that ends at once it asks again, as after a lost connection. */
const STREAM_RETRY = "retry: 3000\n\n";
const HOST = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(:\d{1,5})?$/i;
const HOP_BY_HOP = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"];
// The hub has already answered "Expect"; "Forwarded" is x-forwarded-* in one header.
const NOT_FORWARDED = new Set([...HOP_BY_HOP, "host", "origin", "referer", "cookie", "expect", "forwarded"]);
// These would act on the hub's host as a whole, so on all machines.
const NOT_RETURNED = new Set([...HOP_BY_HOP, "set-cookie", "location", "content-security-policy", "clear-site-data", "strict-transport-security", "alt-svc"]);
const SESSION_COOKIES = new Set([MACHINE_COOKIE, "pi_web_hub_session", auth.COOKIE_NAME]);

/** Names listed in `Connection` belong to that connection only. */
function connectionHeaders(headers) {
  return new Set(String(headers.connection || "").toLowerCase().split(",").map((name) => name.trim()));
}

function cookieName(cookie) {
  const index = cookie.indexOf("=");
  return index < 0 ? "" : cookie.slice(0, index).trim();
}

/** `policy` with the hub allowed to frame the page. Only a missing or `'self'` frame-ancestors changes. */
function framePolicy(policy, hubOrigin) {
  const allowed = `frame-ancestors 'self' ${hubOrigin}`;
  let found = false;
  // Commas separate policies that all apply; within one, the first directive of a name counts.
  const policies = String(policy || "").split(",").map((part) => {
    let seen = false;
    return part.split(";").map((directive) => {
      const [name, ...values] = directive.trim().split(/\s+/);
      if (seen || name.toLowerCase() !== "frame-ancestors") return directive;
      seen = found = true;
      return values.length === 1 && values[0].toLowerCase() === "'self'" ? `${/^\s*/.exec(directive)[0]}${allowed}` : directive;
    }).join(";");
  }).join(",");
  if (found) return policies;
  const rest = policies.replace(/[\s;]+$/, "");
  return rest ? `${rest}; ${allowed}` : allowed;
}

function escapeHtml(text) {
  return String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function failurePage(name, message) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark light"><title>${escapeHtml(name)}</title><style>:root{color-scheme:dark;--bg:#111318;--panel:#191c22;--border:#30343d;--text:#f2f3f5;--muted:#a6acb8;--accent:#2563eb}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,sans-serif}main{min-height:100vh;min-height:100dvh;display:grid;place-items:center;padding:20px}section{width:min(100%,360px);padding:24px;border:1px solid var(--border);border-radius:10px;background:var(--panel)}h1{margin:0;font-size:18px;overflow-wrap:anywhere}p{margin:10px 0 18px;color:var(--muted);font-size:13px;line-height:1.5}a{display:block;padding:10px 12px;border-radius:6px;background:var(--accent);color:#fff;text-align:center;text-decoration:none;font-weight:600}</style></head><body><main><section><h1>${escapeHtml(name)}</h1><p>${escapeHtml(message)}</p><a href="">Try again</a></section></main></body></html>`;
}

function isNavigation(req) {
  const mode = req.headers["sec-fetch-mode"];
  return req.method === "GET" && (mode ? mode === "navigate" : /\btext\/html\b/.test(req.headers.accept || ""));
}

function isEventStream(req) {
  return req.method === "GET" && /\btext\/event-stream\b/.test(req.headers.accept || "");
}

/** `isAllowedHost(hostHeader)` is the server's check against DNS rebinding. `machine.name` is read when it is shown. */
function createMachineProxy({ machine, upstream, hubPort, protocol, isAllowedHost, workspaceUI, gateway = false }) {
  if (typeof isAllowedHost !== "function") throw new TypeError("isAllowedHost is required");
  const machineUrl = new URL(machine.address);

  /** The origins this browser uses for this port and for the hub, or null for a Host that is not ours. */
  function siteOf(req) {
    const host = HOST.exec(req.headers.host || "");
    if (!host || !isAllowedHost(req.headers.host)) return null;
    // Through a relay (relay-link.cjs) the browser is at the relay's port 443, whatever the hub's own.
    if (req.socket?.relayed) try { const origin = new URL(`https://${host[1]}`).origin; return { origin, hubOrigin: origin }; } catch { return null; }
    const scheme = auth.isBehindLocalTls(req) || String(protocol).startsWith("https") ? "https" : "http";
    try { return { origin: new URL(`${scheme}://${host[0]}`).origin, hubOrigin: new URL(`${scheme}://${host[1]}:${hubPort}`).origin }; } catch { return null; }
  }

  /** The path to forward and the one to compare, or null for a target that is no path on this port. */
  function targetOf(req) {
    if (!/^\/(?![/\\])/.test(req.url || "")) return null;
    let url;
    try { url = new URL(req.url, "http://machine"); } catch { return null; }
    if (url.host !== "machine" || url.pathname.startsWith("//")) return null;
    let name = url.pathname;
    // Next matches decoded paths.
    try { name = decodeURIComponent(name); } catch { /* compared as it is */ }
    return { path: url.pathname + url.search, name };
  }

  function originAllowed(req) {
    const { origin } = req.headers;
    const site = req.headers["sec-fetch-site"];
    const reading = req.method === "GET" || req.method === "HEAD";
    if (origin !== undefined || !reading || req.headers.upgrade !== undefined) return auth.isSameOrigin(req);
    // Old browsers, and any on plain HTTP: the Referer tells, unless the page hides it. Links from elsewhere open pages here.
    if (site === undefined) return isNavigation(req) || auth.isSameOrigin(req);
    if (site === "same-origin" || site === "none") return true;
    // Opening a page, as the hub does in its frames.
    return req.method === "GET" && req.headers["sec-fetch-mode"] === "navigate";
  }

  /** The answer for a request that must not go to the machine, or null. In this
   * order: what is not ours, sign-in, who is asking, what belongs to the hub. */
  function refusal(req, site, target, upgrade) {
    if (!site) return { status: 421, body: { error: "unrecognized Host header; set PI_WEB_ALLOWED_HOSTS to allow it" } };
    if (!target) return { status: 400, body: { error: "invalid request target" } };
    if (req.method === "TRACE") return { status: 405, body: { error: "method not allowed" } };
    const { name } = target;
    const reading = req.method === "GET" || req.method === "HEAD";
    const toLogin = { status: 303, headers: { Location: `${site.hubOrigin}/login` } };
    if (!upgrade && name === "/login") return reading ? toLogin : { status: 403, body: { error: "Sign in on the hub instead." } };
    const signedIn = Boolean(auth.getSessionFromRequest(req));
    // The page asks this to tell a lost sign-in from other failures.
    if (!upgrade && name === "/api/auth/session") return reading ? { status: 200, body: { authenticated: signedIn, passwordRequired: true } } : { status: 405, body: { error: "method not allowed" } };
    if (!signedIn) return upgrade || !reading || name.startsWith("/api/") ? { status: 401, body: { error: "authentication required" } } : toLogin;
    if (!originAllowed(req)) return { status: 403, body: { error: "cross-origin request rejected" } };
    if (name === "/pair") return { status: 404, body: { error: "Sign in on the hub instead." } };
    if (name === "/login" || name === "/api/auth/login" || name === "/api/auth/logout") return { status: 403, body: { error: "Sign in and out on the hub instead." } };
    if (name === "/api/hub-link" || name.startsWith("/api/hub-link/")) return { status: 403, body: { error: "Manage hub connections on the machine itself." } };
    return null;
  }

  function requestHeaders(req, site) {
    const dropped = connectionHeaders(req.headers);
    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (!NOT_FORWARDED.has(name) && !dropped.has(name) && !name.startsWith("x-forwarded-") && !name.startsWith("x-pi-web-")) headers[name] = value;
    }
    // Decided here, not by what `Connection` lists: without it a body has no end.
    if (req.headers["transfer-encoding"] !== undefined) headers["transfer-encoding"] = "chunked";
    else if (req.headers["content-length"] !== undefined) headers["content-length"] = req.headers["content-length"];
    if (req.headers.origin !== undefined) headers.origin = machineUrl.origin;
    try {
      const referer = new URL(req.headers.referer);
      if (referer.host === new URL(site.origin).host) headers.referer = machineUrl.origin + referer.pathname + referer.search;
    } catch { /* none, or not a URL */ }
    const cookies = String(req.headers.cookie || "").split(";").map((cookie) => cookie.trim()).filter((cookie) => cookie && !SESSION_COOKIES.has(cookieName(cookie)));
    if (!gateway && cookies.length) headers.cookie = cookies.join("; ");
    headers["x-pi-web-hub-origin"] = site.hubOrigin;
    return headers;
  }

  /** For every answer of the machine: pages, redirects, errors and WebSocket handshakes. */
  function responseHeaders(response, site, path) {
    const dropped = connectionHeaders(response.headers);
    const headers = {};
    for (const [name, value] of Object.entries(response.headers)) if (!NOT_RETURNED.has(name) && !dropped.has(name)) headers[name] = value;
    if (gateway) {
      // The machine can return data, never executable content, cookies, redirects
      // or browser policy for the Hub origin. Preserve streams and range reads.
      const safe = {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; frame-ancestors 'self'",
      };
      for (const key of ["content-type", "content-length", "content-encoding", "content-range", "content-disposition",
        "accept-ranges", "retry-after", "sec-websocket-accept", "sec-websocket-protocol", "sec-websocket-extensions"]) {
        if (headers[key] !== undefined) safe[key] = headers[key];
      }
      if (/javascript|ecmascript|text\/css/i.test(safe["content-type"] ?? "")) safe["content-type"] = "application/octet-stream";
      return safe;
    }
    // A cookie without a name is sent back as its bare value, which can look like any other cookie.
    const cookies = (response.headers["set-cookie"] || []).filter((cookie) => cookieName(cookie.split(";")[0]) && !SESSION_COOKIES.has(cookieName(cookie.split(";")[0])));
    if (cookies.length) headers["set-cookie"] = cookies;
    const { location } = response.headers;
    if (location !== undefined) headers.location = browserLocation(location, site, path);
    headers["content-security-policy"] = framePolicy(response.headers["content-security-policy"], site.hubOrigin);
    return headers;
  }

  /** A redirect to the machine itself stays on this port. The scheme is not compared: behind its own proxy the machine may not know it. */
  function browserLocation(location, site, path) {
    try {
      const url = new URL(location, new URL(path, machineUrl));
      const absolute = /^([a-z][a-z0-9+.-]*:|[/\\]{2})/i.test(location.trim());
      if (absolute && /^https?:$/.test(url.protocol) && url.host === machineUrl.host) return site.origin + url.pathname + url.search + url.hash;
    } catch { /* left to the browser */ }
    return location;
  }

  /** What the user sees when the machine did not answer. */
  function failure(error, req) {
    const known = upstreamError(error);
    // The connection was there, so the request may have been too.
    const message = !(error instanceof HubUpstreamError) && req.method !== "GET" && req.method !== "HEAD"
      ? "The connection was lost before the machine answered. The action may have been carried out; check before you repeat it."
      : known.message;
    return { status: 502, body: { error: `${machine.name}: ${message}`, code: known.code }, message };
  }

  /** Sends a request until it is answered with something other than 401. Null when
   * the machine keeps refusing its session or the request cannot be repeated. */
  async function ask({ method, path, headers, repeatable, connection, start }) {
    let reuse = repeatable && !headers.upgrade;
    for (let attempt = 0; ;) {
      const token = await upstream.sessionToken();
      if (connection.closed) return null;
      const request = upstream.request({ method, path, headers, token, reuse });
      connection.request = request;
      let answer;
      try {
        answer = await new Promise((resolve, reject) => {
          // Whatever becomes of the answer, its end is never an unheard error.
          request.on("response", (response) => { response.on("error", () => {}); resolve({ response }); });
          if (headers.upgrade) request.on("upgrade", (response, socket, head) => resolve({ response, socket, head }));
          // Stays for the request's whole life; after an answer it changes nothing.
          request.on("error", reject);
          // Without an error, as after an unasked 101. Not one of ours, which say that nothing was sent.
          request.on("close", () => reject(new Error("closed without an answer")));
          start(request);
        });
      } catch (error) {
        if (connection.closed) return null;
        if (!reuse || !closedWhileKept(request, error)) throw error;
        reuse = false;
        continue;
      }
      if (answer.response.statusCode !== 401) return answer;
      request.destroy();
      upstream.invalidateSession(token);
      attempt += 1;
      if (!repeatable || attempt > 1) {
        // Now, so that the user's next try works or says why not.
        if (attempt === 1) await upstream.sessionToken();
        return null;
      }
    }
  }

  function send(req, res, { status, headers = {}, body, message }, site) {
    if (res.headersSent || res.destroyed) return res.destroy();
    if (message && isEventStream(req)) {
      res.writeHead(200, { "Cache-Control": "no-store", "Content-Type": "text/event-stream" });
      return res.end(STREAM_RETRY);
    }
    const page = message && isNavigation(req);
    const content = page ? failurePage(machine.name, message) : body ? JSON.stringify(body) : "";
    res.writeHead(status, {
      "Cache-Control": "no-store",
      ...(content ? { "Content-Type": page ? "text/html; charset=utf-8" : "application/json", "Content-Length": Buffer.byteLength(content), "X-Content-Type-Options": "nosniff" } : { "Content-Length": 0 }),
      ...(page ? { "Referrer-Policy": "no-referrer", "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' ${site.hubOrigin}` } : {}),
      ...headers,
    });
    res.end(content);
  }

  async function handleRequest(req, res) {
    const site = siteOf(req);
    const target = targetOf(req);
    const refused = refusal(req, site, target, false);
    if (refused) return send(req, res, refused, site);
    const encoding = req.headers["transfer-encoding"];
    if (encoding !== undefined && encoding.toLowerCase() !== "chunked") return send(req, res, { status: 501, body: { error: "unsupported transfer encoding" } }, site);

    const connection = { closed: false, request: null };
    let response = null;
    const close = () => {
      connection.closed = true;
      // Once everything was read, the connection is back in the pool.
      if (!response?.readableEnded || !req.complete) connection.request?.destroy();
      if (!res.writableFinished) res.destroy();
      // What the browser is still sending has nowhere to go.
      if (connection.request) req.unpipe(connection.request);
      req.resume();
    };
    const untrack = auth.trackConnection(req, close);
    res.once("close", () => { untrack(); close(); });
    req.once("error", close);
    req.socket.setKeepAlive(true, KEEP_ALIVE_MS);

    if (workspaceUI?.matches(req)) return workspaceUI.render(req, res, site.hubOrigin);
    const headers = requestHeaders(req, site);
    const hasBody = encoding !== undefined || Number(req.headers["content-length"]) > 0;
    let start = (request) => { if (hasBody) req.pipe(request); else request.end(); };
    if (target.name === "/api/auth/devices/revoke" && req.method === "POST") {
      let body, id;
      try { body = await readBody(req, 4 * 1024); id = JSON.parse(body || "{}")?.id; } catch { return send(req, res, { status: 400, body: { error: "invalid request body" } }, site); }
      if (id === `hub:${machine.grantId}`) return send(req, res, { status: 409, body: { error: "Remove this machine from the hub instead." } }, site);
      delete headers["transfer-encoding"];
      headers["content-length"] = Buffer.byteLength(body);
      start = (request) => request.end(body);
    }

    let answer;
    try {
      answer = await ask({ method: req.method, path: target.path, headers, repeatable: !hasBody && (req.method === "GET" || req.method === "HEAD"), connection, start });
    } catch (error) {
      if (connection.closed) return;
      if (connection.request) req.unpipe(connection.request);
      req.resume();
      return send(req, res, failure(error, req), site);
    }
    if (connection.closed) return;
    if (!answer) {
      if (connection.request) req.unpipe(connection.request);
      req.resume();
      return send(req, res, RESTARTED, site);
    }
    ({ response } = answer);
    // Also when it breaks off: the browser must not take a part for the whole.
    response.once("error", () => res.destroy());
    response.once("close", () => { if (!response.complete) res.destroy(); });
    res.writeHead(response.statusCode, responseHeaders(response, site, target.path));
    // An event stream may have nothing to say for a while.
    res.flushHeaders();
    response.pipe(res);
  }

  function handle(req, res) {
    handleRequest(req, res).catch((error) => {
      console.error("[pi-web hub] proxy request failed", error?.code || error?.name);
      send(req, res, { status: 500, body: { error: "internal server error" } }, null);
    });
  }

  /** An HTTP answer on a connection that asked for a WebSocket; it is closed afterwards. */
  function answerSocket(socket, status, headers, body = "") {
    socket.end(`${responseHead(status, { ...headers, connection: "close" })}${body}`, "latin1", () => socket.destroy());
  }

  function responseHead(status, headers) {
    const lines = Object.entries(headers).flatMap(([name, value]) => (Array.isArray(value) ? value : [value]).map((item) => `${name}: ${item}`));
    return [`HTTP/1.1 ${status} ${http.STATUS_CODES[status] || "Unknown"}`, ...lines, "", ""].join("\r\n");
  }

  function refuseSocket(socket, { status, body }) {
    const content = JSON.stringify(body);
    answerSocket(socket, status, { "content-type": "application/json", "cache-control": "no-store", "content-length": Buffer.byteLength(content) }, Buffer.from(content).toString("latin1"));
  }

  async function handleUpgrade(req, socket, head) {
    const site = siteOf(req);
    const target = targetOf(req);
    const refused = refusal(req, site, target, true);
    if (refused) return refuseSocket(socket, refused);
    if (req.method !== "GET" || String(req.headers.upgrade).toLowerCase() !== "websocket") return refuseSocket(socket, { status: 400, body: { error: "only WebSocket upgrades are supported" } });

    const connection = { closed: false, request: null };
    if (workspaceUI?.isHotReload(req)) return workspaceUI.upgrade(req, socket, head);
    let machineSocket = null;
    const close = () => {
      connection.closed = true;
      connection.request?.destroy();
      machineSocket?.destroy();
      socket.destroy();
    };
    const untrack = auth.trackConnection(req, close);
    socket.once("close", () => { untrack(); close(); });
    socket.setNoDelay(true);
    socket.setKeepAlive(true, KEEP_ALIVE_MS);

    // Reading while waiting is what tells that the browser left.
    const early = [head];
    let earlyBytes = head.length;
    const keep = (chunk) => { early.push(chunk); earlyBytes += chunk.length; if (earlyBytes > MAX_EARLY_BYTES) socket.pause(); };
    socket.on("data", keep);
    socket.once("end", () => { if (!machineSocket) close(); });

    let answer;
    try {
      const headers = { ...requestHeaders(req, site), connection: "Upgrade", upgrade: "websocket" };
      answer = await ask({ method: "GET", path: target.path, headers, repeatable: true, connection, start: (request) => request.end() });
    } catch (error) {
      if (!connection.closed) refuseSocket(socket, failure(error, req));
      return;
    }
    // A socket nobody will use must not stay open.
    if (connection.closed) { answer?.socket?.destroy(); return; }
    if (!answer) return refuseSocket(socket, RESTARTED);
    const { response } = answer;
    const headers = responseHeaders(response, site, target.path);
    if (!answer.socket) {
      socket.write(responseHead(response.statusCode, { ...headers, connection: "close" }), "latin1");
      response.on("data", (chunk) => { if (!socket.write(chunk)) { response.pause(); socket.once("drain", () => response.resume()); } });
      response.once("end", () => socket.end(close));
      response.once("error", close);
      return;
    }
    machineSocket = answer.socket;
    socket.off("data", keep);
    socket.pause();
    socket.write(responseHead(101, { ...headers, connection: "Upgrade", upgrade: "websocket" }), "latin1");
    if (answer.head.length) socket.write(answer.head);
    machineSocket.write(Buffer.concat(early));
    for (const [from, to] of [[socket, machineSocket], [machineSocket, socket]]) {
      from.once("error", close);
      // What was received before the end is still passed on.
      from.once("end", () => to.end(close));
      from.once("close", () => { if (!from.readableEnded) close(); });
      from.pipe(to, { end: false });
    }
  }

  function upgrade(req, socket, head) {
    // Without a listener a reset connection would end the hub.
    socket.on("error", () => socket.destroy());
    handleUpgrade(req, socket, head).catch((error) => {
      console.error("[pi-web hub] proxy upgrade failed", error?.code || error?.name);
      socket.destroy();
    });
  }

  return { handle, upgrade };
}

module.exports = { createMachineProxy };
