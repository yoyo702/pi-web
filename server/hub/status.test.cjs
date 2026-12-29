"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { startFakeMachine, readBody } = require("./fixtures/fake-machine.cjs");
const { createHubStatus } = require("./status.cjs");
const { openStore } = require("./store.cjs");
const { createUpstream } = require("./upstream.cjs");

const COALESCE = 100;
const STATUS = "/api/hub-link/status";

/** Time that only moves when a test says so. The network stays real. */
function createClock() {
  let now = 1_000_000;
  const timers = new Set();
  return {
    now: () => now,
    timers: {
      set(fn, ms) { const timer = { fn, at: now + ms }; timers.add(timer); return timer; },
      clear(timer) { timers.delete(timer); },
    },
    /** Time until each pending timer, without the one that delivers changes. */
    pending: () => [...timers].map((timer) => timer.at - now).filter((ms) => ms > COALESCE).sort((a, b) => a - b),
    get size() { return timers.size; },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers].filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        now = next.at;
        timers.delete(next);
        next.fn();
      }
      now = end;
    },
  };
}

async function until(condition, what = String(condition)) {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Long enough for a request to a local machine that must not happen. */
const settle = () => wait(40);

const project = (root, fields = {}) => ({ projectRoot: root, cwd: root, label: path.basename(root), state: "idle", working: 0, approval: 0, failed: 0, ...fields });
const barEntry = (machineId, root) => ({ machineId, projectRoot: root, cwd: root, label: path.basename(root) });
const summary = (fields = {}) => ({ type: "summary", protocol: 1, name: "fake", version: "1.0.0", projects: [], other: { working: 0, approval: 0 }, ...fields });

async function setup(t, count = 1) {
  const clock = createClock();
  const store = openStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-hub-status-")), "hub"));
  const machines = [];
  const upstreams = new Map();
  /** Machine ids `upstreamFor` was asked for: one per connection attempt. */
  const attempts = [];
  // As the hub process does it: one upstream per machine, replaced when its address or grant changes.
  const upstreamFor = (machine) => {
    attempts.push(machine.id);
    const key = JSON.stringify([machine.address, machine.grantId, machine.secret, machine.fingerprint]);
    const known = upstreams.get(machine.id);
    if (known?.key === key) return known.upstream;
    known?.upstream.destroy();
    const upstream = createUpstream(machine);
    upstreams.set(machine.id, { key, upstream });
    return upstream;
  };
  const hub = {
    clock, store, machines, attempts,
    async add() {
      const machine = await startFakeMachine();
      t.after(() => machine.close());
      machines.push(machine);
      machine.id = store.addMachine({ name: `dev${machines.length}`, address: machine.address, ...machine.grant, fingerprint: null, plainHttpAccepted: false }).id;
      return machine;
    },
    start(unified = false) {
      hub.status = createHubStatus({ store, unified, upstreamFor, now: clock.now, timers: clock.timers });
      t.after(() => { hub.status.stop(); for (const { upstream } of upstreams.values()) upstream.destroy(); });
      return hub.status;
    },
    of: (machine) => hub.status.state().machines.find((item) => item.id === machine.id),
    online: (machine) => until(() => hub.of(machine).connection === "online", "online"),
    offline: (machine, code = "unreachable") => until(() => hub.of(machine).connection === "offline" && hub.of(machine).code === code, `offline with ${code}`),
    changed: (key) => hub.status.state().bar.find((entry) => entry.key === key).changedFiles,
    /** Something arrives from the machine, so that its connection does not count as silent. */
    async beat(machine) {
      const working = hub.of(machine).working + 1;
      machine.setSummary({ other: { working, approval: 0 } });
      await until(() => hub.of(machine).working === working, "beat");
    },
  };
  for (let index = 0; index < count; index += 1) await hub.add();
  return hub;
}

/** Another fake machine on the port of a closed one. */
async function comeBack(t, machine) {
  const back = await startFakeMachine({ port: machine.port });
  t.after(() => back.close());
  back.id = machine.id;
  return back;
}

test("a machine has one status connection, however many browsers watch", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  const projects = [project("/a", { state: "approval", working: 2, approval: 1 }), project("/b", { state: "working", working: 1 })];
  machine.setSummary({ projects, other: { working: 3, approval: 4 } });
  const status = hub.start();
  const about = { id: machine.id, name: "dev1", address: machine.address, port: 30151, reason: null, code: null };
  assert.deepEqual(hub.of(machine), { ...about, connection: "connecting", working: 0, approval: 0, projects: [] });
  for (let count = 0; count < 5; count += 1) { status.subscribe(() => {}); status.viewerJoined(); }
  await hub.online(machine);
  assert.deepEqual(hub.of(machine), { ...about, connection: "online", working: 6, approval: 5, projects });
  assert.equal(machine.accepted("GET", STATUS), 1);
  assert.equal(machine.statusStreams, 1);
});

