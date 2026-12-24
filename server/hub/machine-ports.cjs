/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

/**
 * What the hub holds open for each machine of the store: its upstream, its
 * proxy and the port browsers use it on. Follows the store by itself.
 *
 * A machine whose address, grant or certificate changes gets a new upstream,
 * and destroying the old one ends its session and every connection through it.
 * The listener stays: it always uses the machine's current proxy.
 *
 * A machine has at most one listener or attempt to listen, `listening`, which
 * everyone shares. As ports are never reused, a listener that is being closed
 * cannot be in the way of another machine's.
 */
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
  const end = () => {
    server.close();
    for (const socket of sockets) socket.destroy();
  };
  return { server, end };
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
function createMachinePorts({ store, hostname, tls, hubPort, isAllowedHost, onPortInUse }) {
  /** By id: `record` from the store, `upstream`, `proxy`, `listening`, `end`, `removed`. */
  const machines = new Map();

  function connect(m, record) {
    m.upstream?.destroy();
    // A new object: the old upstream must not get to see the new grant.
    m.record = record;
    m.upstream = createUpstream(record);
    m.proxy = createMachineProxy({ machine: record, upstream: m.upstream, hubPort, protocol: tls ? "https" : "http", isAllowedHost });
  }

  async function open(m) {
    const { server, end } = createServer(tls, {
      request: (req, res) => m.proxy.handle(req, res),
      upgrade: (req, socket, head) => m.proxy.upgrade(req, socket, head),
    });
    m.end = end;
    // While a host name is looked up, closing the server does not keep it from listening afterwards.
    server.on("listening", () => { if (m.removed) end(); });
    const { id, port } = m.record;
    try {
      await listen(server, port, hostname);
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

  function remove(m) {
    m.removed = true;
    machines.delete(m.record.id);
    m.upstream.destroy();
    m.end();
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
        void ensureListening(added);
      } else if (CONNECTION_FIELDS.some((field) => m.record[field] !== record[field])) connect(m, record);
      else m.record.name = record.name;
    }
  }

  const unsubscribe = store.onChange(sync);
  sync();

  return {
    /** The current upstream of a machine; undefined once it is removed. */
    upstream: (id) => machines.get(id)?.upstream,

    /** Resolves when it is known whether the machine's port listens. */
    ready: async (id) => { await machines.get(id)?.listening; },

    /** Listens if the port was in use, and drops an upstream that only remembers a refused grant. */
    async retry(id) {
      const m = machines.get(id);
      if (!m) return;
      if (m.upstream.refused) connect(m, { ...m.record });
      await ensureListening(m);
    },

    close() {
      unsubscribe();
      for (const m of [...machines.values()]) remove(m);
    },
  };
}

module.exports = { createMachinePorts, createServer, listen };
