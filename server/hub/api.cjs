/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// The hub's own endpoints. The server has checked sign-in and origin before.
//   GET    /api/hub/state                      — HubState (status.cjs)
//   GET    /api/hub/events                     — the same as a stream: { type: "state", state }, first at once, then after changes
//   POST   /api/hub/machines                   — { link, name?, fingerprint?, acceptPlainHttp? }: 201 { machine }
//   PATCH  /api/hub/machines/:id               — { name?, link?, fingerprint?, acceptPlainHttp? }: { machine }
//   DELETE /api/hub/machines/:id               — { revoked }: false when the user has to revoke the hub on the machine
//   POST   /api/hub/machines/:id/retry         — { machine }
//   GET    /api/hub/machines/:id/recent        — on demand only: { sessions, unavailable }; ?project= those of one project
//   GET    /api/hub/machines/:id/certificate   — { saved, presented }: fingerprints or null
//   POST   /api/hub/machines/order             — { id, targetId, position: "before" | "after" }
//   GET    /api/hub/relay                      — { id, relays, domain, url, urls } (relay-link.cjs): never an access key
//   POST   /api/hub/relay                      — { link }: adds that relay | { retry: true | origin }: signs in again now |
//                                                { domain: "hub.example.com" | null }: the hub's name of its own
//   DELETE /api/hub/relay                      — { relay: origin }: leaves that relay | { all: true }: every one
//   GET    /api/hub/device-certs               — { devices, relayUrl }: the devices that may open the hub through the relay
//   POST   /api/hub/device-certs               — { name }: { device, password, url, expiresAt }; the file is fetched once at `url`
//   DELETE /api/hub/device-certs/:id           — { revoked }: its connections are closed too
//   POST   /api/hub/bar                        — { action: "add", machineId, projectRoot, cwd, label } | { action: "update", key, cwd }: { entry }
//                                                { action: "remove", key }: { removed } | { action: "move", key, targetKey, position }
// Errors are { error, code }. A 409 of the first two asks for something:
// `certificate_unverified` or `certificate_changed` for the `fingerprint` they
// carry, `plain_http` for `acceptPlainHttp`. It comes before the link is used,
// so the same request with the confirmation works.
const crypto = require("node:crypto");
const voicePacks = require("./voice-packs.cjs");
const auth = require("../auth.cjs");
const { recentSessions } = require("./recent.cjs");
const { readJsonBody } = require("../http-body.cjs");
const { machine: describeThisMachine } = require("../hub-link-api.cjs");
const { HubStoreError, cleanLine } = require("./store.cjs");
const { parseHubLink, inspectAddress, readCertificate, createUpstream, HubUpstreamError } = require("./upstream.cjs");

// Two paths of 4096 characters fit, whatever the script.
const MAX_BODY_BYTES = 64 * 1024;
const HEARTBEAT_MS = 15_000;
const REVOKE_TIMEOUT_MS = 5_000;
const MAX_NAME_LENGTH = 60;

const STATUS_BY_CODE = {
  catalog_conflict: 409, pairing_pending: 409, machine_not_found: 404, device_not_found: 404, device_limit: 409, relay_offline: 409,
  machine_exists: 409, machine_limit: 409, machine_busy: 409, bar_full: 409, plain_http: 409, certificate_unverified: 409, certificate_changed: 409,
  unreachable: 502, unsupported_version: 502, grant_revoked: 502,
  hub_data_unavailable: 503,
};

class HubApiError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const invalidRequest = (message) => new HubApiError("invalid_request", message);
const notFound = () => new HubStoreError("machine_not_found", "That machine is not in the hub.");
const sameFingerprint = (a, b) => typeof a === "string" && typeof b === "string" && a.toUpperCase() === b.toUpperCase();

function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