test("a connected machine without a summary is connecting, not idle", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  machine.summary = null;
  hub.start();
  await until(() => machine.statusStreams === 1);
  await settle();
  assert.equal(hub.of(machine).connection, "connecting");
  machine.setSummary(summary());
  await hub.online(machine);
});

test("a machine whose first byte is its first heartbeat is not given up", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  machine.openingComment = null;
  machine.summary = null;
  hub.start();
  await until(() => machine.statusStreams === 1);
  hub.clock.advance(30_000);
  await settle();
  assert.deepEqual([hub.of(machine).connection, hub.of(machine).code], ["connecting", null]);
  machine.sendStatus(":\n\n");
  machine.setSummary(summary());
  await hub.online(machine);
  assert.equal(machine.accepted("GET", STATUS), 1);
});

test("retry reconnects a machine that is connected without a summary", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  machine.summary = null;
  const status = hub.start();
  await until(() => machine.statusStreams === 1);
  await settle();
  machine.summary = summary();
  status.retry(machine.id);
  await hub.online(machine);
});

/** The machine keeps failing, by `lose()` if given: 1, 2, 4 and 8 seconds pass before the next attempt. */
async function expectBackoff(hub, machine, reason, lose = () => {}) {
  for (const seconds of [1, 2, 4, 8]) {
    await lose();
    await until(() => hub.clock.pending()[0] === seconds * 1000, `retry after ${seconds} s`);
    assert.equal(hub.of(machine).connection, "offline");
    assert.match(hub.of(machine).reason, reason);
    hub.clock.advance(seconds * 1000);
  }
}

test("a machine that sends a summary and then closes is tried less and less often", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  hub.start();
  await expectBackoff(hub, machine, /was lost/, async () => { await hub.online(machine); machine.endStatusStreams(); });
});

test("a lost machine is tried again after 1, 2, 4 … 30 seconds, and keeps its projects", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  const projects = [project("/a", { state: "working", working: 1 })];
  machine.setSummary({ projects });
  hub.start();
  await hub.online(machine);
  await machine.close();
  await hub.offline(machine);
  assert.match(hub.of(machine).reason, /was lost/);
  for (const seconds of [1, 2, 4, 8, 16, 30, 30]) {
    await until(() => hub.clock.pending()[0] === seconds * 1000, `retry after ${seconds} s`);
    const before = hub.attempts.length;
    hub.clock.advance(seconds * 1000 - 1);
    assert.equal(hub.attempts.length, before);
    hub.clock.advance(1);
    assert.equal(hub.attempts.length, before + 1);
    // Failing again does not flicker through "connecting".
    assert.equal(hub.of(machine).connection, "offline");
  }
  await until(() => hub.clock.pending()[0] === 30_000);
  assert.match(hub.of(machine).reason, /Connection refused/);
  assert.deepEqual(hub.of(machine).projects, projects);

  const back = await comeBack(t, machine);
  hub.clock.advance(30_000);
  await hub.online(back);
  assert.deepEqual([hub.of(back).reason, hub.of(back).code, hub.of(back).projects], [null, null, []]);
  // The waiting time starts over once the connection has lasted.
  hub.clock.advance(30_000);
  back.dropConnections();
  await hub.offline(back);
  assert.deepEqual(hub.clock.pending(), [1000]);
});

test("retry connects at once and starts the waiting time over", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  await machine.close();
  const status = hub.start();
  for (const seconds of [1, 2, 4]) {
    await until(() => hub.clock.pending()[0] === seconds * 1000);
    hub.clock.advance(seconds * 1000);
  }
  await until(() => hub.clock.pending()[0] === 8000);
  status.retry(machine.id);
  assert.deepEqual([hub.of(machine).connection, hub.of(machine).reason, hub.of(machine).code], ["connecting", null, null]);
  await until(() => hub.clock.pending()[0] === 1000);
  assert.equal(hub.of(machine).connection, "offline");
  const back = await comeBack(t, machine);
  status.retry(machine.id);
  await hub.online(back);
  // Nothing to do for a machine that is connected.
  status.retry(machine.id);
  status.retry("unknown");
  await settle();
  assert.deepEqual([back.accepted("GET", STATUS), hub.of(back).connection], [1, "online"]);
});

