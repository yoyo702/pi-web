#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// Dispatch before loading Next, authentication or the memory monitor. A Pi
// extension may have reused this entrypoint for an isolated CLI child.
if (!require("./pi-cli-dispatch.mjs").dispatchPiCli()) {

const http = require("node:http");
const https = require("node:https");
const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");
if (process.argv[2] === "dev") require("./react-async-debugging.cjs").install();
else require("./child-environment.cjs").install();
const next = require("next");
const auth = require("./auth.cjs");
const { writeJson, isAuthPath, isPublicAsset, handleAuthRequest, handleClientError } = require("./auth-http.cjs");
const { createAllowedHost, isLoopbackHost } = require("./allowed-host.cjs");
const { WAKES_PATH: DEV_TASK_WAKES_PATH } = require("./dev-tasks-wakes-kick.cjs");
require("./memory-pressure.cjs").start();
require("./memory-diagnostics.cjs").start();

const root = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const dev = args[0] === "dev";
const portIndex = args.findIndex((arg) => arg === "-p" || arg === "--port");
const hostIndex = args.findIndex((arg) => arg === "-H" || arg === "--hostname");
const port = Number(portIndex >= 0 ? args[portIndex + 1] : process.env.PORT || 30141);
const hostname = hostIndex >= 0 ? args[hostIndex + 1] : process.env.HOSTNAME || "127.0.0.1";
const isLoopback = isLoopbackHost(hostname);
const { isAllowedHost, isLocalName } = createAllowedHost(hostname);
const tls = process.env.PI_WEB_HTTPS_CERT && process.env.PI_WEB_HTTPS_KEY ? { cert: fs.readFileSync(process.env.PI_WEB_HTTPS_CERT), key: fs.readFileSync(process.env.PI_WEB_HTTPS_KEY) } : null;
// Pi custom tools (running in this process via Next route handlers) use this
// capability to call the terminal owner. It lives on `global` rather than
// process.env so agent bash commands and spawned CLIs cannot read it.
global.__piWebInternalTerminalToken ||= crypto.randomBytes(32).toString("base64url");
delete process.env.PI_WEB_INTERNAL_TERMINAL_TOKEN;
process.env.PI_WEB_INTERNAL_PORT = String(port);
// Expose only non-secret runtime binding metadata to Next route workers. The
// access-link dialog uses this to avoid claiming an address is reachable when
// the server is bound to loopback only.
process.env.PI_WEB_RUNTIME_HOST = hostname;
process.env.PI_WEB_RUNTIME_PORT = String(port);
process.env.PI_WEB_RUNTIME_PROTOCOL = tls ? "https" : "http";
if (!isLoopback && !auth.configured()) {
  console.error("PI_WEB_PASSWORD must be set when TianForge pi listens on a non-loopback host.");
  process.exit(1);
}

let handle;
let exiting = false;
const recoveryDir = process.env.PI_WEB_NOTIFICATIONS_FILE
  ? path.dirname(process.env.PI_WEB_NOTIFICATIONS_FILE) : path.join(require("node:os").homedir(), ".pi-web");
const followUps = require("./follow-up-queue.cjs");
const queue = followUps.createQueue({ dir: path.join(recoveryDir, "queues-" + port), state: followUps.runtimeState, send: followUps.dispatch });
global.__piWebForgetQueue = queue.forget;
const restart = require("./agent-restart.cjs").createRestart({
  inspect() {
    const activity = require("./agent-activity.cjs").activity();
    activity.pending += queue.pending();
    return activity;
  },
  file: process.env.PI_WEB_RECOVERY_FILE || path.join(recoveryDir, "interrupted-" + port + ".json"),
  // Only the managed dev LaunchAgent is configured to relaunch on a nonzero exit.
  restart: dev && args.includes("--supervised-dev") ? () => void shutdown(75) : null,
});

global.__piReserveInterrupted = restart.reserve;
global.__piRuntimeHost = require("./pi-runtime-host.cjs").createHost();

const server = (tls ? https : http).createServer(tls || undefined, (req, res) => {
  // Route handlers return their promises so both synchronous throws and
  // rejected async work (e.g. auth handlers after an await) land here.
  Promise.resolve().then(() => handleRequest(req, res)).catch((error) => {
    console.error("[pi-web] request failed", error);
    if (!res.headersSent) writeJson(res, 500, { error: "internal server error" });
    else res.destroy();
  });
});

function handleRequest(req, res) {
  if (!isAllowedHost(req.headers.host)) {
    return writeJson(res, 421, { error: "unrecognized Host header; set PI_WEB_ALLOWED_HOSTS to allow it" });
  }
  if (!handle || exiting) {
    res.statusCode = 503;
    res.end("TianForge pi is starting");
    return;
  }

  const url = new URL(req.url || "/", `${tls ? "https" : "http"}://${req.headers.host || hostname}`);
  if (/Mobile|Android|iPhone|iPad/i.test(String(req.headers["user-agent"] || ""))) {
    res.once("finish", () => console.log("[pi-web mobile]", req.method, url.pathname, res.statusCode));
  }
  if (url.pathname === "/api/client-error" && req.method === "POST") return handleClientError(req, res);
  if (isAuthPath(url.pathname)) return handleAuthRequest(req, res, url);
  // A hub has no session yet while it redeems its link or opens one.
  const hubLinkApi = require("./hub-link-api.cjs");
  if (hubLinkApi.isPublicPath(url.pathname)) return hubLinkApi.handle(req, res, url);
  const terminalHookApi = require("./terminal-hook-api.cjs");
  if (terminalHookApi.isPath(url.pathname)) return terminalHookApi.handle(req, res, { isLocalAddress: isLocalName });
  const botToolsApi = require("./bot-tools-api.cjs");
  if (botToolsApi.isPath(url.pathname)) return botToolsApi.handle(req, res, { isLocalAddress: isLocalName });
  const terminalApi = require("./agents/terminal-api.cjs");
  if (terminalApi.isTerminalPath(url.pathname)) {
    const internal = auth.safeEqual(req.headers["x-pi-web-internal"], global.__piWebInternalTerminalToken);
    if (!internal && auth.signInRequired(req)) return writeJson(res, 401, { error: "authentication required" });
    if (!internal && !auth.isSameOrigin(req)) return writeJson(res, 403, { error: "cross-origin mutation rejected" });
    if (!internal) res.once("close", auth.trackConnection(req, () => res.destroy()));
    if (req.method !== "GET") restart.track(res);
    return terminalApi.handleTerminalRequest(req, res, url);
  }
  // The dev-task wake kick after listen (dev-tasks-wakes-kick.cjs): only this server's internal
  // header is admitted, never a browser session.
  if (url.pathname === DEV_TASK_WAKES_PATH) {
    if (req.method !== "POST" || !auth.safeEqual(req.headers["x-pi-web-internal"], global.__piWebInternalTerminalToken)) return writeJson(res, 403, { error: "internal endpoint" });
    return handle(req, res);
  }
  // The dedicated webhook route requires its own per-Bot bearer key and only queues requests.
  if (req.method === "POST" && req.url === "/api/bot-webhook") return handle(req, res);
  const publicPath = isPublicAsset(url.pathname) || url.pathname === "/sw.js";
  const session = auth.getSessionFromRequest(req);

  if (!publicPath && auth.signInRequired(req)) {
    // A hub opens a new session on 401; the sign-in page is of no use to it.
    if (url.pathname.startsWith("/api/") || auth.isHubRequest(req)) {
      res.writeHead(401, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ error: "authentication required" }));
      return;
    }
    // A clicked system notification (`/?notification=<id>`) opens after login.
    const notification = url.pathname === "/" ? url.searchParams.get("notification") : null;
    res.writeHead(302, { Location: notification ? `/login?notification=${encodeURIComponent(notification)}` : "/login", "Cache-Control": "no-store" });
    res.end();
    return;
  }

  if (auth.configured() && ["POST", "PUT", "PATCH", "DELETE"].includes(req.method || "") && !auth.isSameOrigin(req)) {
    res.writeHead(403, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ error: "cross-origin mutation rejected" }));
    return;
  }
  // Every signed-in response is tracked until it finishes, so signing this device
  // out also ends the long ones (event streams stay open for hours).
  if (session) res.once("close", auth.trackConnection(req, () => res.destroy()));
  const sessionRoute = /^\/api\/(?:agent|sessions|(?:claude|codex)\/(?:sessions|chat|app|threads))\/([^/]+)/.exec(url.pathname);
  if (sessionRoute && require("./bot-session-index.cjs").hidden(sessionRoute[1])) {
    res.writeHead(404, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    return res.end(JSON.stringify({ error: "Open this session from Bot Tasks" }));
  }
  if (req.method !== "GET" && /^\/api\/(agent|codex|claude|task-schedules|development-tasks)(\/|$)/.test(url.pathname)) restart.track(res);
  if (url.pathname === "/api/follow-ups") {
    if (!auth.isSameOrigin(req)) return writeJson(res, 403, { error: "cross-origin request rejected" });
    return queue.handle(req, res);
  }
  if (url.pathname === "/api/agent-restart") {
    if (!auth.isSameOrigin(req)) return writeJson(res, 403, { error: "cross-origin request rejected" });
    return restart.handle(req, res);
  }
  if (url.pathname === "/api/network-path" && req.method === "GET") {
    if (!session) return writeJson(res, 200, { path: "unknown", reason: "unsigned" });
    return require("./network-path.cjs").lookupPath(auth.clientKey(req))
      .catch(() => ({ path: "unknown", reason: "unavailable" }))
      .then((result) => writeJson(res, 200, result));
  }
  const codexSessionsApi = require("./agents/codex-sessions-api.cjs");
  if (codexSessionsApi.isCodexSessionPath(url.pathname)) {
    return codexSessionsApi.handleCodexSessionRequest(req, res, url);
  }
  const claudeSessionsApi = require("./agents/claude-sessions-api.cjs");
  if (claudeSessionsApi.isPath(url.pathname)) {
    return claudeSessionsApi.handle(req, res, url);
  }
  const claudeChatApi = require("./agents/claude-chat-api.cjs");
  if (claudeChatApi.isPath(url.pathname)) {
    return claudeChatApi.handle(req, res, url);
  }
  if (hubLinkApi.isPath(url.pathname)) return hubLinkApi.handle(req, res, url);
  const authDevicesApi = require("./auth-devices-api.cjs");
  if (authDevicesApi.isPath(url.pathname)) {
    return authDevicesApi.handle(req, res, url);
  }
  const notificationsApi = require("./notifications-api.cjs");
  if (notificationsApi.isPath(url.pathname)) {
    return notificationsApi.handle(req, res);
  }
  const webPushApi = require("./web-push-api.cjs");
  if (webPushApi.isPath(url.pathname)) {
    // Also without a password: a subscription receives every notification.
    if (!auth.isSameOrigin(req)) return writeJson(res, 403, { error: "cross-origin request rejected" });
    return webPushApi.handle(req, res, url);
  }
  const taskTemplatesApi = require("./task-templates-api.cjs");
  if (taskTemplatesApi.isPath(url.pathname)) return taskTemplatesApi.handle(req, res, url, { isSameOrigin: (request) => auth.isSameOrigin(request) });
  const taskSchedulesApi = require("./task-schedules-api.cjs");
  if (taskSchedulesApi.isPath(url.pathname)) return taskSchedulesApi.handle(req, res, url, { isSameOrigin: (request) => auth.isSameOrigin(request) });
  const codexAppApi = require("./agents/codex-app-api.cjs");
  if (codexAppApi.isPath(url.pathname)) {
    return codexAppApi.handle(req, res, url);
  }
  return handle(req, res);
}

