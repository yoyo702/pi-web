#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

/**
 * The hub: one address and one sign-in for the pi-web of several machines.
 * `pi-web hub`, or `npm run dev:hub`. A process of its own, which starts no
 * agent, terminal or scheduler.
 *
 * The main port serves the shell page, its files, signing in and /api/hub. It
 * shares the Next app with pi-web, whose other pages and endpoints must not be
 * reachable here, so everything not listed below is a 404 and never gets to
 * Next. Each machine has a port of its own (machine-ports.cjs).
 *
 * Who holds the hub's data holds every machine: the password leaves the
 * environment before anything else is loaded, and auth.cjs, which reads its
 * settings once, is only loaded after they were made the hub's own. There can
 * be one hub per process.
 */
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createAllowedHost, isLoopbackHost } = require("../allowed-host.cjs");
const { openStore, HubStoreError } = require("./store.cjs");

const ROOT = path.resolve(__dirname, "../..");
const DEFAULT_PORT = 30140;
const FORCED_EXIT_MS = 3000;
const LOGIN_NOTICE = "This hub is password protected. Signing in grants access to the projects and terminals of all machines connected to this hub.";
const SIGN_IN_PATHS = new Set(["/login", "/api/auth/session", "/api/auth/login", "/api/auth/logout"]);
const HOT_RELOAD_PATH = "/_next/webpack-hmr";

/** Why the hub does not start, for the user. */
class HubStartError extends Error {}

function hubDirectory() {
  return path.resolve(process.env.PI_WEB_HUB_DIR || path.join(os.homedir(), ".pi-web", "hub"));
}

const isDeviceFile = ({ notBefore, devices }) => Number.isFinite(notBefore) && Array.isArray(devices)
  && devices.every((device) => device && typeof device.hash === "string" && typeof device.id === "string" && Number.isFinite(device.expiresAt));
const isRevocationFile = (stored) => typeof stored === "object" && !Array.isArray(stored) && Object.values(stored).every(Number.isFinite);

/** auth.cjs would take a damaged file for an empty one, and so let signed-out browsers back in. */
function checkSignInFile(file, isValid) {
  let content;
  try { content = fs.readFileSync(file, "utf8"); } catch (error) {
    if (error.code === "ENOENT") return;
    throw new HubStartError(`The hub data file ${file} cannot be read (${error.code}).`);
  }
  let stored = null;
  try { stored = JSON.parse(content); } catch { /* damaged */ }
  if (!stored || !isValid(stored)) throw new HubStartError(`The hub data file ${file} is damaged. It was left as it is; fix or move it, then start the hub again.`);
}