test("an offline or hanging machine does not hold up another", async (t) => {
  const hub = await setup(t, 3);
  const [gone, hanging, fine] = hub.machines;
  await gone.close();
  hanging.route(STATUS, () => {});
  hub.start();
  await hub.offline(gone);
  await hub.online(fine);
  fine.setSummary({ projects: [project("/x", { state: "working", working: 1 })] });
  await until(() => hub.of(fine).working === 1);
  // It accepts the request and never answers.
  await until(() => hanging.accepted("GET", STATUS) === 1);
  assert.equal(hub.of(hanging).connection, "connecting");
  hub.clock.advance(60_000);
  await hub.offline(hanging);
  assert.equal(hub.of(fine).connection, "online");
});

test("a connection that goes silent is dropped, heartbeats keep it", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  hub.start();
  await hub.online(machine);
  for (let count = 0; count < 5; count += 1) {
    hub.clock.advance(30_000);
    await hub.beat(machine);
  }
  assert.equal(machine.accepted("GET", STATUS), 1);
  hub.clock.advance(60_000);
  assert.equal(hub.of(machine).connection, "online");
  hub.clock.advance(15_000);
  assert.deepEqual([hub.of(machine).connection, hub.of(machine).code], ["offline", "unreachable"]);
  await until(() => machine.statusStreams === 0);
  hub.clock.advance(1000);
  await hub.online(machine);
});

test("an expired session is replaced at once, without going offline", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  const status = hub.start();
  await hub.online(machine);
  const seen = [];
  const watch = () => { seen.push(hub.of(machine).connection); };
  const updates = setInterval(() => hub.clock.advance(COALESCE), 1);
  t.after(() => clearInterval(updates));
  status.subscribe(watch);
  // The machine checks the session with its heartbeat, then ends the stream.
  hub.clock.advance(30_000);
  machine.restart();
  machine.endStatusStreams();
  await until(() => machine.sessionRequests.length === 2);
  await hub.online(machine);
  assert.equal(machine.accepted("GET", STATUS), 2);
  assert.ok(!seen.includes("offline"), String(seen));
});

test("a stream that ends right away is not reopened without a pause", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  hub.start();
  await hub.online(machine);
  machine.endStatusStreams();
  await hub.offline(machine);
  assert.deepEqual(hub.clock.pending(), [1000]);
});

test("a machine that refuses every session is offline, not asked in a loop", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  machine.refuseSessions = true;
  hub.start();
  await hub.offline(machine);
  await settle();
  assert.equal(machine.requests.length, 2);
  machine.refuseSessions = false;
  hub.clock.advance(1000);
  await hub.online(machine);
});

test("a revoked grant stops the automatic retries until there is a new one", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  const status = hub.start();
  await hub.online(machine);
  machine.grant.secret = "secret-2";
  machine.restart();
  machine.dropConnections();
  await hub.offline(machine);
  hub.clock.advance(1000);
  await hub.offline(machine, "grant_revoked");
  assert.match(hub.of(machine).reason, /new link/);
  assert.deepEqual(hub.clock.pending(), []);
  const attempts = hub.attempts.length;
  hub.clock.advance(60 * 60 * 1000);
  assert.equal(hub.attempts.length, attempts);
  // Only when the user asks.
  status.retry(machine.id);
  assert.equal(hub.attempts.length, attempts + 1);
  await hub.offline(machine, "grant_revoked");
  hub.store.updateMachine(machine.id, { secret: "secret-2" });
  assert.equal(hub.of(machine).connection, "connecting");
  await hub.online(machine);
});

test("an unavailable grants file is temporary", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  machine.sessionAnswer = (req, res) => { res.writeHead(503, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "x", code: "grants_unavailable" })); };
  hub.start();
  await hub.offline(machine);
  machine.sessionAnswer = null;
  hub.clock.advance(1000);
  await hub.online(machine);
});

test("a machine that speaks another version says so, and is tried again", async (t) => {
  const hub = await setup(t, 2);
  const [newer, older] = hub.machines;
  newer.setSummary({ protocol: 2 });
  older.route(STATUS, (req, res) => { res.writeHead(404); res.end("not found"); });
  hub.start();
  for (const machine of [newer, older]) {
    await hub.offline(machine, "unsupported_version");
    assert.match(hub.of(machine).reason, /Update/);
  }
  await until(() => newer.statusStreams === 0);
  assert.deepEqual(hub.clock.pending(), [1000, 1000]);
});

