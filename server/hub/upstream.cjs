/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

/**
 * Connections from the hub to one machine: who it is (certificate) and who the
 * hub is there (its grant, exchanged for sessions of up to 24 hours).
 *
 * The certificate is checked on every new connection before the request is
 * given the socket, so an impostor receives nothing, not even a request line.
 * Only the machine's saved address is ever contacted.
 *
 * Nothing here repeats a request that could have changed something. Mutations
 * and WebSockets get a connection of their own, so they cannot fail on a kept
 * one the machine has just closed.
 */
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const tls = require("node:tls");
const { normalizeAddress } = require("./store.cjs");

const PROTOCOL = 1;
/** The machine's session cookie, whatever the hub calls its own. */
const MACHINE_COOKIE = "pi_web_session";
const SESSION_PATH = "/api/hub-link/session";
/** The fields of a saved machine an upstream is made of: when one changes, it takes a new upstream. */
const CONNECTION_FIELDS = ["address", "grantId", "secret", "fingerprint"];
const HUB_LINK_PATHS = new Set([SESSION_PATH, "/api/hub-link/redeem"]);
const CONNECT_TIMEOUT_MS = 10_000;
const SESSION_TIMEOUT_MS = 15_000;
const JSON_TIMEOUT_MS = 60_000;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const KEEP_ALIVE_MS = 30_000;
const MINUTE_MS = 60_000;
const REFRESH_BEFORE_MS = 5 * MINUTE_MS;
const MAX_SESSION_AGE_MS = 23 * 60 * MINUTE_MS;
// The machine counts a refused grant as a failed sign-in and blocks after eight
// in 15 minutes. A grant can come back: with the machine's old password.
const REVOKED_RETRY_MS = 5 * MINUTE_MS;

const MESSAGES = {
  unreachable: "The machine cannot be reached. Check that it is on and pi-web is running there.",
  certificate_changed: "The machine's certificate has changed, so nothing was sent to it. Confirm the new one if you expected this.",
  certificate_unverified: "The machine's certificate is not from a known authority. Confirm its fingerprint first.",
  grant_revoked: "The machine no longer accepts this hub. Connect it again with a new link.",
  unsupported_version: "The pi-web on the machine is too old for this hub. Update it, then try again.",
};

/** `code`: unreachable, certificate_changed, certificate_unverified, grant_revoked, unsupported_version, and invalid_link from
 * `parseHubLink`. `message` is for the user. The certificate codes carry the `fingerprint` that was presented. */
class HubUpstreamError extends Error {
  constructor(code, message = MESSAGES[code]) { super(message); this.code = code; }
}

/** Any error of a request to a machine as one of ours; a library's text names addresses. */
function upstreamError(error) {
  return error instanceof HubUpstreamError ? error : new HubUpstreamError("unreachable");
}

/** Whether a request failed only because the machine had closed the kept
 * connection. Only for `reuse` requests without a response: they may be sent again. */
function closedWhileKept(req, error) {
  return req.reusedSocket && !req.res && !(error instanceof HubUpstreamError) && (error?.code === "ECONNRESET" || error?.code === "EPIPE");
}

/** The parts of a link created on a machine, `<origin>/hub-link#token=<token>`. */
function parseHubLink(link) {
  try {
    const url = new URL(typeof link === "string" ? link.trim() : "");
    const token = /^#token=([A-Za-z0-9_-]{1,200})$/.exec(url.hash)?.[1];
    if (token && url.pathname === "/hub-link" && !url.search && !url.username && !url.password) return { address: normalizeAddress(url.origin), token };
  } catch { /* not a link */ }
  throw new HubUpstreamError("invalid_link", "This is not a hub link. Create one on the machine under Settings, Remote access.");
}

/** Whether an address uses plain HTTP, and whether that is safe there: on this machine or inside Tailscale. */
function inspectAddress(address) {
  const url = new URL(normalizeAddress(address));
  const host = url.hostname;
  const [first, second] = net.isIPv4(host) ? host.split(".").map(Number) : [];
  const trusted = first === 127 || (first === 100 && second >= 64 && second <= 127) || host === "localhost" || host === "[::1]" || host.endsWith(".ts.net");
  return { plainHttp: url.protocol === "http:", trusted };
}

/** What a redeem or session answer says about the machine's version. */
function lacksHubSupport(status, body) {
  if (status === 200) return body?.protocol !== PROTOCOL;
  // An older pi-web asks for a sign-in, without a code, or does not know the path.
  return (status === 401 && !body?.code) || status === 404 || status === 405 || (status >= 300 && status < 400);
}

