/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// Production uses one Hub listener. Per-node records own only their
// upstream and API proxy. Port-based integrations run in the test fixture.
const { networkInterfaces } = require("node:os");
const http = require("node:http");
const https = require("node:https");
const { createUpstream, CONNECTION_FIELDS } = require("./upstream.cjs");
const { createMachineProxy } = require("./proxy.cjs");

/** An unstarted server. `end()` stops it and closes all its connections, WebSockets included. */
function createServer(tls, { request, upgrade }) {
  const answer = (req, res) => {
    // Writing an answer too late is an error of the response. Without a listener it would end the hub, and with it every machine's connections.
    res.on("error", () => res.destroy());
    request(req, res);
  };
  const server = tls ? https.createServer(tls, answer) : http.createServer(answer);
  server.on("upgrade", upgrade);
  const sockets = new Set();
  for (const event of tls ? ["connection", "secureConnection"] : ["connection"]) {
    server.on(event, (socket) => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
  }
  const extra = [];
  let ended = false;
  const end = () => {
    ended = true;
    for (const listener of extra) listener.end();
    server.close();
    for (const socket of sockets) socket.destroy();
  };
  async function bind(port, hostname) {
    let reserved;
    try { return await listen(server, port, hostname); } catch (error) {
      // Tailscale Serve on macOS may already own this port on the tailnet IP.
      // Keep the original conflict handling unless a Tailscale interface is present.
      if (error.code !== "EADDRINUSE" || !tls || hostname !== "0.0.0.0" || !(reserved = tailscaleAddress())) throw error;
    }
    const addresses = new Set(Object.values(networkInterfaces()).flat().filter(item =>
      item && item.family === "IPv4" && !item.internal && item.address !== reserved
    ).map(item => item.address));
    try {
      for (const address of addresses) {
        if (ended) throw new Error("closed");
        const listener = createServer(tls, { request, upgrade });
        extra.push(listener);
        await listen(listener.server, port, address);
        listener.server.on("error", error => server.emit("error", error));
      }
      if (ended) throw new Error("closed");
      await listen(server, port, "127.0.0.1");
    } catch (error) { end(); throw error; }
  }
  return { server, end, bind };
}

function tailscaleAddress() {
  if (process.platform !== "darwin") return null;
  for (const entries of Object.values(networkInterfaces())) {
    if (!entries?.some(item => item.address.startsWith("fd7a:115c:a1e0:"))) continue;
    const ip = entries.find(item => /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(item.address));
    if (ip) return ip.address;
  }
  return null;
}

/** Resolves once it listens, rejects when it cannot or is closed before. */
function listen(server, port, hostname) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.once("close", () => reject(new Error("closed")));
    server.listen(port, hostname, () => { server.off("error", reject); resolve(); });
  });
}

/** `onPortInUse(machineId, inUse)` hears the outcome of every attempt to listen. */
function createMachinePorts({ store, tls, hubPort, isAllowedHost, testPorts }) {
  /** By id: `record` from the store, `upstream`, `proxy`, `listening`, `end`, `removed`. */
  const machines = new Map();

  function connect(m, record) {
    m.upstream?.destroy();
    // A new object: the old upstream must not get to see the new grant.
    m.record = record;
    m.upstream = createUpstream(record);
    m.gateway = createMachineProxy({ machine: record, upstream: m.upstream, hubPort, protocol: tls ? "https" : "http", isAllowedHost, gateway: true });
    testPorts?.connect(m, record);
  }

  function remove(m) {
    m.removed = true;
    machines.delete(m.record.id);
    m.upstream.destroy();
    m.end?.();
  }

  function sync() {
    const records = store.snapshot().machines;
    for (const m of [...machines.values()]) if (!records.some((record) => record.id === m.record.id)) remove(m);
    for (const record of records) {
      const m = machines.get(record.id);
      if (!m) {
        const added = { listening: null, end: null, removed: false };
        connect(added, record);
        machines.set(record.id, added);
        void testPorts?.ensureListening(added);
      } else if (CONNECTION_FIELDS.some((field) => m.record[field] !== record[field])) connect(m, record);
      else m.record.name = record.name;
    }
  }

  const unsubscribe = store.onChange(sync);
  sync();

  return {
    /** The current upstream of a machine; undefined once it is removed. */
    upstream: (id) => machines.get(id)?.upstream,
    gateway: (id) => machines.get(id)?.gateway,

    /** Resolves when it is known whether the machine's port listens. */
    ready: async (id) => { await machines.get(id)?.listening; },

    /** Listens if the port was in use, and drops an upstream that only remembers a refused grant. */
    async retry(id) {
      const m = machines.get(id);
      if (!m) return;
      if (m.upstream.refused) connect(m, { ...m.record });
      await testPorts?.ensureListening(m);
    },

    close() {
      unsubscribe();
      for (const m of [...machines.values()]) remove(m);
    },
  };
}

module.exports = { createMachinePorts, createServer, listen };
