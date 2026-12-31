/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

/**
 * The combined status of all machines, for every browser of the hub: one status
 * stream per machine (lib/hub-status.ts on the machine), whoever watches, and
 * the Git counts of the bottom bar's projects while a browser is open.
 *
 * `connection`:
 * - online: a summary has arrived on the open connection. Only then are the run
 *   states and counts current.
 * - connecting: the outcome is not known yet, or the machine is connected and has
 *   not sent a summary. It must not be shown as idle.
 * - offline: `code` and `reason` say why. It stays so through the automatic
 *   retries. The last projects are kept, with the states they had.
 *
 * A machine's `link` is one attempt or connection. Everything asynchronous checks
 * that its link (or Git check) is still the machine's, so nothing late is applied.
 */
const { CONNECTION_FIELDS, HubUpstreamError, upstreamError } = require("./upstream.cjs");

const STATUS_PATH = "/api/hub-link/status";
const PROTOCOL = 1;
const COALESCE_MS = 100;
const MAX_RETRY_MS = 30_000;
/** The machine's heartbeat, with which it also checks the hub's session. */
const HEARTBEAT_MS = 30_000;
// Well above the heartbeat: with Next the headers only come with the first bytes of the stream.
const ANSWER_TIMEOUT_MS = 50_000;
const SILENT_MS = 75_000;
const GIT_INTERVAL_MS = 60_000;
// Same as GIT_OVERVIEW_MAX_PROJECTS in lib/git-overview-summary.ts, which a CJS file cannot import.
const GIT_BATCH = 30;
// The machine sends no larger frame (lib/bounded-sse.ts).
const MAX_FRAME_LENGTH = 1024 * 1024;
const MAX_PROJECTS = 1000;
const MAX_PATH_LENGTH = 4096;
const MAX_LABEL_LENGTH = 200;
const MAX_BOTS = 100;
const MAX_COUNT = 1_000_000;
const PROJECT_STATES = ["approval", "failed", "working", "completed", "idle"];

const REASONS = {
  lost: "The connection to the machine was lost. Check that it is on and pi-web is running there.",
  noStatus: "The machine cannot report its status right now. Check the pi-web log there.",
  version: "The versions of pi-web on the machine and on this hub do not work together. Update both, then try again.",
};
const portReason = (port) => `Port ${port} on the hub is used by another program. Stop that program, then try again.`;

const isCount = (value) => Number.isInteger(value) && value >= 0 && value <= MAX_COUNT;
const isPath = (value) => typeof value === "string" && value.length > 0 && value.length <= MAX_PATH_LENGTH;