// Next lazily installs its own upgrade listener when the first page request is
// handled. This listener only claims Next HMR sockets and deliberately leaves
// unknown WebSocket paths alone, so TianForge can independently own terminal
// streams without dispatching HMR a second time.
const app = next({ dev, dir: root, hostname, port });

function isTerminalStream(url) {
  return /^\/api\/terminals\/[^/]+\/stream$/.test(url.pathname);
}

server.on("upgrade", (req, socket, head) => {
  if (!isAllowedHost(req.headers.host)) {
    socket.write("HTTP/1.1 421 Misdirected Request\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  let url;
  try { url = new URL(req.url || "/", `http://${req.headers.host || hostname}`); } catch { socket.destroy(); return; }
  if (!isTerminalStream(url)) {
    // Right after a restart an open page may ask for HMR before Next listens.
    // Without an answer Chrome holds back every other WebSocket to this address.
    if (server.listenerCount("upgrade") === 1) {
      socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      socket.destroy();
    }
    return;
  }

  if (auth.signInRequired(req)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  if (!auth.isSameOrigin(req)) {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }

  socket.once("close", auth.trackConnection(req, () => socket.destroy()));
  try {
    const { acceptTerminalWebSocket } = require("./agents/terminal-websocket.cjs");
    acceptTerminalWebSocket(req, socket, head, url.pathname.split("/")[3]);
  } catch (error) {
    console.error("Terminal WebSocket unavailable:", error);
    socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
    socket.destroy();
  }
});

app.prepare().then(() => {
  handle = app.getRequestHandler();
  server.listen(port, hostname, () => {
    const authStatus = auth.configured() ? "password authentication enabled" : "no password configured (loopback only)";
    console.log(`Ready on ${tls ? "https" : "http"}://${hostname}:${port} (${authStatus})`);
    require("./server-code.cjs").start(root, restart);
    restart.tick();
    setInterval(restart.tick, 1000).unref();
    setInterval(() => void queue.tick().catch(() => console.warn("Follow-up queue storage unavailable")), 1000).unref();
    require("./task-scheduler.cjs").defaultScheduler().start();
    // Dev-task auto-advance wakes (lib/dev-tasks-wake.ts) live in the Next bundle: flag that the
    // server listens; an already loaded dispatcher starts now, a later one starts on its first load,
    // and pending wakes (persisted before a restart) start it through one internal loopback POST.
    global.__piDevTaskWakesEnabled = true;
    try { global.__piDevTaskWakes?.start(); } catch (error) { console.warn("Dev-task wakes could not start:", error); }
    try { require("./dev-tasks-wakes-kick.cjs").kickDevTaskWakes({ address: server.address(), tls: Boolean(tls), token: global.__piWebInternalTerminalToken }); }
    catch (error) { console.warn("Dev-task wakes could not start:", error); }
    if (!isLoopback && !tls) {
      console.warn("WARNING: TianForge pi is reachable from the network over plain HTTP. The password and session cookie can be read by anyone on the same network. Use `npm run dev:https`, set PI_WEB_HTTPS_CERT/PI_WEB_HTTPS_KEY, or bind to 127.0.0.1 behind Tailscale Serve.");
    }
  });
}).catch((error) => {
  console.error(error);
  process.exit(1);
});

async function shutdown(code = 0) {
  if (exiting) return;
  exiting = true;
  queue.stop();
  restart.stop();
  try { require("./task-scheduler.cjs").defaultScheduler().stop(); } catch { /* Scheduler may not have loaded. */ }
  global.__piDevTaskWakesEnabled = false;
  try { global.__piDevTaskWakes?.stop(); } catch { /* Wakes stay persisted for the next start. */ }
  let botsStopped = Promise.resolve();
  try { botsStopped = global.__tianforgeBots?.close() ?? botsStopped; } catch { /* Their work and reports stay persisted too. */ }
  let terminalsStopped = Promise.resolve();
  let piStopped = Promise.resolve();
  try { piStopped = global.__piRuntimeHost?.shutdown() ?? global.__piShutdownSessions?.() ?? piStopped; } catch { /* runtime may not have loaded */ }
  try {
    const { shutdownTerminals } = require("./agents/terminal-manager.cjs");
    terminalsStopped = shutdownTerminals();
  } catch { /* terminal runtime may not have loaded */ }
  try {
    require("./agents/codex-app-server.cjs").shutdownRuntimes();
  } catch { /* Codex runtime may not have loaded */ }
  try {
    require("./agents/claude-chat-runtime.cjs").shutdownRuntimes();
  } catch { /* Claude Chat runtime may not have loaded */ }
  server.close();
  // SSE streams and terminal WebSockets never end on their own, so close()
  // would otherwise always wait for the forced-exit timeout below.
  server.closeAllConnections();
  setTimeout(() => process.exit(1), 5000).unref();
  // Wait for stopped terminals' process groups to exit (or be force-killed
  // after their own grace period) so a CLI that ignored SIGTERM doesn't
  // outlive the server itself.
  await Promise.allSettled([terminalsStopped, piStopped, botsStopped]);
  process.exit(code);
}
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());

}