test("a machine that cannot answer for its status is offline", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  machine.route(STATUS, (req, res) => { res.writeHead(500); res.end("Error: secret-1 at /home/me"); });
  hub.start();
  await hub.offline(machine);
  assert.match(hub.of(machine).reason, /cannot report its status/);
  assert.deepEqual(hub.clock.pending(), [1000]);
});

test("what does not fit in a summary is ignored", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  hub.start();
  await hub.online(machine);
  const good = project("/good", { state: "working", working: 1 });
  const bot = { projectRoot: "/bots/lead", label: "Lead", state: "approval", text: "1 needs you" };
  machine.setSummary({
    bots: [null, { ...bot, state: "constructor" }, { ...bot, text: 5 }, { ...bot, projectRoot: "" }, { ...bot, extra: "x" }],
    projects: [
      null, 7, project("/", { projectRoot: "" }), project("/a", { state: "constructor" }), project("/b", { working: -1 }), project("/c", { approval: 1.5 }), project("/d", { failed: "1" }),
      project(`/${"x".repeat(5000)}`), project("/e", { cwd: 5 }), project("/f", { label: null }), { ...good, extra: "x" }, { ...good, working: 5 }, project("/long", { label: "l".repeat(5000) }),
    ],
  });
  await until(() => hub.of(machine).projects.length);
  assert.deepEqual(hub.of(machine).projects, [good, project("/long", { label: "l".repeat(200) })]);
  assert.equal(hub.of(machine).working, 1);
  assert.deepEqual(hub.of(machine).bots, [bot]);

  const before = hub.of(machine);
  machine.sendStatus('data: 7\n\ndata: null\n\nevent: x\n\ndata: {"type":"other"}\n\n');
  await settle();
  assert.deepEqual(hub.of(machine), before);
  // Split anywhere, also inside a character.
  for (const byte of Buffer.from(`data: ${JSON.stringify(summary({ projects: [project("/é", { label: "日本" })] }))}\n\n`)) {
    machine.sendStatus(Buffer.of(byte));
    await new Promise(setImmediate);
  }
  await until(() => hub.of(machine).projects[0].label === "日本");
});

test("a frame without an end is not collected forever", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  hub.start();
  await hub.online(machine);
  machine.sendStatus(`data: ${"x".repeat(1200 * 1024)}`);
  await hub.offline(machine);
  await until(() => machine.statusStreams === 0);
});

test("a summary the machine could not send is fetched with a new connection", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  hub.start();
  await hub.online(machine);
  hub.clock.advance(30_000);
  machine.sendStatus('data: {"type":"summary_refresh"}\n\n');
  await until(() => machine.accepted("GET", STATUS) === 2);
  await hub.online(machine);
  await until(() => machine.statusStreams === 1);
});

test("a summary the machine can never send is a missing status, tried less and less often", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  hub.start();
  await hub.online(machine);
  // Also right after a summary.
  machine.setSummary({ type: "summary_refresh" });
  await expectBackoff(hub, machine, /cannot report its status/);
});

test("an unusable summary is a failure with a reason, not old counts shown as current", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  const projects = [project("/a", { state: "working", working: 1 })];
  machine.setSummary({ projects });
  hub.start();
  for (const frame of [JSON.stringify(summary({ projects: "none" })), JSON.stringify(summary({ other: null })), JSON.stringify(summary({ other: { working: -1, approval: 0 } })), '{"type":"summ']) {
    await hub.online(machine);
    hub.clock.advance(30_000);
    machine.sendStatus(`data: ${frame}\n\n`);
    await hub.offline(machine, "unsupported_version");
    assert.match(hub.of(machine).reason, /Update/);
    assert.deepEqual(hub.of(machine).projects, projects);
    assert.deepEqual(hub.clock.pending(), [1000]);
    hub.clock.advance(1000);
  }
  // As the first one, and always.
  await hub.online(machine);
  hub.clock.advance(30_000);
  machine.setSummary({ other: null });
  await expectBackoff(hub, machine, /Update/);
});

