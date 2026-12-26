/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// Only preloaded by legacy integration tests, never by a Hub launch.
if (["frames", "remote"].includes(process.env.PI_WEB_HUB_MACHINE_UI)) {
  globalThis.__hubTestListeners = createListeners;
}
function createListeners({ plainPath, writeJson, nextHandler, handleUpgrade, HOT_RELOAD_PATH,
  hostname, tls, hubPort, isAllowedHost, onPortInUse }) {
  const { createServer } = require("../machine-ports.cjs");
  const { createMachineProxy } = require("../proxy.cjs");
  const workspaceUI = process.env.PI_WEB_HUB_MACHINE_UI === "remote" ? null : {
    matches(req) {
      const path = plainPath(req);
      return path === "/" || path?.startsWith("/_next/static/");
    },
    render(req, res, hubOrigin) {
      if (req.method !== "GET" && req.method !== "HEAD") return writeJson(res, 405, { error: "method not allowed" });
      req.headers["x-pi-web-hub-origin"] = hubOrigin;
      res.setHeader("Content-Security-Policy", "frame-ancestors 'self' " + hubOrigin);
      res.setHeader("X-TianForge-UI", "hub");
      return nextHandler(req, res);
    },
    isHotReload: (req) => plainPath(req) === HOT_RELOAD_PATH,
    upgrade: handleUpgrade,
  };
  async function open(m) {
    const { server, end, bind } = createServer(tls, {
      request: (req, res) => m.proxy.handle(req, res),
      upgrade: (req, socket, head) => m.proxy.upgrade(req, socket, head),
    });
    m.end = end;
    // While a host name is looked up, closing the server does not keep it from listening afterwards.
    server.on("listening", () => { if (m.removed) end(); });
    const { id, port } = m.record;
    try {
      await bind(port, hostname);
      server.on("error", (error) => console.error(`[pi-web hub] port ${port}:`, error.code || error.name));
      if (!m.removed) onPortInUse(id, false);
    } catch (error) {
      m.listening = null;
      if (m.removed) return;
      console.warn(`[pi-web hub] port ${port} cannot be used (${error.code || error.name})`);
      onPortInUse(id, true);
    }
  }

  /** Starts listening unless it does already. Resolves with the attempt's end, whatever the outcome. */
  function ensureListening(m) {

    m.listening ||= open(m);
    return m.listening;
  }

  return {
    ensureListening,
    connect(m, record) {
      m.proxy = createMachineProxy({ machine: record, upstream: m.upstream, hubPort, protocol: tls ? "https" : "http", isAllowedHost, workspaceUI });
    },
  };
}