/** Points auth.cjs to the hub's password, cookie and files. A pi-web's settings may be in the same environment. */
function prepareSignIn(password, dir) {
  process.env.PI_WEB_AUTH_DEVICES_FILE = path.join(dir, "auth-devices.json");
  process.env.PI_WEB_REVOKED_SESSIONS_FILE = path.join(dir, "revoked-sessions.json");
  process.env.PI_WEB_HUB_GRANTS_FILE = path.join(dir, "hub-grants.json");
  checkSignInFile(process.env.PI_WEB_AUTH_DEVICES_FILE, isDeviceFile);
  checkSignInFile(process.env.PI_WEB_REVOKED_SESSIONS_FILE, isRevocationFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  process.env.PI_WEB_SESSION_COOKIE = "pi_web_hub_session";
  process.env.PI_WEB_PASSWORD = password;
  try { require("../auth.cjs"); } finally { delete process.env.PI_WEB_PASSWORD; }
}

/** Not changed here: the folder may be one that others need. */
function warnAboutOpenFolder(dir) {
  if (process.platform === "win32" || !(fs.statSync(dir).mode & 0o077)) return;
  console.warn(`WARNING: other users of this computer can open the hub's data folder ${dir}. Its files are private, but the folder should be too: give it mode 0700.`);
}

function warnAboutSharedUser() {
  const dir = path.join(os.homedir(), ".pi-web");
  if (!["allowed-roots.json", "projects.json"].some((name) => fs.existsSync(path.join(dir, name)))) return;
  console.warn("WARNING: pi-web is or was used by the same system user. Its agents and terminals can read the hub's data and with it reach every machine. Run the hub on a computer without agents, or apart from them as described in deploy/hub.md.");
}

/** The Next app of this repository, for the shell page. */
async function loadNext({ dev, hostname, port }) {
  if (dev) {
    require("../react-async-debugging.cjs").install();
    // Apart from that of a pi-web in development.
    process.env.PI_WEB_NEXT_DIST_DIR ||= ".next-hub";
  }
  // Next adds what .env files define to the environment, but never replaces a variable.
  process.env.PI_WEB_HUB_PASSWORD = process.env.PI_WEB_PASSWORD = "";
  const next = require("next");
  // Next adds its upgrade listener here instead of to the server, so it only gets what the hub lets through.
  const upgrades = new EventEmitter();
  const app = next({ dev, dir: ROOT, hostname, port, httpServer: upgrades });
  await app.prepare();
  return { nextHandler: app.getRequestHandler(), nextUpgrade: (req, socket, head) => upgrades.emit("upgrade", req, socket, head) };
}

/** The path of a request, or null when it is written in a way that Next could read as another one. */
function plainPath(req) {
  const written = String(req.url).split("?", 1)[0];
  // No other host, no empty or dotted segments, nothing encoded twice.
  try { return /^[^/]|%|#|\\|\/\/|\/\.\.?(\/|$)/.test(decodeURIComponent(written)) ? null : written; } catch { return null; }
}

/**
 * Starts the hub and resolves once it listens: { port, close() }. Rejects with
 * the reason otherwise. The password comes from PI_WEB_HUB_PASSWORD.
 * `nextHandler(req, res)` and `nextUpgrade(req, socket, head)`, which tells
 * whether it took the socket, replace Next in tests.
 */
async function startHub({ port = DEFAULT_PORT, hostname = "127.0.0.1", dir = hubDirectory(), tls = null, dev = false, nextHandler, nextUpgrade } = {}) {
  const password = process.env.PI_WEB_HUB_PASSWORD;
  delete process.env.PI_WEB_HUB_PASSWORD;
  delete process.env.PI_WEB_PASSWORD;
  if (!password) throw new HubStartError("PI_WEB_HUB_PASSWORD must be set to start the hub.");
  const isOpen = !isLoopbackHost(hostname) && !tls;
  if (isOpen && process.env.PI_WEB_HUB_ALLOW_HTTP !== "1") {
    throw new HubStartError("On a non-loopback host the hub needs HTTPS: set PI_WEB_HTTPS_CERT and PI_WEB_HTTPS_KEY. If the network itself is encrypted, as with Tailscale, PI_WEB_HUB_ALLOW_HTTP=1 allows plain HTTP.");
  }
  const store = openStore(dir);
  prepareSignIn(password, dir);
  process.env.PI_WEB_PUSH_FILE = path.join(dir, "push.json");

  const auth = require("../auth.cjs");
  const { writeJson, isPublicAsset, handleAuthRequest, handleClientError } = require("../auth-http.cjs");
  const devicePairing = require("./device-pair.cjs").createDevicePairing();
  const authDevicesApi = require("../auth-devices-api.cjs");
  const { createHubApi } = require("./api.cjs");
  const { createMachinePorts, createServer } = require("./machine-ports.cjs");
  const { createHubStatus } = require("./status.cjs");
  // Without this, app/hub/page.tsx is a 404.
  globalThis.__piWebHub = true;
  globalThis.__piHubGateway = !globalThis.__hubTestListeners;
  const pushApi = require("../web-push-api.cjs");
  if (!nextHandler) ({ nextHandler, nextUpgrade } = await loadNext({ dev, hostname, port }));

  const allowed = createAllowedHost(hostname);
  let api = null, relay = null;
  // The hub's name on a relay is its own too.
  const isAllowedHost = (host) => allowed.isAllowedHost(host) || !!relay?.isOwnHost(host);
  // What the browser used: connections through a relay are TLS that ends here, whether or not the hub's own port is.
  const schemeOf = (req) => req.socket?.encrypted ? "https" : "http";

  // Only registered nodes, with a literal API path. In particular this route
  // can never serve a machine's page or Next assets at the Hub origin.
  function gateway(req) {
    const match = /^\/api\/hub\/nodes\/([a-zA-Z0-9_-]+)(\/api\/[a-zA-Z0-9_-]+(?:[/?].*)?)$/.exec(req.url);
    if (!match) return null;
    const raw = match[2].split("?", 1)[0];
    if (/\\|#|\/\/|(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)|%2f|%5c/i.test(raw) || new URL(match[2], "http://node").pathname !== raw) return null;
    const proxy = ports.gateway(match[1]);
    if (!proxy) return null;
    req.url = match[2];
    return proxy;
  }

  /**
   * Through the relay, a browser without a device certificate gets nothing but the file of the one it was given
   * a link to (device-certs.cjs): no page, no sign-in, no API.
   */
  function withoutCertificate(req, res) {
    const token = req.method === "GET" && /^\/device-cert\/([A-Za-z0-9_-]{43})$/.exec(String(req.url).split("?", 1)[0])?.[1];
    const file = token && deviceCerts.download(token);
    if (!file) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", Connection: "close" });
      return res.end("This device has no certificate for this hub. Add it on the hub: Hub devices & pairing → Device certificates.\n");
    }
    res.writeHead(200, { "Content-Type": "application/x-pkcs12", "Content-Disposition": `attachment; filename="tianforge-hub.p12"`, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Length": file.p12.length });
    res.end(file.p12);
  }

  /** `Host` is checked first: a name that is not ours may be another site's, resolved to this address. */
  function handleRequest(req, res) {
    if (!isAllowedHost(req.headers.host)) return writeJson(res, 421, { error: "unrecognized Host header; set PI_WEB_ALLOWED_HOSTS to allow it" });
    if (req.socket.relayed && !req.socket.device) return withoutCertificate(req, res);
    if (!api) return writeJson(res, 503, { error: "The hub is starting." });
    if (req.url.startsWith("/api/hub/nodes/")) {
      if (auth.signInRequired(req)) return writeJson(res, 401, { error: "authentication required" });
      if (!auth.isSameOrigin(req)) return writeJson(res, 403, { error: "cross-origin request rejected" });
      const proxy = gateway(req);
      return proxy ? proxy.handle(req, res) : writeJson(res, 404, { error: "unknown machine or API" });
    }
    const pathname = plainPath(req);
    if (pathname === "/device-pair") return devicePairing.handle(req, res, new URL(req.url, `${schemeOf(req)}://hub`));
    if (pathname === "/api/hub/pairing") {
      const hosts = isLoopbackHost(hostname) ? [] : require("../https-setup.cjs").lanAddresses().map(ip => `${tls ? "https" : "http"}://${ip}:${hubPort}`);
      hosts.unshift(...(relay?.status().urls ?? []));
      return devicePairing.manage(req, res, { hosts });
    }
    if (globalThis.__piHubGateway && pathname === "/sw.js" && (req.method === "GET" || req.method === "HEAD")) {
      res.writeHead(200, { "Content-Type": "text/javascript", "Cache-Control": "no-cache" });
      return res.end(fs.readFileSync(path.join(ROOT, "public/sw.js")));
    }
    const alert = pathname && /^\/api\/hub\/alert\/([a-f0-9-]{36})$/.exec(pathname);
    const isPage = pathname === "/" || pathname === "/hub";
    const isAsset = pathname !== null && isPublicAsset(pathname);
    const isOwnApi = pathname !== null && (alert || pushApi.isPath(pathname) || authDevicesApi.isPath(pathname) || api.isPath(pathname));
    if (!isPage && !isAsset && !isOwnApi && !SIGN_IN_PATHS.has(pathname) && pathname !== "/api/client-error") return writeJson(res, 404, { error: "not found" });
    if ((isPage || isAsset) && req.method !== "GET" && req.method !== "HEAD") return writeJson(res, 405, { error: "method not allowed" });
    if (isAsset) return nextHandler(req, res);
    const url = new URL(req.url, `${schemeOf(req)}://hub`);
    if (SIGN_IN_PATHS.has(pathname)) return handleAuthRequest(req, res, url, { notice: LOGIN_NOTICE });

    if (auth.signInRequired(req)) {
      if (!isPage) return writeJson(res, 401, { error: "authentication required" });
      res.writeHead(302, { Location: "/login", "Cache-Control": "no-store" });
      return res.end();
    }
    // Reading too: a machine's page comes with the same cookie.
    if (!isPage && !auth.isSameOrigin(req)) return writeJson(res, 403, { error: "cross-origin request rejected" });
    // Signing out also ends what is still being answered, such as event streams.
    res.once("close", auth.trackConnection(req, () => res.destroy()));
    if (pathname === "/") {
      res.writeHead(302, { Location: "/hub", "Cache-Control": "no-store" });
      return res.end();
    }
    if (isPage) {
      res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
      return nextHandler(req, res);
    }
    if (pathname === "/api/client-error") return req.method === "POST" ? handleClientError(req, res) : writeJson(res, 405, { error: "method not allowed" });
    if (alert) {
      if (req.method !== "GET") return writeJson(res, 405, { error: "method not allowed" });
      const target = alerts.resolve(alert[1]);
      return writeJson(res, target ? 200 : 404, target || { error: "Notification expired" });
    }
    if (pushApi.isPath(pathname)) {
      void pushApi.handle(req, res, url, delivery).then(() => pathname === "/api/push/subscribe" && res.statusCode === 204 ? alerts.tick() : undefined).catch(() => res.destroy());
      return;
    }
    if (api.isPath(pathname)) return api.handle(req, res, pathname);
    return authDevicesApi.handle(req, res, url);
  }

  function refuseUpgrade(socket, status) {
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
  }

  /** Terminal streams for the requested machine, and hot reload in development. */
  function handleUpgrade(req, socket, head) {
    // Without a listener a reset connection would end the hub.
    socket.on("error", () => socket.destroy());
    if (!isAllowedHost(req.headers.host)) return refuseUpgrade(socket, "421 Misdirected Request");
    if (req.socket.relayed && !req.socket.device) return refuseUpgrade(socket, "403 Forbidden");
    if (api && req.url.startsWith("/api/hub/nodes/")) {
      if (auth.signInRequired(req)) return refuseUpgrade(socket, "401 Unauthorized");
      if (!auth.isSameOrigin(req)) return refuseUpgrade(socket, "403 Forbidden");
      const proxy = gateway(req);
      if (!proxy || !/^\/api\/terminals\/[^/?]+\/stream(?:\?|$)/.test(req.url)) return refuseUpgrade(socket, "404 Not Found");
      return proxy.upgrade(req, socket, head);
    }
    if (!dev || plainPath(req) !== HOT_RELOAD_PATH) return refuseUpgrade(socket, "404 Not Found");
    if (auth.signInRequired(req)) return refuseUpgrade(socket, "401 Unauthorized");
    if (!auth.isSameOrigin(req)) return refuseUpgrade(socket, "403 Forbidden");
    socket.once("close", auth.trackConnection(req, () => socket.destroy()));
    // Next takes sockets only after its first page.
    if (!nextUpgrade(req, socket, head)) refuseUpgrade(socket, "503 Service Unavailable");
  }

  const handlers = {
    request(req, res) {
      Promise.resolve().then(() => handleRequest(req, res)).catch((error) => {
        // Not the error itself, whose text could hold what was sent.
        console.error("[pi-web hub] request failed", error?.code || error?.name);
        if (!res.headersSent) writeJson(res, 500, { error: "internal server error" });
        else res.destroy();
      });
    },
    upgrade: handleUpgrade,
  };
  const main = createServer(tls, handlers);
  try { await main.bind(port, hostname); } catch (error) {
    throw new HubStartError(error.code === "EADDRINUSE" ? `Port ${port} is already in use.` : `The hub cannot listen on ${hostname}:${port} (${error.code || error.name}).`);
  }
  main.server.on("error", (error) => console.error("[pi-web hub] main port:", error.code || error.name));
  const hubPort = main.server.address().port;
  // Connections that come through a relay, decrypted by relay-link.cjs: the same answers as the main port, without its listener.
  const relayed = createServer(null, handlers);

  // Only now: a second hub started by mistake must not touch the machines or the data.
  let status = null;
  // Before the status, which asks for upstreams when the store changes.
  // Keep the separate origin and storage of each machine. Only the page and its
  // build assets move here. Data, instance icons, streams and terminals stay remote.
  const testPorts = globalThis.__hubTestListeners?.({ plainPath, writeJson, nextHandler, handleUpgrade, HOT_RELOAD_PATH,
    hostname, tls, hubPort, isAllowedHost, onPortInUse: (id, inUse) => status.setPortInUse(id, inUse) });
  const ports = createMachinePorts({ testPorts, store, tls, hubPort, isAllowedHost });
  let bots = null;
  status = createHubStatus({ store, unified: globalThis.__piHubGateway, upstreamFor: ({ id }) => ports.upstream(id), onMessage: (id, message) => { void bots?.receive(id, message); } });
  bots = require("./bot-relay.cjs").createBotRelay({ status, upstreamFor: (id) => ports.upstream(id) });
  const push = require("../web-push.cjs");
  const delivery = require("./delivery.cjs").createDelivery({ file: path.join(dir, "delivery.json"), push,
    paired: id => status.state().machines.some(machine => machine.id === id) });
  const alerts = require("./alerts.cjs").createAlerts({ status, ports, push, delivery, forget: store.forgetConversation });
  const workflows = require("./workflows.cjs").createWorkflows({file:path.join(dir,"workflow.json"),store,status,ports});
  const deviceCerts = require("../relay/device-certs.cjs").createDeviceCertificates({ file: path.join(dir, "device-certs.json") });
  relay = require("../relay/relay-link.cjs").createRelayLink({ file: path.join(dir, "relay.json"), clientAuthority: deviceCerts.authorityCert,
    serve(socket) {
      // The exact certificate issued to a device: TLS has checked that the browser holds its key.
      socket.device = deviceCerts.deviceOf(socket.getPeerCertificate());
      if (socket.device) deviceCerts.track(socket.device, socket);
      relayed.server.emit("connection", socket);
    } });
  api = createHubApi({ store, status, ports, workflows, relay, deviceCerts });
  void alerts.tick();

  if (isOpen) console.warn("WARNING: the hub is reachable from the network over plain HTTP. Unless the network is encrypted, others can read the password and everything the machines send.");
  warnAboutOpenFolder(dir);
  warnAboutSharedUser();
  console.log(`Ready on ${tls ? "https" : "http"}://${hostname}:${hubPort} (hub)`);

  return {
    port: hubPort,
    /** Ends every listener, connection and timer. */
    async close() {
      workflows.close();
      alerts.stop();
      delivery.close();
      bots.stop();
      status.stop();
      ports.close();
      relay.close();
      relayed.end();
      main.end();
    },
  };
}

function readTls() {
  const { PI_WEB_HTTPS_CERT: cert, PI_WEB_HTTPS_KEY: key } = process.env;
  if (!cert && !key) return null;
  if (!cert || !key) throw new HubStartError("HTTPS needs both PI_WEB_HTTPS_CERT and PI_WEB_HTTPS_KEY.");
  try { return { cert: fs.readFileSync(cert), key: fs.readFileSync(key) }; } catch (error) {
    throw new HubStartError(`The HTTPS certificate or key cannot be read (${error.code}).`);
  }
}

/** `hub-server.cjs dev|start [-p port] [-H host]`. `overrides` go to `startHub`. */
async function main([mode, ...args], overrides = {}) {
  let hub = null;
  const stop = async () => {
    setTimeout(() => process.exit(1), FORCED_EXIT_MS).unref();
    await hub?.close();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const { port, hostname } = require("../../bin/pi-web-options.js").parseHubOptions(args);
    if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) throw new HubStartError("The port must be a number up to 65535.");
    hub = await startHub({ port: Number(port), hostname, tls: readTls(), dev: mode === "dev", ...overrides });
  } catch (error) {
    console.error(error instanceof HubStartError || error instanceof HubStoreError ? error.message : error);
    process.exit(1);
  }
}

module.exports = { startHub, main };

if (require.main === module) void main(process.argv.slice(2));