test("machines are followed as they are added, changed and removed", async (t) => {
  const hub = await setup(t);
  const [first] = hub.machines;
  first.setSummary({ projects: [project("/a")] });
  hub.start();
  await hub.online(first);
  const second = await hub.add();
  await hub.online(second);

  // A new name or place in the list is no reason to reconnect.
  hub.store.updateMachine(first.id, { name: "renamed" });
  hub.store.moveMachine(second.id, first.id, "before");
  assert.deepEqual(hub.status.state().machines.map((machine) => [machine.name, machine.connection]), [["dev2", "online"], ["renamed", "online"]]);
  assert.equal(first.accepted("GET", STATUS), 1);

  const moved = await startFakeMachine();
  t.after(() => moved.close());
  moved.summary = null;
  // Already on its way when the address changes: it must not count.
  first.setSummary({ projects: [] });
  hub.store.updateMachine(first.id, { address: moved.address });
  assert.deepEqual([hub.of(first).connection, hub.of(first).address, hub.of(first).projects.length], ["connecting", moved.address, 1]);
  await until(() => first.statusStreams === 0 && moved.statusStreams === 1);
  await settle();
  assert.deepEqual([hub.of(first).connection, hub.of(first).projects.length], ["connecting", 1]);

  hub.store.removeMachine(first.id);
  assert.deepEqual(hub.status.state().machines.map((machine) => machine.name), ["dev2"]);
  await until(() => moved.statusStreams === 0);
  hub.clock.advance(60_000);
  await settle();
  assert.equal(moved.accepted("GET", STATUS), 1);
});

test("a machine removed while it is being connected stays gone", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  machine.sessionDelayMs = 100;
  hub.start();
  await until(() => machine.sessionRequests.length === 1);
  hub.store.removeMachine(machine.id);
  await wait(200);
  assert.equal(machine.requests.length, 0);
  assert.deepEqual([hub.status.state(), hub.clock.pending()], [{ machines: [], bar: [] }, []]);
});

test("bar entries follow the machine's names, once per change", async (t) => {
  const hub = await setup(t, 2);
  const [first, second] = hub.machines;
  for (const machine of [first, second]) hub.store.addBar(barEntry(machine.id, "/repo"));
  first.setSummary({ projects: [project("/repo", { label: "New name" })] });
  let writes = 0;
  hub.store.onChange(() => { writes += 1; });
  hub.start();
  await hub.online(first);
  await hub.online(second);
  assert.deepEqual(hub.status.state().bar.map((entry) => entry.label), ["New name", "repo"]);
  await hub.beat(first);
  assert.equal(writes, 1);
});

test("a summary renames a bar entry and leaves its worktree folder", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  hub.store.addBar({ ...barEntry(machine.id, "/repo"), cwd: "/repo-worktrees/one" });
  machine.setSummary({ projects: [project("/repo", { label: "New name" })] });
  hub.start();
  await hub.online(machine);
  const [entry] = hub.status.state().bar;
  assert.deepEqual([entry.label, entry.cwd], ["New name", "/repo-worktrees/one"]);
});

test("a bar name that could not be saved is tried again", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  hub.store.addBar(barEntry(machine.id, "/repo"));
  machine.setSummary({ projects: [project("/repo", { label: "New name" })] });
  const { syncBar } = hub.store;
  hub.store.syncBar = () => { throw new Error("disk full"); };
  hub.start();
  await hub.online(machine);
  hub.store.syncBar = syncBar;
  assert.equal(hub.status.state().bar[0].label, "repo");
  // The summary does not change again, so only a heartbeat arrives.
  machine.sendStatus(":\n\n");
  await until(() => hub.status.state().bar[0].label === "New name");
});

test("Git is only asked while a browser is open, for bar projects, every 60 seconds", async (t) => {
  const hub = await setup(t, 2);
  const [first, second] = hub.machines;
  first.folders.set("/a", { changed: 2, untracked: 3 }).set("/other", { changed: 9 });
  first.setSummary({ projects: [project("/a"), project("/gone"), project("/other")] });
  const a = hub.store.addBar(barEntry(first.id, "/a")).key;
  const gone = hub.store.addBar(barEntry(first.id, "/gone")).key;
  const status = hub.start();
  const beat = async () => { await hub.beat(first); await hub.beat(second); };
  await hub.online(first);
  await hub.online(second);
  hub.clock.advance(60_000);
  await beat();
  await settle();
  assert.deepEqual(first.gitCalls, []);

  const leave = status.viewerJoined();
  await until(() => hub.changed(a) === 5);
  // A folder the machine does not have is left out of the second request.
  const round = [{ path: "/api/cwd/validate", cwds: ["/a", "/gone"] }, { path: "/api/git/overview", cwds: ["/a"] }];
  assert.deepEqual(first.gitCalls, round);
  assert.deepEqual([hub.changed(gone), second.gitCalls], [0, []]);

  // More browsers do not ask more often.
  const leaveToo = status.viewerJoined();
  first.folders.set("/a", { changed: 1 });
  hub.clock.advance(59_999);
  await settle();
  assert.equal(first.gitCalls.length, 2);
  hub.clock.advance(1);
  await until(() => hub.changed(a) === 1);
  assert.deepEqual(first.gitCalls, [...round, ...round]);

  leave(); leave();
  await beat();
  hub.clock.advance(60_000);
  await until(() => first.gitCalls.length === 6);
  leaveToo();
  await beat();
  hub.clock.advance(60_000);
  await settle();
  assert.equal(first.gitCalls.length, 6);
  assert.equal(hub.changed(a), 1);
  // Only the two connections are still being watched.
  assert.equal(hub.clock.pending().length, 2);
  status.viewerJoined();
  await until(() => first.gitCalls.length === 8);
});