function parseAddress(address) {
  const url = new URL(normalizeAddress(address));
  const secure = url.protocol === "https:";
  return { url, secure, host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port) || (secure ? 443 : 80) };
}

/** Any certificate passes the handshake: whoever uses the socket checks it before writing. */
function connectTls(host, port) {
  return tls.connect({ host, port, servername: net.isIP(host) ? "" : host, rejectUnauthorized: false, ALPNProtocols: ["http/1.1"] });
}

/** The certificate a machine presents now, without sending it anything:
 * `fingerprint`, null for plain HTTP, and whether it is `trusted` without the user's confirmation. */
function readCertificate(address) {
  const { secure, host, port } = parseAddress(address);
  if (!secure) return Promise.resolve({ fingerprint: null, trusted: true });
  return new Promise((resolve, reject) => {
    const socket = connectTls(host, port);
    const failed = () => { reject(new HubUpstreamError("unreachable")); socket.destroy(); };
    // `close` follows in every case, and changes nothing after an answer.
    socket.setTimeout(CONNECT_TIMEOUT_MS, failed).on("error", failed).once("close", failed);
    socket.once("secureConnect", () => {
      const fingerprint = socket.getPeerCertificate().fingerprint256;
      if (!fingerprint) return failed();
      resolve({ fingerprint, trusted: socket.authorized });
      socket.destroy();
    });
  });
}

