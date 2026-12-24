/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// A pi-web machine as the hub sees it: a real server with the hub link
// endpoints, hub sessions, the status stream, Git counts, an event stream, a
// WebSocket echo and routes a test adds. It records what arrives.
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");
const { WebSocketServer } = require("ws");

/** A new self-signed certificate for 127.0.0.1: { key, cert, fingerprint }. */
function createCertificate() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-fake-machine-"));
  try {
    const [key, cert] = ["key.pem", "cert.pem"].map((name) => path.join(dir, name));
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=fake-machine",
      "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert], { stdio: "ignore" });
    const pem = fs.readFileSync(cert, "utf8");
    return { key: fs.readFileSync(key, "utf8"), cert: pem, fingerprint: new crypto.X509Certificate(pem).fingerprint256 };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

async function startFakeMachine({ certificate = null, port = 0 } = {}) {
  const grant = { grantId: "grant-1", secret: "secret-1" };
  /** Open sessions: token to the grant's id. */
  const sessions = new Map();
  const routes = new Map();
  const sockets = new Set();
  const statusStreams = new Set();
  const webSockets = new WebSocketServer({ noServer: true });
  const machine = {
    grant,
    /** One-time links not used yet. The first one redeemed gives `grant`, the next ones grant-2, grant-3 … */
    links: new Set(["link-1"]),
    /** Grants given out for links, and the ids of revoked ones. */
    issued: [],
    revoked: [],
    /** `hubName` of every redeemed link. */
    hubNames: [],
    /** Requests other than those for sessions and links, refused ones included: { method, url, headers, accepted }. */
    requests: [],
    /** WebSocket upgrades, refused ones included. */
    upgrades: [],
    sessionRequests: [],
    connections: 0,
    openStreams: 0,
    /** Bytes received after the TLS handshake, or on a plain connection. */
    bytesReceived: 0,
    /** `(req, res)` that answers for the hub link endpoints instead, when set. */
    sessionAnswer: null,
    sessionDelayMs: 0,
    /** Every session gets 401. */
    refuseSessions: false,
    /** The first bytes of a status stream. Without them the headers, as with Next, only leave with the next chunk. */
    openingComment: ":\n\n",
    /** Follows on a new status stream, unless null. */
    summary: { type: "summary", protocol: 1, name: "fake", version: "1.0.0", projects: [], other: { working: 0, approval: 0 } },
    /** Changes the summary, also for open status streams. */
    setSummary(fields) {
      machine.summary = { ...machine.summary, ...fields };
      machine.sendStatus(`data: ${JSON.stringify(machine.summary)}\n\n`);
    },
    sendStatus(chunk) { for (const res of statusStreams) res.write(chunk); },
    /** As when the hub's session has expired, or the server stops in order. */
    endStatusStreams() { for (const res of statusStreams) res.end(); },
    get statusStreams() { return statusStreams.size; },
    /** Folders the machine has: path to the fields of its Git overview entry. */
    folders: new Map(),
    /** Requests for Git counts: { path, cwds }. */
    gitCalls: [],
    accepted: (method, url) => machine.requests.filter((request) => request.accepted && request.method === method && request.url === url).length,
    route: (pathname, handler) => routes.set(pathname, handler),
    /** As after a restart: open sessions are forgotten. */
    restart() { sessions.clear(); },
    revoke(grantId) {
      machine.revoked.push(grantId);
      for (const [token, id] of sessions) if (id === grantId) sessions.delete(token);
    },
    dropConnections() { for (const socket of sockets) socket.destroy(); },
    async close() {
      machine.dropConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };

  const sessionToken = (req) => [...String(req.headers.cookie || "").matchAll(/(?:^|;)\s*pi_web_session=([^;]*)/g)].map((match) => decodeURIComponent(match[1])).at(-1);
  const signedIn = (req) => !machine.refuseSessions && sessions.has(sessionToken(req));

  async function handle(req, res) {
    const { pathname } = new URL(req.url, "http://machine");
    if (pathname === "/api/hub-link/session" || pathname === "/api/hub-link/redeem") {
      machine.sessionRequests.push({ url: req.url, headers: req.headers });
      const body = JSON.parse(await readBody(req));
      if (machine.sessionDelayMs) await new Promise((resolve) => setTimeout(resolve, machine.sessionDelayMs));
      if (machine.sessionAnswer) return machine.sessionAnswer(req, res);
      const about = { machineName: "fake", version: "1.0.0", protocol: 1 };
      if (pathname.endsWith("/redeem")) {
        if (!machine.links.delete(body.token)) return send(res, 401, { error: "expired", code: "invalid_link" });
        const number = machine.issued.length + 1;
        machine.issued.push(number === 1 ? grant : { grantId: `grant-${number}`, secret: `secret-${number}` });
        machine.hubNames.push(body.hubName);
        return send(res, 200, { ...machine.issued.at(-1), ...about });
      }
      const known = [grant, ...machine.issued].some(({ grantId, secret }) => body.grantId === grantId && body.secret === secret && !machine.revoked.includes(grantId));
      if (!known) return send(res, 401, { error: "gone", code: "grant_revoked" });
      const token = `h1.${crypto.randomBytes(32).toString("base64url")}`;
      sessions.set(token, body.grantId);
      return send(res, 200, { token, expiresAt: Date.now() + 24 * 60 * 60 * 1000, ...about });
    }
    const accepted = signedIn(req);
    machine.requests.push({ method: req.method, url: req.url, headers: req.headers, accepted });
    if (!accepted) return send(res, 401, { error: "authentication required" });
    const route = routes.get(pathname);
    if (route) return route(req, res);
    if (pathname === "/api/hub-link/grant" && req.method === "DELETE") {
      machine.revoke(sessions.get(sessionToken(req)));
      return send(res, 200, { revoked: true });
    }
    if (pathname === "/api/stream") {
      machine.openStreams += 1;
      res.once("close", () => { machine.openStreams -= 1; });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: first\n\n");
      return;
    }
    if (pathname === "/api/hub-link/status") {
      statusStreams.add(res);
      res.once("close", () => statusStreams.delete(res));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (machine.openingComment) res.write(machine.openingComment);
      if (machine.summary) res.write(`data: ${JSON.stringify(machine.summary)}\n\n`);
      return;
    }
    const body = await readBody(req);
    if (pathname === "/api/cwd/validate" || pathname === "/api/git/overview") {
      const { cwds } = JSON.parse(body);
      machine.gitCalls.push({ path: pathname, cwds });
      if (!cwds.length || cwds.length > 30) return send(res, 400, { error: "Invalid workspace batch" });
      if (pathname === "/api/cwd/validate") return send(res, 200, { granted: cwds.filter((cwd) => machine.folders.has(cwd)) });
      return send(res, 200, { repositories: cwds.map((cwd) => ({ cwd, isGitRepository: true, changed: 0, untracked: 0, ...machine.folders.get(cwd) })) });
    }
    return send(res, 200, { method: req.method, url: req.url, body });
  }

  const server = (certificate ? https : http).createServer(certificate ? { key: certificate.key, cert: certificate.cert } : {}, (req, res) => {
    handle(req, res).catch(() => res.destroy());
  });
  server.on("connection", (socket) => {
    machine.connections += 1;
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
  });
  server.on(certificate ? "secureConnection" : "connection", (socket) => socket.on("data", (chunk) => { machine.bytesReceived += chunk.length; }));
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => {});
    const accepted = signedIn(req);
    machine.upgrades.push({ url: req.url, headers: req.headers, accepted });
    if (!accepted) return socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    const route = routes.get(new URL(req.url, "http://machine").pathname);
    if (route) return route(req, socket, head);
    machine.openStreams += 1;
    socket.once("close", () => { machine.openStreams -= 1; });
    webSockets.handleUpgrade(req, socket, head, (ws) => {
      ws.on("error", () => {});
      ws.send("hello");
      ws.on("message", (data, isBinary) => ws.send(data, { binary: isBinary }));
    });
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  machine.port = server.address().port;
  machine.address = `${certificate ? "https" : "http"}://127.0.0.1:${machine.port}`;
  return machine;
}

module.exports = { startFakeMachine, createCertificate, readBody };