test("Git questions go out in batches of 30", async (t) => {
  // The most a machine accepts.
  assert.match(fs.readFileSync(path.join(__dirname, "../../lib/git-overview-summary.ts"), "utf8"), /GIT_OVERVIEW_MAX_PROJECTS = 30;/);
  const hub = await setup(t);
  const [machine] = hub.machines;
  const keys = Array.from({ length: 36 }, (_, index) => {
    machine.folders.set(`/p${index}`, { changed: index });
    return hub.store.addBar(barEntry(machine.id, `/p${index}`)).key;
  });
  hub.start().viewerJoined();
  await until(() => hub.changed(keys[35]) === 35);
  assert.deepEqual(machine.gitCalls.map((call) => [call.path, call.cwds.length]), [["/api/cwd/validate", 30], ["/api/git/overview", 30], ["/api/cwd/validate", 6], ["/api/git/overview", 6]]);
  assert.deepEqual(keys.map(hub.changed), keys.map((_, index) => index));
});

test("Git is also asked when a machine or a bar entry arrives late", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  machine.folders.set("/a", { changed: 1 }).set("/b", { changed: 2 });
  const a = hub.store.addBar(barEntry(machine.id, "/a")).key;
  machine.summary = null;
  hub.start().viewerJoined();
  await until(() => machine.statusStreams === 1);
  await settle();
  assert.equal(machine.gitCalls.length, 0);
  machine.setSummary(summary({ projects: [project("/a")] }));
  await until(() => hub.changed(a) === 1);
  const b = hub.store.addBar(barEntry(machine.id, "/b")).key;
  assert.equal(hub.changed(b), 0);
  await until(() => hub.changed(b) === 2);
  // Another order asks nothing.
  const calls = machine.gitCalls.length;
  hub.store.moveBar(b, a, "before");
  await settle();
  assert.equal(machine.gitCalls.length, calls);
});

/** Holds each answer to `/api/git/overview` until its function in the returned list is called. */
function holdOverview(machine) {
  const held = [];
  machine.route("/api/git/overview", async (req, res) => {
    const { cwds } = JSON.parse(await readBody(req));
    held.push(() => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ repositories: cwds.map((cwd) => ({ cwd, isGitRepository: true, changed: 0, untracked: 0, ...machine.folders.get(cwd) })) }));
    });
  });
  return held;
}

test("an entry added during a Git check gets its own, a removed one no late answer", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  machine.folders.set("/a", { changed: 1 }).set("/b", { changed: 2 });
  const a = hub.store.addBar(barEntry(machine.id, "/a")).key;
  const held = holdOverview(machine);
  hub.start().viewerJoined();
  await until(() => held.length === 1);
  const b = hub.store.addBar(barEntry(machine.id, "/b")).key;
  hub.store.removeBar(a);
  held.shift()();
  await until(() => held.length === 1);
  hub.store.addBar(barEntry(machine.id, "/a"));
  assert.equal(hub.changed(a), 0);
  held.shift()();
  await until(() => hub.changed(b) === 2);
});

test("another folder of an entry is asked at once, a late answer for the old one is dropped", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  machine.folders.set("/repo", { changed: 5 }).set("/repo-worktrees/one", { changed: 2 });
  const { key } = hub.store.addBar(barEntry(machine.id, "/repo"));
  const held = holdOverview(machine);
  hub.start().viewerJoined();
  await until(() => held.length === 1);
  hub.store.updateBar(key, { cwd: "/repo-worktrees/one" });
  held.shift()();
  // The next question goes out once the old answer has been dealt with.
  await until(() => held.length === 1);
  assert.equal(hub.changed(key), 0);
  held.shift()();
  await until(() => hub.changed(key) === 2);
  hub.store.updateBar(key, { cwd: "/repo" });
  await until(() => held.length === 1);
  held.shift()();
  await until(() => hub.changed(key) === 5);
});