/** `ports`: machine-ports.cjs. */
function createHubApi({ store, status, ports, workflows, relay, deviceCerts }) {
  /** Addresses a link is being used for, and whether for a new machine. Requests that cannot succeed next to these must not use up their link. */
  const connecting = new Map();
  const pairingKey = crypto.randomBytes(32);

  const draftStreams = new Set();
  const pendingRecent = new WeakMap();
  const find = (id) => store.snapshot().machines.find((machine) => machine.id === id);
  const shown = (id) => { const machine = status.state().machines.find((entry) => entry.id === id); if (!machine) throw notFound(); return machine; };

  /** Tells the machine to forget this grant. Whether it has; never fails, and gives up after a few seconds. */
  async function revoke({ address, grantId, secret, fingerprint }) {
    const upstream = createUpstream({ address, grantId, secret, fingerprint });
    const timer = setTimeout(() => upstream.destroy(), REVOKE_TIMEOUT_MS);
    try {
      return (await upstream.json("DELETE", "/api/hub-link/grant")).status === 200;
    } catch (error) {
      return error.code === "grant_revoked";
    } finally {
      clearTimeout(timer);
      upstream.destroy();
    }
  }

  /** The fingerprint to save for `address`, null when its certificate needs none. Refuses one that is neither confirmed nor `known`. */
  async function checkCertificate(address, confirmed, known) {
    const { fingerprint, trusted } = await readCertificate(address);
    if (trusted) return null;
    if (sameFingerprint(fingerprint, confirmed) || sameFingerprint(fingerprint, known)) return fingerprint;
    throw Object.assign(new HubUpstreamError(known ? "certificate_changed" : "certificate_unverified"), { fingerprint });
  }

  /** Uses a link: exchanges it for a grant and calls `save(fields, machineName)`,
   * whose failure takes the grant back. `machine` is the one that gets the link, if any. */
  async function connect({ link, fingerprint, acceptPlainHttp }, machine, save) {
    const { address, token } = parseHubLink(link);
    const isNewAddress = address !== machine?.address;
    if (connecting.has(address)) throw new HubApiError("machine_busy", "This machine is being connected already.");
    store.checkAddress(address, machine ? { id: machine.id } : { adding: [...connecting.values()].filter((isNew) => isNew).length });
    const { plainHttp, trusted } = inspectAddress(address);
    const isRisky = plainHttp && !trusted;
    if (isRisky && isNewAddress && acceptPlainHttp !== true) {
      throw new HubApiError("plain_http", "This address uses plain HTTP. Everyone on the way there can read what is sent, and use the machine through it. Confirm to connect anyway.");
    }
    connecting.set(address, !machine);
    try {
      const pinned = await checkCertificate(address, fingerprint, isNewAddress ? null : machine.fingerprint);
      const { grantId, secret, machineName } = await redeem({ address, fingerprint: pinned }, token);
      const fields = { address, grantId, secret, fingerprint: pinned, plainHttpAccepted: isRisky };
      try { return save(fields, machineName); } catch (error) {
        await revoke(fields);
        throw error;
      }
    } finally { connecting.delete(address); }
  }

  async function redeem(target, token) {
    const upstream = createUpstream(target);
    try {
      const proof = token.length === 37 && token.startsWith("pair_") ? crypto.createHmac("sha256", pairingKey).update(JSON.stringify([target, token])).digest("base64url") : undefined;
      const { status: code, body } = await upstream.json("POST", "/api/hub-link/redeem", { token, hubName: describeThisMachine().machineName, proof });
      if (code === 202 && proof && typeof body?.pending === "string" && /^\d{6}$/.test(body.pending)) throw new HubApiError("pairing_pending", body.pending);
      if (code === 401) throw new HubUpstreamError("invalid_link", "This link has expired or was already used. Create a new one on the machine.");
      if (code === 421) throw new HubUpstreamError("unreachable", "The machine does not accept requests for this address. Add its name to PI_WEB_ALLOWED_HOSTS there.");
      if (code !== 200) throw new HubUpstreamError("unreachable", "The machine cannot connect a hub right now. Try again later, or check its log.");
      if (typeof body.grantId !== "string" || !body.grantId || typeof body.secret !== "string" || !body.secret) throw new HubUpstreamError("unsupported_version");
      return body;
    } finally { upstream.destroy(); }
  }

  function checkFields({ name, link, fingerprint }) {
    if (name !== undefined && !cleanLine(name, MAX_NAME_LENGTH)) throw invalidRequest("The machine needs a name.");
    if (link !== undefined && typeof link !== "string") throw invalidRequest("The link must be text.");
    if (fingerprint !== undefined && (typeof fingerprint !== "string" || !fingerprint)) throw invalidRequest("The fingerprint must be text.");
  }

  async function addMachine(body) {
    if (typeof body.link !== "string") parseHubLink(body.link);
    checkFields(body);
    const { id } = await connect(body, null, (fields, machineName) => store.addMachine({
      ...fields, name: body.name ?? (cleanLine(machineName, MAX_NAME_LENGTH) || new URL(fields.address).hostname),
    }));
    // So that the browser can open it right away.
    await ports.ready(id);
    return { machine: shown(id) };
  }

  async function changeMachine(id, body) {
    const machine = find(id);
    if (!machine) throw notFound();
    checkFields(body);
    const { name, link, fingerprint } = body;
    const named = name === undefined ? {} : { name };
    if (link !== undefined) {
      const { old, wasRefused } = await connect(body, machine, (fields) => {
        const before = { old: find(id), wasRefused: ports.upstream(id)?.refused };
        store.updateMachine(id, { ...fields, ...named });
        // The certificate confirmed just now is the old grant's too.
        if (before.old.address === fields.address) before.old.fingerprint = fields.fingerprint;
        return before;
      });
      // Nobody has the old grant any more. Asking about a refused one would only count as a failed sign-in there.
      if (!wasRefused) void revoke(old);
    } else if (fingerprint !== undefined) {
      const { fingerprint: presented } = await readCertificate(machine.address);
      if (!presented) throw invalidRequest("This machine is connected over plain HTTP and has no certificate.");
      if (!sameFingerprint(presented, fingerprint)) throw Object.assign(new HubUpstreamError("certificate_changed"), { fingerprint: presented });
      // It may have got another address meanwhile, where this certificate says nothing.
      if (find(id)?.address !== machine.address) throw find(id) ? new HubApiError("machine_busy", "This machine is being changed already. Try again.") : notFound();
      store.updateMachine(id, { fingerprint: presented, ...named });
    } else if (name !== undefined) store.updateMachine(id, named);
    else throw invalidRequest("There is nothing to change.");
    return { machine: shown(id) };
  }

  async function removeMachine(id) {
    const machine = find(id);
    if (!machine) throw notFound();
    // First, so that it is gone here whatever the machine does.
    store.removeMachine(id);
    return { revoked: await revoke(machine) };
  }

  async function retry(id) {
    if (!find(id)) throw notFound();
    await ports.retry(id);
    status.retry(id);
    return { machine: shown(id) };
  }

  async function certificate(id) {
    const machine = find(id);
    if (!machine) throw notFound();
    const { fingerprint } = await readCertificate(machine.address);
    return { saved: machine.fingerprint, presented: fingerprint };
  }

  function orderMachines({ id, targetId, position }) {
    if (typeof id !== "string" || typeof targetId !== "string") throw invalidRequest("Two machines are needed.");
    store.moveMachine(id, targetId, position);
    return { ok: true };
  }

  function changeBar({ action, key, targetKey, position, cwd, ...entry }) {
    if (action === "add") return { entry: store.addBar({ ...entry, cwd }) };
    if (typeof key !== "string") throw invalidRequest("Unknown action, or no project given.");
    if (action === "update") return { entry: store.updateBar(key, { cwd }) };
    if (action === "remove") return { removed: store.removeBar(key) };
    if (action !== "move" || typeof targetKey !== "string") throw invalidRequest("Unknown action, or no project given.");
    store.moveBar(key, targetKey, position);
    return { ok: true };
  }

  /** While the browser is slow, only the latest state waits for it. */
  function streamEvents(req, res) {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
    let isWaiting = false;
    let latest = null;
    let unsubscribe = () => {};
    // Nothing may be written once the stream has ended, and `close` can take a while with a browser that does not read.
    const invalidated = new Set();
    const invalidate = (event = "drafts") => {
      if (isWaiting) { invalidated.add(event); return; }
      invalidated.delete(event);
      isWaiting = !res.write("event: " + event + "\ndata: {}\n\n");
    };
    draftStreams.add(invalidate);
    const stop = () => { draftStreams.delete(invalidate); clearInterval(heartbeat); unsubscribe(); leave(); latest = null; };
    const leave = status.viewerJoined();
    const heartbeat = setInterval(() => {
      // The sign-in may have expired since.
      if (!auth.getSessionFromRequest(req)) { stop(); res.destroy(); }
      else if (!isWaiting) isWaiting = !res.write("event: heartbeat\ndata: {}\n\n");
    }, HEARTBEAT_MS);
    res.on("error", stop).once("close", stop);
    const push = (state) => {
      if (isWaiting) latest = state;
      else isWaiting = !res.write(`data: ${JSON.stringify({ type: "state", state })}\n\n`);
    };
    res.on("drain", () => {
      isWaiting = false;
      const state = latest;
      latest = null;
      if (state) push(state);
      for (const event of [...invalidated]) invalidate(event);
    });
    push(status.state());
    unsubscribe = status.subscribe(push);
  }

  async function readFields(req) {
    let body;
    try { body = await readJsonBody(req, MAX_BODY_BYTES); } catch { throw invalidRequest("The request cannot be read."); }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw invalidRequest("The request must be an object.");
    return body;
  }

  /** What a path answers to: method to `(req) => body`, or null for an unknown path. */
  const positions = require("./device-positions.cjs").createPositions();
  function routesOf(pathname) {
    if (workflows && pathname === "/api/hub/workflow") return {
      GET: () => { try { return workflows.view(); } catch { throw invalidRequest("Workflow storage unavailable"); } },
      POST: async req => {
        let body;
        try { body = await readJsonBody(req, 320 * 1024); } catch { throw invalidRequest("Invalid workflow request"); }
        if (!body || typeof body !== "object") throw invalidRequest("Invalid workflow request");
        try { return workflows.action(body); } catch (error) { throw invalidRequest(error.message); }
      },
    };
    if (pathname === "/api/hub/positions") return { POST: async req => {
      const body = await readFields(req);
      if (!find(body.machineId)) throw notFound();
      const result = positions(body.machineId, body, req.headers["user-agent"]);
      if (!result) throw invalidRequest("Invalid device position");
      return result;
    } };
    const machine = /^\/api\/hub\/machines\/([\w-]{1,100})(?:\/(retry|certificate|recent))?$/.exec(pathname);
    if (pathname === "/api/hub/voice-packs") return { GET: () => voicePacks.scan() };
    const clip = /^\/api\/hub\/voice-packs\/([a-f0-9]{64})$/.exec(pathname);
    if (clip) return { GET: () => voicePacks.scan(undefined, clip[1]) };
    if (pathname === "/api/hub/state") return { GET: () => status.state() };
    if (pathname === "/api/hub/machines") return { POST: async (req) => addMachine(await readFields(req)) };
    if (pathname === "/api/hub/machines/order") return { POST: async (req) => orderMachines(await readFields(req)) };
    if (pathname === "/api/hub/unread") return { POST: async req => {
      const { machineId, key, mark } = await readFields(req);
      if (!find(machineId)) throw notFound();
      const saved = store.review(machineId, "unread");
      const list = JSON.parse(saved.value || "[]");
      if (key === undefined) return list;
      if (typeof key !== "string" || !key || key.length > 1024 || typeof mark !== "boolean") throw invalidRequest("Invalid unread mark.");
      const next = list.filter(id => id !== key);
      if (mark) next.unshift(key);
      const result = store.review(machineId, "unread", saved.revision, JSON.stringify(next.slice(0, 200)));
      return JSON.parse(result.value);
    } };
    if (pathname === "/api/hub/reviews") return { POST: async req => {
      const { machineId, key, base, value } = await readFields(req);
      if (!find(machineId)) throw notFound();
      if (typeof key !== "string" || !/^review-v1:.{1,1024}$/.test(key) ||
          (value !== undefined && (typeof value !== "string" || typeof base !== "string" || base.length > 64))) {
        throw invalidRequest("Invalid review.");
      }
      return store.review(machineId, key, base, value);
    } };
    if (pathname === "/api/hub/reading") return { POST: async req => {
      const { machineId, key, value, base } = await readFields(req);
      if (!find(machineId)) throw notFound();
      if (typeof key !== "string" || !/^(pi|codex|claude):.{1,512}$/.test(key) ||
          (value !== undefined && (typeof value !== "string" || !value || value.length > 512 ||
            typeof base !== "string" || base.length > 64))) throw invalidRequest("Invalid reading position.");
      return store.reading(machineId, key, base, value);
    } };
    if (pathname === "/api/hub/quick-replies") return {
      GET: () => store.quickReplies(),
      POST: async req => {
        const {base, items} = await readFields(req);
        if (!Array.isArray(items)) throw invalidRequest("Expected a reply list.");
        const result = store.quickReplies(base, items);
        if (!result.conflict && result.revision !== base)
          for (const notify of draftStreams) notify("quick-replies");
        return result;
      },
    };
    if (pathname === "/api/hub/drafts") return { POST: async req => {
      const { machineId, key, base, value, known, stats } = await readFields(req);
      if (!find(machineId)) throw notFound();
      if (stats === true) return store.draftStats(machineId);
      if (typeof key !== "string" || !key || key.length > 1024 ||
          (value !== undefined && (typeof value !== "string" || typeof base !== "string"))) {
        throw invalidRequest("Invalid draft.");
      }
      const result = store.draft(machineId, key, base, value, known);
      if (value !== undefined && !result.conflict && result.revision !== base) {
        for (const notify of draftStreams) notify();
      }
      return result;
    } };
    const checked = (run) => { try { return run(); } catch (error) { if (error.status === 400) throw invalidRequest(error.message); throw error; } };
    if (relay && pathname === "/api/hub/relay") return {
      GET: () => relay.status(),
      POST: async (req) => {
        const { link, retry, domain } = await readFields(req);
        if (retry === true || (typeof retry === "string" && retry.length <= 2048)) return relay.retry(retry === true ? undefined : retry);
        if (domain === null || typeof domain === "string") return checked(() => relay.setDomain(typeof domain === "string" && domain.length > 256 ? "-" : domain));
        if (typeof link !== "string" || link.length > 2048) throw invalidRequest("Paste the relay's link.");
        return checked(() => relay.link(link));
      },
      DELETE: async (req) => {
        const { relay: origin, all } = await readFields(req);
        if (all === true && origin === undefined) return relay.unlink();
        if (all === true || typeof origin !== "string" || !origin.trim() || origin.length > 2048) throw invalidRequest("Say which relay to leave.");
        return checked(() => relay.unlink(origin));
      },
    };
    const relayUrl = () => relay?.status().url ?? null;
    const certified = (run) => { try { return run(); } catch (error) { if (error.status === 400 || error.status === 409 || error.status === 404) throw new HubApiError(error.status === 404 ? "device_not_found" : error.status === 409 ? "device_limit" : "invalid_request", error.message); throw error; } };
    if (deviceCerts && pathname === "/api/hub/device-certs") return {
      GET: () => ({ devices: deviceCerts.list(), relayUrl: relayUrl() }),
      POST: async (req) => {
        const { name } = await readFields(req);
        const offline = () => new HubApiError("relay_offline", "A connected relay is required to install a device.");
        if (!relayUrl()) throw offline();
        let added;
        try { added = await deviceCerts.add(name); } catch (error) { return certified(() => { throw error; }); }
        const base = relayUrl();
        if (!base) {
          deviceCerts.revoke(added.device.id);
          throw offline();
        }
        return { device: added.device, password: added.password, expiresAt: added.expiresAt, url: `${base}/device-cert/${added.token}` };
      },
    };
    const deviceCert = deviceCerts && /^\/api\/hub\/device-certs\/([0-9a-f]{1,64})$/.exec(pathname);
    if (deviceCert) return { DELETE: () => certified(() => deviceCerts.revoke(deviceCert[1])) };
    if (pathname === "/api/hub/catalog") return { POST: async req => store.changeCatalog(await readFields(req)) };
    if (pathname === "/api/hub/bar") return { POST: async (req) => changeBar(await readFields(req)) };
    if (!machine) return null;
    const [, id, action] = machine;
    if (action === "recent") return { GET: async (req) => {
      const upstream = ports.upstream(id);
      if (!upstream) throw notFound();
      const project = new URL(req.url, "http://hub").searchParams.get("project");
      if (project) {
        if (project.length > 4096) throw notFound();
        return recentSessions(upstream, project);
      }
      // Coalesce simultaneous opens, but let a later refresh fetch fresh data.
      if (!pendingRecent.has(upstream)) {
        pendingRecent.set(upstream, recentSessions(upstream).finally(() => pendingRecent.delete(upstream)));
      }
      const result = await pendingRecent.get(upstream);
      if (ports.upstream(id) !== upstream) throw notFound();
      return result;
    } };
    if (action === "retry") return { POST: () => retry(id) };
    if (action === "certificate") return { GET: () => certificate(id) };
    return { PATCH: async (req) => changeMachine(id, await readFields(req)), DELETE: () => removeMachine(id) };
  }

  function sendError(res, error) {
    if (!(error instanceof HubApiError) && !(error instanceof HubStoreError) && !(error instanceof HubUpstreamError)) throw error;
    const { code, fingerprint } = error;
    if (code !== "hub_data_unavailable") return send(res, STATUS_BY_CODE[code] ?? 400, { error: error.message, code, ...(fingerprint && { fingerprint }) });
    // Its message names the file.
    console.error(`[pi-web hub] ${error.message}`);
    return send(res, 503, { error: "The hub could not save its data. Check its log, then try again.", code });
  }

  return {
    isPath: (pathname) => pathname === "/api/hub/events" || routesOf(pathname) !== null,

    async handle(req, res, pathname) {
      const isStream = pathname === "/api/hub/events";
      const route = isStream ? req.method === "GET" && streamEvents : routesOf(pathname)[req.method];
      if (!route) return send(res, 405, { error: "method not allowed" });
      if (isStream) return streamEvents(req, res);
      let body;
      try { body = await route(req); } catch (error) { return sendError(res, error); }
      if (pathname.startsWith("/api/hub/voice-packs/")) {
        if (!body) return send(res, 404, { error: "Voice clip unavailable" });
        res.writeHead(200, { "Content-Type": "audio/wav", "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff" });
        return res.end(body);
      }
      return send(res, req.method === "POST" && pathname === "/api/hub/machines" ? 201 : 200, body);
    },
  };
}

module.exports = { createHubApi };