function createUpstream(machine) {
  const { url, secure, host, port } = parseAddress(machine.address);
  const sockets = new Set();
  let destroyed = false;
  let session = null;
  let exchange = null;
  let revokedUntil = 0;

  /** Why this certificate is not the machine's, or null. */
  function certificateError(socket) {
    if (socket.authorized) return null;
    const fingerprint = socket.getPeerCertificate().fingerprint256;
    if (!fingerprint) return new HubUpstreamError("unreachable");
    if (machine.fingerprint && fingerprint.toUpperCase() === machine.fingerprint.toUpperCase()) return null;
    return Object.assign(new HubUpstreamError(machine.fingerprint ? "certificate_changed" : "certificate_unverified"), { fingerprint });
  }

  /** `createConnection` of both agents. The request gets the socket, and writes, only through `callback`. */
  function connect(_options, callback) {
    if (destroyed) { callback(new HubUpstreamError("unreachable")); return; }
    // The certificate is compared below.
    const socket = secure ? connectTls(host, port) : net.connect({ host, port });
    sockets.add(socket);
    // Node stops listening once a request is answered or upgraded; a reset right
    // then would otherwise end the hub.
    socket.on("error", () => {});
    const settle = (error) => {
      clearTimeout(timer);
      socket.off("error", failed);
      socket.off("close", failed);
      if (!error) return callback(null, socket);
      socket.destroy();
      callback(error);
    };
    const failed = cause => settle(new HubUpstreamError("unreachable",
      cause?.code === "ECONNREFUSED" ? "Connection refused. Check that the service is listening on this port."
      : ["EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN"].includes(cause?.code)
        ? "Network or DNS unavailable. Check the route to this machine." : undefined));
    const timer = setTimeout(failed, CONNECT_TIMEOUT_MS);
    socket.once("close", () => sockets.delete(socket));
    socket.once("error", failed);
    socket.once("close", failed);
    socket.once(secure ? "secureConnect" : "connect", () => {
      const error = secure ? certificateError(socket) : null;
      // Notices a machine that vanished without closing its streams.
      if (!error) socket.setNoDelay(true).setKeepAlive(true, KEEP_ALIVE_MS);
      settle(error);
    });
  }

  const transport = secure ? https : http;
  const [reused, single] = [true, false].map((keepAlive) => Object.assign(new transport.Agent({ keepAlive, maxFreeSockets: 16 }), { createConnection: connect }));

  /** An unsent request to the machine. `token` signs it in; `reuse` allows a kept connection, for requests that change nothing. */
  function request({ method = "GET", path, headers = {}, token, reuse = false }) {
    // Anything else could name another host to whoever parses it.
    if (typeof path !== "string" || !/^\/(?!\/)/.test(path)) throw new TypeError("The path must start with one slash");
    const cookie = [headers.cookie, token && `${MACHINE_COOKIE}=${token}`].filter(Boolean).join("; ");
    return transport.request({
      host, port, method, path, agent: reuse ? reused : single,
      // "close" would make the machine drop the connection, and its answer with
      // it, when it answers before it has read the whole body.
      headers: { connection: "keep-alive", ...headers, host: url.host, ...(cookie ? { cookie } : {}) },
    });
  }

  function exchangeJson(method, path, body, { token, timeoutMs, reuse = method === "GET" && body === undefined }) {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
      const headers = { accept: "application/json", ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}) };
      const req = request({ method, path, headers, token, reuse });
      const timer = setTimeout(() => fail(), timeoutMs);
      let failed = false;
      const fail = (error) => { failed = true; clearTimeout(timer); reject(upstreamError(error)); req.destroy(); };
      req.on("error", (error) => {
        if (failed || !closedWhileKept(req, error)) return fail(error);
        clearTimeout(timer);
        resolve(exchangeJson(method, path, body, { token, timeoutMs, reuse: false }));
      });
      req.on("response", (res) => {
        const chunks = [];
        let size = 0;
        res.on("error", fail);
        res.on("data", (chunk) => { size += chunk.length; if (size > MAX_JSON_BYTES) fail(); else chunks.push(chunk); });
        res.on("end", () => {
          clearTimeout(timer);
          let parsed = null;
          try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* not JSON */ }
          resolve({ status: res.statusCode, body: parsed });
        });
      });
      req.end(payload);
    });
  }

  async function callHubLink(method, path, body) {
    const answer = await exchangeJson(method, path, body, { timeoutMs: SESSION_TIMEOUT_MS });
    if (lacksHubSupport(answer.status, answer.body)) throw new HubUpstreamError("unsupported_version");
    return answer;
  }

  async function openSession() {
    const { status, body } = await callHubLink("POST", SESSION_PATH, { grantId: machine.grantId, secret: machine.secret });
    if (status === 401 && body.code === "grant_revoked") {
      revokedUntil = Date.now() + REVOKED_RETRY_MS;
      throw new HubUpstreamError("grant_revoked");
    }
    // The grant still exists: its file is unavailable, or the machine is busy or limiting sign-ins.
    if (status === 421) throw new HubUpstreamError("unreachable", "The machine does not accept requests for this address. Add its name to PI_WEB_ALLOWED_HOSTS there.");
    if (status !== 200) throw new HubUpstreamError("unreachable", "The machine cannot open a session for this hub right now. Try again later, or check its log.");
    // It becomes part of a header.
    if (typeof body.token !== "string" || !/^h1\.[A-Za-z0-9_-]{1,200}$/.test(body.token)) throw new HubUpstreamError("unsupported_version");
    // The two clocks may differ, so neither trust a long lifetime nor ask again every time.
    const lifetime = Number(body.expiresAt) - Date.now() - REFRESH_BEFORE_MS || 0;
    session = { token: body.token, refreshAt: Date.now() + Math.min(Math.max(lifetime, MINUTE_MS), MAX_SESSION_AGE_MS) };
    return session.token;
  }

  /** A session of this hub on the machine. Simultaneous callers share one exchange. */
  async function sessionToken() {
    if (session && Date.now() < session.refreshAt) return session.token;
    if (Date.now() < revokedUntil) throw new HubUpstreamError("grant_revoked");
    exchange ||= openSession().finally(() => { exchange = null; });
    return exchange;
  }

  /** The machine answered 401 to `token`. A newer session stays. */
  function invalidateSession(token) {
    if (session?.token === token) session = null;
  }

  /** One JSON request, signed in except for redeeming a link; `body` is null when
   * the answer is not JSON. After a 401 a GET is repeated once with a new session.
   * Anything else is not: the caller gets the 401 and its next call a new session. */
  async function json(method, path, body, timeoutMs = JSON_TIMEOUT_MS) {
    if (HUB_LINK_PATHS.has(path)) return callHubLink(method, path, body);
    for (let attempt = 0; ; attempt += 1) {
      const token = await sessionToken();
      const answer = await exchangeJson(method, path, body, { token, timeoutMs });
      if (answer.status !== 401) return answer;
      invalidateSession(token);
      if (attempt > 0 || method !== "GET" || body !== undefined) return answer;
    }
  }

  /** Closes everything, open streams and WebSockets included. */
  function destroy() {
    destroyed = true;
    session = null;
    for (const socket of sockets) socket.destroy();
    reused.destroy();
    single.destroy();
  }

  return {
    request, json, sessionToken, invalidateSession, destroy,
    /** The machine refused the grant, and is not asked again for a while. */
    get refused() { return Date.now() < revokedUntil; },
  };
}

module.exports = { parseHubLink, inspectAddress, readCertificate, createUpstream, CONNECTION_FIELDS, HubUpstreamError, upstreamError, closedWhileKept, MACHINE_COOKIE };