test("a Git answer from before an outage is dropped, the last count stays", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  machine.folders.set("/a", { changed: 1 });
  const a = hub.store.addBar(barEntry(machine.id, "/a")).key;
  hub.start().viewerJoined();
  await until(() => hub.changed(a) === 1);
  const held = holdOverview(machine);
  hub.clock.advance(60_000);
  await until(() => held.length === 1);
  const [early] = held.splice(0);
  machine.folders.set("/a", { changed: 7 });
  machine.summary = null;
  machine.endStatusStreams();
  await until(() => hub.of(machine).connection === "connecting" && machine.statusStreams === 1);
  // Back again, the count is a minute old, so it is asked for without waiting for the lost answer.
  machine.setSummary(summary());
  await until(() => held.length === 1);
  early();
  await settle();
  assert.equal(hub.changed(a), 1);
  machine.folders.set("/a", { changed: 8 });
  held[0]();
  await until(() => hub.changed(a) === 8);
});

test("at a new address the old counts are gone and Git is asked at once", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  machine.folders.set("/a", { changed: 5 });
  const a = hub.store.addBar(barEntry(machine.id, "/a")).key;
  hub.start().viewerJoined();
  await until(() => hub.changed(a) === 5);
  const moved = await startFakeMachine();
  t.after(() => moved.close());
  moved.folders.set("/a", { changed: 7 });
  const held = holdOverview(moved);
  hub.store.updateMachine(machine.id, { address: moved.address });
  assert.equal(hub.changed(a), 0);
  await until(() => held.length === 1);
  held.shift()();
  await until(() => hub.changed(a) === 7);
  // The same machine with a new grant keeps its count until the new answer.
  moved.grant.secret = "secret-2";
  moved.folders.set("/a", { changed: 8 });
  hub.store.updateMachine(machine.id, { secret: "secret-2" });
  assert.equal(hub.changed(a), 7);
  await until(() => held.length === 1);
  held.shift()();
  await until(() => hub.changed(a) === 8);
});

test("a failed Git answer keeps the last count, a folder without a repository has none", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  machine.folders.set("/a", { changed: 4 });
  const a = hub.store.addBar(barEntry(machine.id, "/a")).key;
  hub.start().viewerJoined();
  await until(() => hub.changed(a) === 4);
  const next = async ({ status = 200, text }) => {
    machine.route("/api/git/overview", (req, res) => { req.resume(); res.writeHead(status, { "Content-Type": "application/json" }); res.end(text); });
    const calls = machine.requests.length;
    await hub.beat(machine);
    hub.clock.advance(60_000);
    await until(() => machine.requests.length === calls + 2);
    await settle();
  };
  const repositories = (entry) => ({ text: JSON.stringify({ repositories: [entry] }) });
  const repository = { isGitRepository: true, changed: 0, untracked: 0 };
  for (const answer of [{ status: 500, text: "{}" }, { text: "no" }, { text: "{}" }, { text: '{"repositories":[]}' }, repositories(null), repositories({ ...repository, error: "timed out" }), repositories({ ...repository, changed: "1" })]) {
    await next(answer);
    assert.equal(hub.changed(a), 4, answer.text);
  }
  await next(repositories({ ...repository, isGitRepository: false }));
  await until(() => hub.changed(a) === 0);
});

test("a port in use is shown on that machine only, until it is free", async (t) => {
  const hub = await setup(t, 2);
  const [first, second] = hub.machines;
  const status = hub.start();
  await hub.online(first);
  await hub.online(second);
  status.setPortInUse(first.id, true);
  assert.deepEqual([hub.of(first).connection, hub.of(first).code], ["offline", "port_in_use"]);
  assert.match(hub.of(first).reason, /30151/);
  assert.equal(hub.of(second).connection, "online");
  status.setPortInUse(first.id, false);
  assert.deepEqual([hub.of(first).connection, hub.of(first).code, hub.of(first).reason], ["online", null, null]);
  assert.equal(first.accepted("GET", STATUS), 1);
  status.setPortInUse("unknown", true);
});