/** What the hub keeps of a machine's summary, or null when it is not one. Projects that do not fit are left out. */
function readSummary(value) {
  if (!Array.isArray(value.projects) || !isCount(value.other?.working) || !isCount(value.other?.approval)) return null;
  const projects = new Map();
  for (const project of value.projects) {
    if (projects.size >= MAX_PROJECTS) break;
    if (!project || typeof project !== "object" || !isPath(project.projectRoot) || !isPath(project.cwd) || typeof project.label !== "string") continue;
    const { projectRoot, cwd, label, state, working, approval, failed } = project;
    if (!PROJECT_STATES.includes(state) || ![working, approval, failed].every(isCount) || projects.has(projectRoot)) continue;
    projects.set(projectRoot, { projectRoot, cwd, label: label.slice(0, MAX_LABEL_LENGTH), state, working, approval, failed });
  }
  const list = [...projects.values()];
  const total = (field) => list.reduce((sum, project) => sum + project[field], value.other[field]);
  const bots = (Array.isArray(value.bots) ? value.bots : []).slice(0, MAX_BOTS)
    .filter((bot) => bot && isPath(bot.projectRoot) && typeof bot.label === "string" && typeof bot.text === "string" && PROJECT_STATES.includes(bot.state))
    .map(({ projectRoot, label, avatar, state, text, pinned, group, parts }) => ({ projectRoot,
      ...(Array.isArray(parts) && parts.length && parts.length<=8 && parts.every(p=>Array.isArray(p) && p.length===2 && typeof p[0]==="string" && /^[a-zA-Z]{1,24}$/.test(p[0]) && Number.isSafeInteger(p[1]) && p[1]>=0) && {parts}),
       ...(pinned===true && {pinned:true}), ...(typeof group==="string" && group && {group:group.slice(0,48)}), label: label.slice(0, MAX_LABEL_LENGTH), state, text: text.slice(0, MAX_LABEL_LENGTH),
      ...(typeof avatar?.text === "string" && /^#[0-9a-f]{6}$/i.test(avatar.color) && { avatar: { text: [...avatar.text].slice(0, 2).join(""), color: avatar.color } }) }));
  return { projects: list, working: total("working"), approval: total("approval"), ...(bots.length > 0 && { bots }) };
}

/** A POST that changes nothing on the machine, so unlike others it is repeated after an expired session. */
async function ask(upstream, path, body) {
  const answer = await upstream.json("POST", path, body);
  return answer.status === 401 ? upstream.json("POST", path, body) : answer;
}

/**
 * `upstreamFor(machine)` returns the upstream (upstream.cjs) for this store
 * record, creating it when needed. It is called for every attempt, also from
 * within a store change. Its owner destroys it, never this module.
 * `onMessage(id, message)` gets what a machine's stream carries besides summaries,
 * and `{ type: "opened" }` when a new stream has brought its first one.
 */
function createHubStatus({ store, unified = false, onMessage = () => {}, upstreamFor, now = Date.now, timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(id) } }) {
  /** By id: `record` from the store, `connection`, `code`, `reason`, the last summary, `failures` in a row, `link`, `retryTimer`, `git` check and `gitAt`. */
  const machines = new Map();
  const portsInUse = new Set();
  /** Uncommitted files by bar entry key. */
  const changedFiles = new Map();
  const listeners = new Set();
  let order = [];
  let bar = [];
  let viewers = 0;
  let gitTimer = null;
  let deliverTimer = null;
  let stopped = false;

  let catalogSnapshot;
  function state() {
    return {
      ...(unified && order.length > 0 && { catalog: catalogSnapshot, sharedDrafts: true }),
      machines: order.map((id) => {
        const m = machines.get(id);
        const { record, connection, code, reason, summary } = m;
        const shown = portsInUse.has(id) ? { connection: "offline", reason: portReason(record.port), code: "port_in_use" } : { connection, reason, code };
        return {
          id, name: record.name, address: record.address, port: record.port, ...shown,
          ...(unified && m.lastHeartbeat && { lastHeartbeat: m.lastHeartbeat }),
          ...(unified && m.runtime && connection === "online" && { piRuntime: m.runtime }),
          ...(unified && m.incident && { incident: { ...m.incident } }),
          ...(unified && machines.get(id).unread !== undefined && { unread: machines.get(id).unread }),
          ...(unified && summary.version && { version: summary.version }),
          ...(unified && { catalogSync: machines.get(id).catalogSync ?? { state: "pending" } }),
          working: summary.working, approval: summary.approval, projects: summary.projects.map((project) => ({ ...project })),
          ...(summary.bots && { bots: summary.bots }),
        };
      }),
      bar: bar.map((entry) => ({ ...entry, changedFiles: changedFiles.get(entry.key) ?? 0 })),
    };
  }

  function changed() {
    if (stopped || deliverTimer || !listeners.size) return;
    deliverTimer = timers.set(deliver, COALESCE_MS);
  }

  function deliver() {
    deliverTimer = null;
    const current = state();
    const serialized = JSON.stringify(current);
    for (const entry of [...listeners]) {
      // Compared per listener: one that joined during a short change has to hear of its end.
      if (!listeners.has(entry) || entry.known === serialized) continue;
      entry.known = serialized;
      try { entry.listener(current); } catch { /* a listener must not break the others */ }
    }
  }

  // Connections

  function closeLink(m) {
    const { link } = m;
    m.link = null;
    m.git = null;
    timers.clear(m.retryTimer);
    m.retryTimer = null;
    if (!link) return;
    timers.clear(link.timer);
    if (link.catalogTimer) timers.clear(link.catalogTimer);
    link.req?.destroy();
  }

  /** Whether the open connection was a good one: only its loss starts the waiting time over. */
  const lasted = (link) => Boolean(link?.live) && now() - link.openedAt >= HEARTBEAT_MS;

  function fail(m, error) {
    if (lasted(m.link)) m.failures = 0;
    closeLink(m);
    const { code, message } = upstreamError(error);
    if (!m.incident || m.incident.until) {
      m.incident = { since: now(), retries: 0, reason: message };
      console.warn("[hub] status interrupted", m.record.id, code, message);
    }
    Object.assign(m, { connection: "offline", code, reason: message });
    // Each attempt with a refused grant counts as a failed sign-in on the machine.
    if (code !== "grant_revoked") {
      m.retryTimer = timers.set(() => { void connect(m); }, Math.min(1000 * 2 ** m.failures, MAX_RETRY_MS));
      m.failures += 1;
    }
    changed();
  }

  /** Connects now, as if for the first time. */
  function restart(m) {
    closeLink(m);
    Object.assign(m, { connection: "connecting", code: null, reason: null, failures: 0 });
    void connect(m);
    changed();
  }

  async function connect(m) {
    const link = m.link = { req: null, timer: null, openedAt: 0, heardAt: 0, buffer: "", live: false };
    m.retryTimer = null;
    if (m.incident && !m.incident.until) m.incident.retries++;
    try {
      const upstream = upstreamFor({ ...m.record });
      for (let attempt = 0; ; attempt += 1) {
        const token = await upstream.sessionToken();
        if (m.link !== link) return;
        const res = await request(m, link, upstream, token);
        if (m.link !== link) return;
        if (res.statusCode === 200) return follow(m, link, res);
        res.destroy();
        if (res.statusCode === 404) throw new HubUpstreamError("unsupported_version");
        if (res.statusCode !== 401 || attempt > 0) throw new HubUpstreamError("unreachable", REASONS.noStatus);
        // The session has expired, or the machine restarted.
        upstream.invalidateSession(token);
      }
    } catch (error) {
      if (m.link === link) fail(m, error);
    }
  }

  function request(m, link, upstream, token) {
    return new Promise((resolve, reject) => {
      const req = link.req = upstream.request({ path: STATUS_PATH, headers: { accept: "text/event-stream" }, token });
      link.timer = timers.set(() => fail(m, new HubUpstreamError("unreachable", "The status request timed out. The service may be busy or the network interrupted.")), ANSWER_TIMEOUT_MS);
      // Both stay for the whole connection: an error nobody listens to would end the hub.
      req.on("error", reject);
      req.on("response", (res) => {
        res.on("error", () => {});
        timers.clear(link.timer);
        resolve(res);
      });
      req.end();
    });
  }

  function follow(m, link, res) {
    m.runtime = undefined;
    link.openedAt = link.heardAt = now();
    Object.assign(m, { connection: "connecting", code: null, reason: null });
    changed();
    const lost = () => new HubUpstreamError("unreachable", REASONS.lost);
    // Without this, a machine that vanished would stay online.
    const watch = () => {
      const left = link.heardAt + SILENT_MS - now();
      if (left <= 0) fail(m, new HubUpstreamError("unreachable", "No heartbeat for 75 seconds. The service may be busy or the network interrupted.")); else link.timer = timers.set(watch, left);
    };
    watch();
    res.setEncoding("utf8");
    res.on("data", (chunk) => {
      if (m.link !== link) return;
      link.heardAt = now();
      if (m.unsaved) syncBar(m);
      link.buffer += chunk;
      for (let end; m.link === link && (end = link.buffer.indexOf("\n\n")) >= 0;) {
        const frame = link.buffer.slice(0, end);
        link.buffer = link.buffer.slice(end + 2);
        receive(m, link, frame);
      }
      if (m.link === link && link.buffer.length > MAX_FRAME_LENGTH) fail(m, lost());
    });
    // The machine ends the stream in order when the session has expired. That is
    // no outage, but only a stream that lasted may be reopened without a pause.
    res.on("end", () => { if (m.link === link) reopen(m, lost()); });
    res.on("close", () => { if (m.link === link) fail(m, lost()); });
  }

  /** A new stream at once after one that lasted, otherwise a failure. */
  function reopen(m, error) {
    if (lasted(m.link)) restart(m); else fail(m, error);
  }

  function receive(m, link, frame) {
    const data = frame.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("\n");
    if (!data && !frame.startsWith(":")) return;
    if (frame.startsWith(":")) {
      m.lastHeartbeat = now();
      if (unified) changed();
    }
    if (!data) return;
    let value;
    try { value = JSON.parse(data); } catch { value = { type: "summary" }; /* one that cannot be used */ }
    // The machine had a summary it could not send; a new stream starts with one.
    if (value?.type === "summary_refresh") return reopen(m, new HubUpstreamError("unreachable", REASONS.noStatus));
    if (value?.type === "bot_call") return void onMessage(m.record.id, value);
    if (value?.type === "pi_runtime" && ["ready","idle","busy","exited"].includes(value.state)) {
      m.runtime = value.state;
      m.lastHeartbeat = now();
      if (unified) changed();
      return;
    }
    if (value?.type !== "summary") return;
    const summary = value.protocol === PROTOCOL ? readSummary(value) : null;
    // Going on would show the previous one as current.
    if (!summary) return fail(m, new HubUpstreamError("unsupported_version", REASONS.version));
    if (typeof value.version === "string" && /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?$/.test(value.version) && value.version.length <= 64) {
      summary.version = value.version;
    }
    m.lastHeartbeat = now();
    if (m.incident && !m.incident.until) {
      m.incident.until = now();
      console.info("[hub] status restored", m.record.id, now() - m.incident.since, "ms", m.incident.retries, "retries");
    }
    Object.assign(m, { summary, connection: "online", code: null, reason: null });
    const first = !link.live;
    link.live = true;
    if (first && now() - m.gitAt >= GIT_INTERVAL_MS) void checkGit(m);
    changed();
    if (first) onMessage(m.record.id, { type: "opened" });
    // Last, since it runs the store's listeners.
    const previous = m.inventory;
    // Activity, approval counts and heartbeat changes do not edit the directory.
    const same = previous && previous.length === summary.projects.length && summary.projects.every((p, i) =>
      previous[i].projectRoot === p.projectRoot && previous[i].label === p.label && previous[i].cwd === p.cwd);
    if (!same || first) {
      m.inventory = summary.projects;
      syncBar(m);
      if (unified) syncCatalog(m, link);
    }
  }

  // Import the original node metadata once. Subsequent node summaries only
  // update inventory. Group edits are owned exclusively by the Hub.
  function syncCatalog(m, link) {
    if (stopped || !link?.live || link !== m.link) return;
    const { id } = m.record;
    if (link.catalogTimer) timers.clear(link.catalogTimer);
    link.catalogTimer = null;
    const report = (state, reason) => {
      const lastSuccess = state === "ready" ? now() : m.catalogSync?.lastSuccess;
      m.catalogSync = { state, reason, lastSuccess };
      changed();
    };
    const retry = reason => {
      report("failed", reason);
      if (!link.catalogTimer) link.catalogTimer = timers.set(() => syncCatalog(m, link), HEARTBEAT_MS);
    };
    let current;
    try { current = store.syncProjects(id, m.summary.projects); }
    catch { retry("save"); return; }
    if (current.imported.includes(id) && current.starred.includes(id)) return report("ready");
    if (link.importing) return;
    link.importing = true;
    report("pending");
    const load = async (path, field) => {
      try {
        const result = await upstreamFor(m.record).json("GET", path);
        const list = result.body?.[field];
        return result.status === 200 && Array.isArray(list) ? list : undefined;
      } catch { return undefined; }
    };
    void Promise.all([
      current.imported.includes(id) ? undefined : load("/api/project-groups", "groups"),
      current.starred.includes(id) ? undefined : load("/api/favorites/projects", "projects"),
    ]).then(([groups, favorites]) => {
      if (m.link !== link || machines.get(id) !== m || stopped) return;
      try {
        const result = store.syncProjects(id, null, groups, favorites);
        if (!result.imported.includes(id)) retry("groups");
        else if (!result.starred.includes(id)) retry("favorites");
        else if (!link.catalogTimer) report("ready");
      } catch { retry("save"); }
    }).finally(() => { link.importing = false; });
  }

  /** Bar entries take the names the machine uses, and keep their folders. A failed save is repeated with the next heartbeat. */
  function syncBar(m) {
    m.unsaved = false;
    try { store.syncBar(m.record.id, m.summary.projects); } catch { m.unsaved = true; }
  }

  // Git counts

  const canCheckGit = (m) => viewers > 0 && Boolean(m.link?.live);

  /** Counts the machine's bar projects. During a check, another one follows it. */
  async function checkGit(m) {
    if (!canCheckGit(m)) return;
    if (m.git) { m.git.again = true; return; }
    const check = m.git = { again: true };
    const current = () => m.git === check && canCheckGit(m);
    while (check.again && current()) {
      check.again = false;
      try {
        await readGit(m, current);
        if (current() && !check.again) m.gitAt = now();
      } catch { /* the counts stay until the next check */ }
    }
    if (m.git === check) m.git = null;
  }

  async function readGit(m, current) {
    const upstream = upstreamFor({ ...m.record });
    const entries = bar.filter((entry) => entry.machineId === m.record.id);
    for (let offset = 0; offset < entries.length; offset += GIT_BATCH) {
      const batch = entries.slice(offset, offset + GIT_BATCH);
      const validation = await ask(upstream, "/api/cwd/validate", { cwds: batch.map((entry) => entry.cwd) });
      if (!current()) return;
      const granted = validation.body?.granted;
      if (validation.status !== 200 || !Array.isArray(granted)) throw new Error("no answer");
      const asked = batch.filter((entry) => granted.includes(entry.cwd));
      if (!asked.length) continue;
      // As the project rail: overlapping reads are shared, a subfolder counts its own files.
      const overview = await ask(upstream, "/api/git/overview?coalesce=rail", { cwds: asked.map((entry) => entry.cwd) });
      if (!current()) return;
      const repositories = overview.body?.repositories;
      if (overview.status !== 200 || !Array.isArray(repositories)) throw new Error("no answer");
      asked.forEach(({ key, cwd }, index) => {
        const { isGitRepository, changed: tracked, untracked, error } = repositories[index] ?? {};
        if (typeof isGitRepository !== "boolean" || error || !isCount(tracked) || !isCount(untracked)) return;
        // It may have been removed, or point to another folder, by now.
        if (bar.some((entry) => entry.key === key && entry.cwd === cwd)) changedFiles.set(key, isGitRepository ? tracked + untracked : 0);
      });
      changed();
    }
  }

  function armGit() {
    gitTimer = timers.set(() => {
      armGit();
      for (const m of machines.values()) if (!m.git) void checkGit(m);
    }, GIT_INTERVAL_MS);
  }

  // The store

  /** Follows the store. Never writes to it, so it cannot run in circles. */
  function sync() {
    const snapshot = store.snapshot();
    if (unified) catalogSnapshot = store.catalog();
    const before = bar;
    order = snapshot.machines.map((record) => record.id);
    bar = snapshot.bar;
    for (const [id, m] of machines) {
      if (order.includes(id)) continue;
      machines.delete(id);
      closeLink(m);
    }
    for (const id of portsInUse) if (!order.includes(id)) portsInUse.delete(id);
    const reconnect = [];
    for (const record of snapshot.machines) {
      const m = machines.get(record.id);
      if (!m || CONNECTION_FIELDS.some((field) => m.record[field] !== record[field])) reconnect.push(record.id);
      // Another address can be another computer, with other files.
      if (m && m.record.address !== record.address) for (const entry of bar) if (entry.machineId === record.id) changedFiles.delete(entry.key);
      if (m && m.record.address !== record.address) {
        delete m.incident;
        delete m.lastHeartbeat;
        delete m.runtime;
      }
      if (m) m.record = record;
      else machines.set(record.id, { record, summary: { projects: [], working: 0, approval: 0 }, link: null, retryTimer: null, git: null, gitAt: -Infinity, unsaved: false });
    }
    for (const id of reconnect) {
      const m = machines.get(id);
      m.gitAt = -Infinity;
      restart(m);
    }

    for (const key of changedFiles.keys()) if (!bar.some((entry) => entry.key === key)) changedFiles.delete(key);
    const added = bar.filter((entry) => !before.some((other) => other.key === entry.key && other.cwd === entry.cwd));
    for (const id of new Set(added.map((entry) => entry.machineId))) {
      const m = machines.get(id);
      m.gitAt = -Infinity;
      void checkGit(m);
    }
    changed();
  }

  const unsubscribeStore = store.onChange(sync);
  sync();

  return {
    /**
     * The `HubState`, without grants or sessions:
     * { machines: { id, name, address, port, connection, reason, code, working, approval, projects: HubProjectStatus[] }[],
     *   bar: (bar entry of the store & { changedFiles })[] }
     * `code` is one of upstream.cjs or port_in_use, and null with `reason` unless offline.
     */
    state,

    hasViewers: () => unified && viewers > 0,
    setUnread(id, unread) {
      const machine = machines.get(id);
      if (!unified || !machine || machine.unread === unread) return;
      machine.unread = unread;
      changed();
    },

    /** Calls `listener(state)` after changes, at most once per 100 ms. The state is shared: do not modify it. Returns the unsubscribe function. */
    subscribe(listener) {
      const entry = { listener, known: JSON.stringify(state()) };
      if (!stopped) listeners.add(entry);
      return () => { listeners.delete(entry); };
    },

    /** Connects at once unless the machine is online. */
    retry(machineId) {
      const m = machines.get(machineId);
      if (stopped || !m) return;
      if (m.link?.live) { if (unified) syncCatalog(m, m.link); return; }
      restart(m);
    },

    /** For the owner of the machine ports: while `inUse`, the machine is offline with `port_in_use`, whatever its own connection does. */
    setPortInUse(machineId, inUse) {
      if (unified) return;
      if (inUse) portsInUse.add(machineId); else portsInUse.delete(machineId);
      changed();
    },

    /** A browser opened the hub: Git is checked now and every 60 s. Returns the function to call when it leaves. */
    viewerJoined() {
      let joined = !stopped;
      if (joined && (viewers += 1) === 1) {
        armGit();
        for (const m of machines.values()) void checkGit(m);
      }
      return () => {
        if (!joined) return;
        joined = false;
        viewers -= 1;
        if (viewers) return;
        timers.clear(gitTimer);
        gitTimer = null;
      };
    },

    /** Closes every connection. Nothing is called or armed afterwards. */
    stop() {
      stopped = true;
      unsubscribeStore();
      listeners.clear();
      for (const m of machines.values()) closeLink(m);
      timers.clear(gitTimer);
      timers.clear(deliverTimer);
      gitTimer = deliverTimer = null;
    },
  };
}

module.exports = { createHubStatus };
