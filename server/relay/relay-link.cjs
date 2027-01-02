/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

/**
 * A hub signed in to relays (the Go program in relay/), so that browsers reach it at `https://<id>.<relay>`, or at a
 * name of its own, without Tailscale or an address of its own. For each relay the hub keeps a control socket open;
 * for each browser a relay tells of, it opens a socket, ends TLS here with a certificate only it holds, and gives
 * the connection to its server. The relays see encrypted bytes only.
 *
 * A name of its own (`domain`, such as hub.example.com) is sent to every relay at sign-in; a relay takes it while
 * DNS has `_tianforge.<domain>` TXT `tianforge-hub=<id>`. With DNS that answers by region, one address then leads
 * to the nearest relay, and its one certificate and login do for all of them.
 *
 * Kept in `file` (0600): the links (each relay's address and access key), the name of its own, this hub's Ed25519
 * identity, its Let's Encrypt account and certificates. The access keys and the keys never leave it or this process.
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const tls = require("node:tls");
const P = require("./protocol.cjs");
const acme = require("./acme.cjs");

const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000, 60_000];
/** After a relay refused the key. A hub another took the place of waits for the user (`retry`), or the two would take turns. */
const REFUSED_RETRY_MS = 5 * 60_000;
const CERTIFICATE_RETRY_MS = 60 * 60_000;
const CHECK_MS = 12 * 60 * 60_000;
const PING_MS = 25_000;
const HANDSHAKE_MS = 10_000;
const MAX_RELAYS = 8;
const DOMAIN = /^(?=.{1,200}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const REPLACED = "Another hub with this hub's identity signed in to the relay, perhaps a copy of its folder. Connect again to take the place back.";

/** What a relay's reason for not taking the name of its own means. */
function refusalText(reason, domain, id) {
  return {
    no_record: `DNS has no TXT record _tianforge.${domain}. Add one with tianforge-hub=${id}.`,
    other_hub: `The TXT record _tianforge.${domain} names another hub. It must say tianforge-hub=${id}.`,
    dns_failed: "The relay could not ask DNS. It tries again in a few minutes.",
    relay_name: "That name belongs to the relay itself. Use a name of your own.",
    invalid: "That is not a name the relay can use.",
    too_many: "The relay takes at most four names per hub.",
    unsupported: "This relay is too old for names of your own. Update it.",
  }[reason] ?? `The relay did not take it (${String(reason).slice(0, 40)}).`;
}

function createRelayLink({ file, serve, clientAuthority = () => null, onChange = () => {}, issue = acme.issueCertificate, WebSocketImpl = require("ws"), connectOptions = {}, staging = process.env.TIANFORGE_RELAY_ACME_STAGING === "1", log = console }) {
  const saved = migrate(read());
  const challenges = new Map();
  /** origin → one relay's connection. */
  const relays = new Map();
  let stopped = false, certTimer = null;
  /** name → a certificate being asked for. */
  const issuing = new Map();
  const certificateProblems = new Map();

  function read() {
    try { return JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (error) {
      if (error.code === "ENOENT") return {};
      // Set aside, not written over: its keys may still be wanted.
      log.warn(`[pi-web hub] ${file} cannot be read; the relay is off until it is set again`);
      try { fs.renameSync(file, `${file}.damaged-${Date.now()}`); } catch { /* read-only */ }
      return {};
    }
  }
  /** Files of the first version had one relay and one certificate. */
  function migrate(value) {
    const next = { ...value, links: Array.isArray(value.links) ? value.links : value.link ? [value.link] : [], certificates: value.certificates ?? {} };
    if (value.certificate && value.link && value.identity) {
      const raw = P.rawPublicKey(crypto.createPrivateKey(value.identity));
      next.certificates[`${P.hostId(raw)}.${new URL(value.link.origin).hostname.toLowerCase()}`] ??= value.certificate;
    }
    delete next.link; delete next.certificate;
    return next;
  }
  function save() {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(saved), { mode: 0o600, flag: "wx" });
      fs.renameSync(temp, file);
    } finally { fs.rmSync(temp, { force: true }); }
  }
  let me = null;
  function identity() {
    if (me) return me;
    if (!saved.identity) {
      saved.identity = crypto.generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
      save();
    }
    const privateKey = crypto.createPrivateKey(saved.identity);
    const raw = P.rawPublicKey(privateKey);
    return me = { privateKey, raw, id: P.hostId(raw) };
  }
  const relayName = (origin) => `${identity().id}.${new URL(origin).hostname.toLowerCase()}`;
  const usable = (name) => { const certificate = saved.certificates[name]; return !!certificate && acme.isFor(certificate.cert, name) && acme.expiresAt(certificate.cert) > Date.now(); };

  /** Per name: its certificate, asking browsers for one of the devices' certificates (device-certs.cjs), which `serve` checks. */
  const contexts = new Map();
  function contextFor(name) {
    const certificate = saved.certificates[name], authority = clientAuthority();
    if (!certificate) return null;
    const known = contexts.get(name);
    if (known?.certificate === certificate && known.authority === authority) return known.context;
    let context = null;
    try { context = tls.createSecureContext({ key: certificate.key, cert: certificate.cert, ...(authority ? { ca: authority } : {}) }); } catch { /* damaged */ }
    contexts.set(name, { certificate, authority, context });
    return context;
  }

  // Each hub certificate check arrives at port 80 of a relay and is passed here unencrypted.
  const checks = http.createServer((req, res) => {
    const token = /^\/\.well-known\/acme-challenge\/([\w-]{1,200})$/.exec(req.url ?? "")?.[1];
    const answer = token && challenges.get(token);
    res.writeHead(answer ? 200 : 404, { "Content-Type": "text/plain", "Cache-Control": "no-store" }).end(answer || "");
  });

  /** One relay: its socket, how it went and which of the names of its own it took. */
  function relay(link) {
    const conn = { link, ws: null, tunnels: new Set(), retry: 0, timer: null, pinger: null, state: "connecting", reason: null, names: [], refused: [] };
    const set = (next, why = null, reasonCode = null) => {
      const changed = next !== conn.state || why !== conn.reason;
      conn.state = next; conn.reason = why; conn.reasonCode = reasonCode;
      if (changed) onChange();
    };
    const url = (suffix) => `${link.origin.replace(/^http/, "ws")}/v1/hosts/${identity().id}${suffix}`;
    const names = (message) => {
      conn.names = Array.isArray(message.names) ? message.names.filter((name) => typeof name === "string") : [];
      conn.refused = Array.isArray(message.refused) ? message.refused.filter((no) => typeof no?.name === "string") : [];
      // A relay of the first version answers without `names`.
      if (saved.domain && !Array.isArray(message.names)) conn.refused = [{ name: saved.domain, reason: "unsupported" }];
    };
    conn.connect = () => {
      clearTimeout(conn.timer);
      if (stopped) return;
      const { id, raw, privateKey } = identity();
      set("connecting", conn.reason, conn.reason ? conn.reasonCode : null);
      const socket = conn.ws = new WebSocketImpl(url(""), { perMessageDeflate: false, maxPayload: P.MAX_MESSAGE, handshakeTimeout: 10_000, ...connectOptions });
      let refused = false, replaced = false;
      socket.on("message", (data, isBinary) => {
        if (isBinary || socket !== conn.ws) return;
        const text = data.toString();
        if (text === "pong") return;
        let message;
        try { message = JSON.parse(text); } catch { return; }
        if (message.type === "challenge" && typeof message.nonce === "string") {
          const signature = crypto.sign(null, Buffer.from(P.signedText(link.origin, id, message.nonce)), privateKey).toString("base64url");
          socket.send(JSON.stringify({ type: "sign-in", publicKey: raw.toString("base64url"), signature, token: link.key, names: saved.domain ? [saved.domain] : [] }));
        } else if (message.type === "ready") {
          conn.retry = 0;
          names(message);
          set("ready", null);
          clearInterval(conn.pinger);
          conn.pinger = setInterval(() => { if (socket.readyState === 1) socket.send("ping"); }, PING_MS);
          conn.pinger.unref?.();
          onChange();
          certificates();
        } else if (message.type === "names") {
          names(message);
          onChange();
          certificates();
        } else if (message.type === "incoming" && typeof message.token === "string") {
          accept(conn, message.token, message.tls === true, typeof message.from === "string" ? message.from : "");
        } else if (message.type === "replaced") {
          replaced = true;
          set("failed", REPLACED, "replaced");
        } else if (message.type === "drain") {
          // The relay stops: sign in again once it is back.
          socket.close(1000);
        }
      });
      socket.on("error", () => {});
      socket.on("close", (code) => {
        if (socket !== conn.ws) return;
        clearInterval(conn.pinger);
        conn.ws = null;
        conn.names = [];
        if (stopped || relays.get(link.origin) !== conn) return;
        if (replaced || code === P.CODES.replaced) {
          if (!replaced) set("failed", REPLACED, "replaced");
          return onChange();
        }
        if (code === P.CODES.unauthorized) { refused = true; set("failed", "The relay refused the access key. Copy its link again.", "unauthorized"); }
        else if (!refused) set("connecting", "The relay cannot be reached. Trying again.", "unreachable");
        onChange();
        const wait = refused ? REFUSED_RETRY_MS : RETRY_MS[Math.min(conn.retry++, RETRY_MS.length - 1)];
        conn.timer = setTimeout(conn.connect, wait);
        conn.timer.unref?.();
      });
    };
    conn.stop = () => {
      clearTimeout(conn.timer); clearInterval(conn.pinger);
      const socket = conn.ws;
      conn.ws = null;
      conn.names = [];
      socket?.close(1000);
      for (const tunnel of conn.tunnels) {
        tunnel.stream?.destroy();
        if (tunnel.socket.readyState < 2) tunnel.socket.terminate();
      }
      conn.tunnels.clear();
    };
    return conn;
  }

  /** A browser's connection: TLS ends here when the relay says it is encrypted, else it is a certificate check. */
  function accept(conn, token, encrypted, from) {
    const socket = new WebSocketImpl(`${conn.link.origin.replace(/^http/, "ws")}/v1/hosts/${identity().id}/accept/${token}`, { perMessageDeflate: false, maxPayload: P.MAX_MESSAGE, handshakeTimeout: 10_000, ...connectOptions });
    socket.on("error", () => {});
    // Track the data channel before the handshake, independently of the control socket.
    const tunnel = { socket, stream: null };
    conn.tunnels.add(tunnel);
    socket.once("close", () => conn.tunnels.delete(tunnel));
    socket.once("open", () => {
      if (!conn.tunnels.has(tunnel)) return socket.terminate();
      const stream = tunnel.stream = P.socketStream(socket, "0.0.0.0");
      stream.on("error", () => stream.destroy());
      if (!encrypted) return checks.emit("connection", stream);
      // Without a name (no SNI) it gets this relay's.
      const fallback = contextFor(relayName(conn.link.origin)) ?? (saved.domain && contextFor(saved.domain));
      if (!fallback) return stream.destroy();
      // Asked, not required: without one a device gets only the link to fetch its certificate.
      const secure = new tls.TLSSocket(stream, { isServer: true, secureContext: fallback, requestCert: true, rejectUnauthorized: false, ALPNProtocols: ["http/1.1"],
        SNICallback: (name, done) => done(null, (isOwnHost(name) && contextFor(String(name).toLowerCase())) || fallback) });
      tunnel.stream = secure;
      // What the hub's server asks of it: the browser's address as the relay saw it, never this machine's. A loopback
      // address would be trusted as a local proxy, so the relay cannot claim one.
      const address = net.isIP(from) && !/^(127\.|::1$|::ffff:127\.)/.test(from) ? from : "0.0.0.0";
      secure.relayed = true;
      Object.defineProperty(secure, "remoteAddress", { get: () => address });
      Object.defineProperty(secure, "remotePort", { get: () => 0 });
      secure.on("error", () => secure.destroy());
      // A browser that never finishes its handshake must not keep one of the relay's places for this hub.
      const timer = setTimeout(() => secure.destroy(), HANDSHAKE_MS);
      secure.once("close", () => clearTimeout(timer));
      secure.once("secure", () => { clearTimeout(timer); serve(secure); });
    });
  }

  /** Names a certificate is wanted for: each relay's once it is signed in there, and the own one once a relay took it. */
  function wanted() {
    const names = [];
    for (const conn of relays.values()) {
      if (conn.state === "ready") names.push(relayName(conn.link.origin));
    }
    if (saved.domain && [...relays.values()].some((conn) => conn.names.includes(saved.domain))) names.push(saved.domain);
    return names;
  }
  /** Asks for the certificates that are missing or running out, one name at a time each. */
  function certificates() {
    clearTimeout(certTimer);
    certTimer = setTimeout(certificates, CHECK_MS);
    certTimer.unref?.();
    for (const name of wanted()) {
      if (issuing.has(name) || !acme.needsRenewal(saved.certificates[name], name)) continue;
      issuing.set(name, (async () => {
        try {
          saved.account ??= await acme.newAccountKey();
          const fresh = await issue({ name, accountKey: saved.account, staging, challenges });
          if (!acme.isFor(fresh.cert, name)) throw new Error(`the certificate is not for ${name}`);
          tls.createSecureContext({ key: fresh.key, cert: fresh.cert });
          saved.certificates[name] = fresh;
          save();
          certificateProblems.delete(name);
        } catch (error) {
          log.warn(`[pi-web hub] the certificate for ${name} could not be had: ${error.message}`);
          certificateProblems.set(name, "No certificate yet. Check that the relay answers on port 80, and for a name of your own that its DNS points at the relays.");
          const retry = setTimeout(certificates, CERTIFICATE_RETRY_MS);
          retry.unref?.();
        } finally {
          issuing.delete(name);
          onChange();
        }
      })());
    }
  }

  function isOwnHost(host) {
    const name = String(host ?? "").toLowerCase().replace(/:\d+$/, "");
    if (!name) return false;
    if (saved.domain && name === saved.domain) return true;
    return saved.links.some((link) => relayName(link.origin) === name);
  }

  function start(link) {
    const conn = relay(link);
    relays.set(link.origin, conn);
    conn.connect();
  }
  /** All of them again, as the name of its own is sent at sign-in. */
  function restartAll() {
    for (const conn of relays.values()) { conn.stop(); conn.retry = 0; conn.reason = null; conn.connect(); }
    onChange();
  }

  for (const link of saved.links) start(link);

  const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

  return {
    /** Nothing secret: the access keys and the keys stay in the file. */
    status() {
      const id = saved.links.length || saved.domain ? identity().id : null;
      const expires = (name) => usable(name) ? acme.expiresAt(saved.certificates[name].cert) : null;
      const list = [...relays.values()].map((conn) => {
        const name = relayName(conn.link.origin);
        const own = saved.domain && (conn.names.includes(saved.domain) ? { accepted: true } : conn.refused.find((no) => no.name === saved.domain));
        return { relay: conn.link.origin, state: conn.state, url: `https://${name}`, certificateExpiresAt: expires(name),
          reasonCode: conn.reasonCode ?? (usable(name) || conn.state !== "ready" ? null : certificateProblems.has(name) ? "certFailed" : "certPending"),
          reason: conn.reason ?? (usable(name) || conn.state !== "ready" ? null : certificateProblems.get(name) ?? "Waiting for its certificate."),
          domain: !own ? null : own.accepted ? { accepted: true, reason: null } : { accepted: false, reasonCode: own.reason, reason: refusalText(own.reason, saved.domain, id) } };
      });
      const domainReady = !!saved.domain && usable(saved.domain) && list.some((entry) => entry.state === "ready" && entry.domain?.accepted);
      const urls = [...(domainReady ? [`https://${saved.domain}`] : []), ...list.filter((entry) => entry.state === "ready" && entry.certificateExpiresAt).map((entry) => entry.url)];
      return {
        id, relays: list, url: urls[0] ?? null, urls,
        domain: saved.domain ? { name: saved.domain, record: { name: `_tianforge.${saved.domain}`, type: "TXT", value: `tianforge-hub=${id}` },
          certificateExpiresAt: expires(saved.domain), ready: domainReady,
          reasonCode: domainReady || !list.some(entry => entry.domain?.accepted) ? null : certificateProblems.has(saved.domain) ? "certFailed" : "certPending",
          reason: domainReady ? null : !list.some((entry) => entry.domain?.accepted) ? null : certificateProblems.get(saved.domain) ?? "Waiting for its certificate." } : null,
      };
    },
    /** Adds a relay, or gives one already there its new key. `text` is its link, `https://relay.example.com#key=tfr_...`. */
    link(text) {
      const link = P.parseLink(text);
      if (!link) throw badRequest("This is not a relay link. Print it with “tianforge-relay link” on the relay.");
      if (saved.domain && (link.hostname === saved.domain || saved.domain.endsWith(`.${link.hostname}`))) throw badRequest("The name of your own is under this relay's name. Use one of your own.");
      const index = saved.links.findIndex((entry) => entry.origin === link.origin);
      if (index < 0 && saved.links.length >= MAX_RELAYS) throw badRequest(`At most ${MAX_RELAYS} relays.`);
      relays.get(link.origin)?.stop();
      if (index >= 0) saved.links[index] = { origin: link.origin, key: link.key };
      else saved.links.push({ origin: link.origin, key: link.key });
      save();
      start({ origin: link.origin, key: link.key });
      onChange();
      return this.status();
    },
    /** Signs in to one relay again at once (all without `origin`), also after another hub took this one's place. */
    retry(origin) {
      for (const conn of relays.values()) {
        if (origin && conn.link.origin !== origin) continue;
        conn.stop(); conn.retry = 0; conn.reason = null; conn.connect();
      }
      onChange();
      return this.status();
    },
    /** Leaves one relay, or all without `origin`. */
    unlink(origin) {
      if (origin !== undefined && !relays.has(origin)) throw Object.assign(new Error("That relay is not in the list."), { status: 400 });
      for (const [key, conn] of relays) {
        if (origin !== undefined && key !== origin) continue;
        conn.stop();
        relays.delete(key);
        delete saved.certificates[relayName(key)];
      }
      saved.links = saved.links.filter((link) => origin !== undefined && link.origin !== origin);
      save();
      onChange();
      return this.status();
    },
    /** The name of its own, such as hub.example.com; null takes it away. */
    setDomain(value) {
      const name = value === null ? null : String(value ?? "").trim().toLowerCase().replace(/\.$/, "");
      if (name !== null && !DOMAIN.test(name)) throw badRequest("Give a name such as hub.example.com.");
      if (name && saved.links.some((link) => { const relayHost = new URL(link.origin).hostname.toLowerCase(); return name === relayHost || name.endsWith(`.${relayHost}`); })) {
        throw badRequest("That name is under a relay's name. Use one of your own.");
      }
      if ((saved.domain ?? null) === name) return this.status();
      if (saved.domain) delete saved.certificates[saved.domain];
      certificateProblems.delete(saved.domain);
      if (name) saved.domain = name; else delete saved.domain;
      save();
      restartAll();
      return this.status();
    },
    isOwnHost,
    close() {
      stopped = true;
      clearTimeout(certTimer);
      for (const conn of relays.values()) conn.stop();
      checks.close();
    },
  };
}

module.exports = { createRelayLink, refusalText };