test("listeners get whole states, at most one per 100 ms and only when something changed", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  const status = hub.start();
  await hub.online(machine);
  hub.clock.advance(COALESCE);
  const seen = [];
  status.subscribe(() => { throw new Error("broken listener"); });
  const unsubscribe = status.subscribe((state) => seen.push(state));
  hub.store.updateMachine(machine.id, { name: "one" });
  hub.store.updateMachine(machine.id, { name: "two" });
  hub.clock.advance(COALESCE - 1);
  assert.equal(seen.length, 0);
  hub.clock.advance(1);
  assert.deepEqual(seen, [status.state()]);
  assert.equal(seen[0].machines[0].name, "two");

  hub.store.updateMachine(machine.id, { name: "three" });
  // Someone who joins in between knows "three", and must hear of the change back.
  const late = [];
  status.subscribe((state) => late.push(state.machines[0].name));
  hub.store.updateMachine(machine.id, { name: "two" });
  hub.clock.advance(COALESCE);
  assert.deepEqual([seen.length, late], [1, ["two"]]);
  unsubscribe();
  hub.store.updateMachine(machine.id, { name: "four" });
  hub.clock.advance(COALESCE);
  assert.deepEqual([seen.length, late], [1, ["two", "four"]]);
});

test("the state holds no secrets, whatever happened", async (t) => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  hub.store.addBar(barEntry(machine.id, "/a"));
  const status = hub.start();
  const check = () => assert.doesNotMatch(JSON.stringify(status.state()), /secret|grantId|grant-1|h1\.|ECONN|Error/);
  check();
  await hub.online(machine);
  check();
  await machine.close();
  await hub.offline(machine);
  check();
  hub.clock.advance(1000);
  await until(() => hub.clock.pending()[0] === 2000);
  check();
});

test("after stop nothing is left: no timer, no connection, no call", async (t) => {
  const hub = await setup(t, 3);
  const [first, gone, slow] = hub.machines;
  await gone.close();
  slow.sessionDelayMs = 1000;
  const status = hub.start();
  let calls = 0;
  status.subscribe(() => { calls += 1; });
  const leave = status.viewerJoined();
  await hub.online(first);
  await hub.offline(gone);
  status.stop();
  status.stop();
  assert.equal(hub.clock.size, 0);
  await until(() => first.statusStreams === 0);
  await wait(1200);
  hub.store.updateMachine(first.id, { name: "later", secret: "other" });
  hub.store.addBar(barEntry(first.id, "/a"));
  status.retry(gone.id);
  status.setPortInUse(first.id, true);
  leave();
  status.viewerJoined();
  assert.equal(hub.clock.size, 0);
  assert.equal(calls, 0);
  assert.equal(slow.requests.length, 0);
});

test("unified catalog retries only missing imports, then ignores activity-only changes", async t => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  let available = false;
  machine.route("/api/project-groups", (_, res) => {
    res.writeHead(available ? 200 : 503, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ groups: [] }));
  });
  machine.route("/api/favorites/projects", (_, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ projects: [] }));
  });
  const status = hub.start(true);
  await until(() => hub.of(machine).catalogSync.state === "failed");
  assert.equal(hub.of(machine).version, "1.0.0");
  assert.equal(hub.of(machine).catalogSync.reason, "groups");
  available = true;
  status.retry(machine.id);
  await until(() => hub.of(machine).catalogSync.state === "ready");
  assert.equal(machine.accepted("GET", "/api/favorites/projects"), 1);
  const snapshot = status.state().catalog;
  hub.clock.advance(500);
  await hub.beat(machine);
  assert.equal(status.state().catalog, snapshot);
  assert.equal(hub.of(machine).catalogSync.lastSuccess, 1_000_000);
});

test("Pi stalls and exits leave the web node online, heartbeat loss records a recoverable incident", async t => {
  const hub = await setup(t);
  const [machine] = hub.machines;
  hub.start(true);
  await hub.online(machine);
  for (const state of ["busy", "exited", "ready"]) {
    hub.clock.advance(5000);
    machine.sendStatus('data: ' + JSON.stringify({type:"pi_runtime",state}) + '\n\n');
    await until(() => hub.of(machine).piRuntime === state);
    assert.equal(hub.of(machine).lastHeartbeat, hub.clock.now());
    assert.equal(hub.of(machine).connection, "online");
  }
  const last = hub.clock.now();
  hub.clock.advance(75000);
  await hub.offline(machine);
  assert.equal(hub.of(machine).lastHeartbeat, last);
  assert.match(hub.of(machine).reason, /75 seconds/);
  hub.clock.advance(1000);
  await hub.online(machine);
  assert.equal(hub.of(machine).incident.retries, 1);
  assert.equal(hub.of(machine).incident.until,hub.clock.now());
});
