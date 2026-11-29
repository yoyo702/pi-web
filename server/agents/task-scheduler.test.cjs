/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const store = require("../task-schedules.cjs");
const templates = require("../task-templates.cjs");
const { createScheduler, prepare } = require("../task-scheduler.cjs");
const { nextTime, normalizeTiming } = require("../task-schedule-time.cjs");

function fixture(t, options = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-scheduler-")));
  const saved = { schedules: process.env.PI_WEB_TASK_SCHEDULES_FILE, templates: process.env.PI_WEB_TASK_TEMPLATES_FILE };
  process.env.PI_WEB_TASK_SCHEDULES_FILE = path.join(dir, "schedules.json");
  process.env.PI_WEB_TASK_TEMPLATES_FILE = path.join(dir, "templates.json");
  let clock = Date.parse("2026-11-29T00:00:00Z");
  const terminals = new Map(), listeners = new Map(), launches = [];
  const manager = {
    createTerminal(input) {
      assert.equal(store.load().runs.at(-1).status, "starting", "claim must be saved before launching");
      const terminal = { ...input, id: `terminal-${launches.length}`, state: "running", exitCode: null, endedAt: null, createdAt: new Date(clock + launches.length).toISOString() };
      launches.push(input); terminals.set(terminal.id, terminal); return terminal;
    },
    getTerminal(id) { if (!terminals.has(id)) throw Object.assign(new Error("not found"), { code: "not_found" }); return terminals.get(id); },
    listTerminals() { return [...terminals.values()]; },
    subscribeTerminal(id, callback) { listeners.set(id, callback); return () => listeners.delete(id); },
    removeTerminal(id) { assert.notEqual(manager.getTerminal(id).state, "running"); terminals.delete(id); },
    stopTerminal(id) { Object.assign(manager.getTerminal(id), { state: "stopped", endedAt: new Date(clock).toISOString() }); listeners.get(id)?.(null); },
  };
  const engine = createScheduler({ store, manager, authorize: (cwd) => cwd, now: () => clock, disabled: false, ...options });
  t.after(() => {
    engine.stop();
    for (const [key, value] of Object.entries({ PI_WEB_TASK_SCHEDULES_FILE: saved.schedules, PI_WEB_TASK_TEMPLATES_FILE: saved.templates })) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const template = templates.create({ name: "Review {{project}}", provider: "codex", permissionMode: "never", initialPrompt: "Inspect {{cwd}} on {{date}}", cwd: null });
  const input = (extra = {}) => ({ templateId: template.id, name: "Daily review", enabled: true, timing: { kind: "interval", minutes: 5, timeZone: "Asia/Shanghai" }, timeoutMinutes: 60, ...extra });
  const create = (extra) => store.create(input(extra), dir, clock);
  return { dir, template, input, create, engine, manager, launches, terminals, get now() { return clock; }, advance(ms) { clock += ms; }, close(id = "terminal-0", exitCode = 0) { Object.assign(manager.getTerminal(id), { state: "ended", exitCode, endedAt: new Date(clock).toISOString() }); listeners.get(id)?.(null); } };
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

test("calendar schedules preserve time zones and skip missing/repeated DST occurrences", () => {
  const daily = (time, timeZone) => ({ kind: "daily", time, timeZone });
  assert.equal(nextTime(daily("09:00", "Asia/Shanghai"), Date.parse("2026-11-29T00:00:00Z")), "2026-11-29T01:00:00.000Z");
  assert.equal(nextTime(daily("02:30", "America/New_York"), Date.parse("2026-03-08T05:00:00Z")), "2026-03-09T06:30:00.000Z");
  assert.equal(nextTime(daily("01:30", "America/New_York"), Date.parse("2026-11-01T05:45:00Z")), "2026-11-02T06:30:00.000Z");
  assert.equal(nextTime({ kind: "weekly", time: "09:00", timeZone: "Asia/Shanghai", weekday: 1 }, Date.parse("2026-11-29T00:00:00Z")), "2026-11-30T01:00:00.000Z");
  assert.equal(nextTime({ kind: "interval", minutes: 5 }, Date.parse("2026-11-29T00:18:00Z"), "2026-11-29T00:05:00Z"), "2026-11-29T00:20:00.000Z");
  assert.throws(() => normalizeTiming({ kind: "daily", time: "25:00", timeZone: "UTC" }, 0));
  assert.throws(() => normalizeTiming({ kind: "daily", time: "09:00", timeZone: "Missing/Zone" }, 0));
  assert.throws(() => normalizeTiming({ kind: "interval", minutes: 0, timeZone: "UTC" }, 0));
});

test("saved jobs snapshot permissions/prompts, reject stale edits, and keep storage private", (t) => {
  const f = fixture(t);
  const job = f.create();
  templates.update(f.template.id, { ...f.template, permissionMode: "bypass", initialPrompt: "Changed later" });
  assert.equal(store.list(f.dir).jobs[0].task.permissionMode, "never");
  assert.equal(store.list(f.dir).jobs[0].task.initialPrompt, "Inspect {{cwd}} on {{date}}");
  assert.equal(fs.statSync(store.file()).mode & 0o777, 0o600);
  const paused = store.update(job.id, { action: "pause", version: 1 }, f.dir, f.now);
  assert.equal(paused.nextRunAt, null);
  assert.throws(() => store.update(job.id, { action: "resume", version: 1 }, f.dir, f.now), { code: "conflict" });
  assert.throws(() => store.remove(job.id, "/wrong", paused.version), { code: "not_found" });
  store.remove(job.id, f.dir, paused.version);
  assert.equal(store.load().jobs.length, 0);
});

test("due jobs launch exactly once, fill variables and settle with the actual exit code", async (t) => {
  const f = fixture(t);
  await f.engine.tick();
  f.create();
  f.advance(300000);
  await Promise.all([f.engine.tick(), f.engine.tick()]); await flush();
  assert.equal(f.launches.length, 1);
  assert.equal(f.launches[0].taskMode, true);
  assert.match(f.launches[0].initialPrompt, /2026-11-29/);
  assert.equal(f.launches[0].permissionMode, "never");
  await f.engine.tick(); assert.equal(f.launches.length, 1);
  f.close();
  assert.equal(store.load().runs[0].status, "completed");
  assert.equal(store.load().runs[0].exitCode, 0);
  assert.equal(store.load().jobs[0].nextRunAt, "2026-11-29T00:10:00.000Z");
});

test("overlapping and globally excessive runs are skipped rather than queued in a burst", async (t) => {
  const f = fixture(t); await f.engine.tick();
  for (let i = 0; i < 3; i++) f.create({ name: `Job ${i}` });
  f.advance(300000); await f.engine.tick(); await flush();
  assert.equal(f.launches.length, 2);
  assert.match(store.load().runs.find((run) => run.status === "skipped").error, /concurrency/);
  f.advance(300000); await f.engine.tick(); await flush();
  assert.equal(f.launches.length, 2);
  assert.ok(store.load().runs.some((run) => /Previous run/.test(run.error)));
});

test("another scheduler cannot take the same lease; restart records interruptions and skips missed times", async (t) => {
  const f = fixture(t); await f.engine.tick();
  const second = createScheduler({ store, manager: f.manager, authorize: (cwd) => cwd, now: () => f.now, disabled: false });
  t.after(() => second.stop());
  const job = f.create();
  f.advance(300000); await Promise.all([f.engine.tick(), second.tick()]); await flush();
  assert.equal(f.launches.length, 1);
  assert.equal(second.state().running, false);
  f.engine.stop(); f.advance(3600000);
  await second.tick(); await flush();
  assert.equal(f.launches.length, 1);
  assert.equal(store.load().runs[0].status, "interrupted");
  assert.ok(store.load().runs.some((run) => run.jobId === job.id && /offline/.test(run.error)));
  assert.ok(Date.parse(store.load().jobs[0].nextRunAt) > f.now);
  second.stop();
});

test("manual requests work while paused, reject duplicates, and a changed preparing job never launches", async (t) => {
  let release;
  const waiting = new Promise((resolve) => { release = resolve; });
  const f = fixture(t, { prepare: async (job) => { await waiting; return job.task; } });
  await f.engine.tick();
  const job = f.create({ enabled: false });
  store.requestRun(job.id, f.dir, job.version, f.now);
  assert.throws(() => store.requestRun(job.id, f.dir, job.version, f.now), { code: "run_active" });
  await f.engine.tick();
  assert.equal(store.load().runs[0].status, "starting");
  store.update(job.id, { action: "pause", version: 1 }, f.dir, f.now);
  release(); await flush();
  assert.equal(f.launches.length, 0);
  assert.equal(store.load().runs[0].status, "cancelled");
});

test("missing values and changed workspace paths fail without starting any CLI", async (t) => {
  const f = fixture(t, { authorize: () => "/changed/path" }); await f.engine.tick();
  f.create(); f.advance(300000); await f.engine.tick(); await flush();
  assert.equal(f.launches.length, 0);
  assert.equal(store.load().runs[0].status, "failed");
  assert.match(store.load().runs[0].error, /Workspace path changed/);
  await assert.rejects(prepare({ task: { name: "Test", initialPrompt: "Open {{file}}" }, cwd: f.dir, timing: { timeZone: "UTC" }, file: null }, f.now), /Could not fill/);
  const empty = templates.create({ name: "Empty", provider: "claude" });
  assert.throws(() => f.create({ templateId: empty.id }), /initial prompt/);
  const file = templates.create({ name: "File", provider: "claude", initialPrompt: "Review {{file}}" });
  assert.throws(() => f.create({ templateId: file.id }), /fixed file/);
  assert.throws(() => f.create({ templateId: file.id, file: "../outside" }), /relative/);
});

test("pausing cancels a queued manual request before any process starts", async (t) => {
  const f = fixture(t); await f.engine.tick();
  const job = f.create();
  store.requestRun(job.id, f.dir, 1, f.now);
  store.update(job.id, { action: "pause", version: 1 }, f.dir, f.now);
  await f.engine.tick(); await flush();
  assert.equal(f.launches.length, 0);
  assert.equal(store.load().jobs[0].manualRun, undefined);
  assert.equal(store.load().runs[0].status, "cancelled");
});

test("one-time schedules disable after their occurrence and expose explicit failure, stop and timeout results", async (t) => {
  const f = fixture(t); await f.engine.tick();
  f.create({ timing: { kind: "once", at: new Date(f.now + 60000).toISOString(), timeZone: "UTC" } });
  f.advance(60000); await f.engine.tick(); await flush(); f.close("terminal-0", 2);
  assert.equal(store.load().jobs[0].enabled, false);
  assert.equal(store.load().jobs[0].nextRunAt, null);
  assert.equal(store.load().runs[0].status, "failed");
  const job = f.create({ enabled: false }); store.requestRun(job.id, f.dir, 1, f.now);
  await f.engine.tick(); await flush();
  f.engine.stopRun(store.load().runs.at(-1).id, f.dir);
  assert.equal(store.load().runs.at(-1).status, "stopped");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const timed = f.create({ enabled: false, timeoutMinutes: 1 }); store.requestRun(timed.id, f.dir, 1, f.now);
  await f.engine.tick(); await flush();
  t.mock.timers.tick(60000);
  assert.equal(store.load().runs.at(-1).status, "timed_out");
});

test("run history is bounded and corrupt storage is refused rather than overwritten", (t) => {
  const f = fixture(t); f.create();
  store.mutate((data) => { for (let i = 0; i < 250; i++) data.runs.push({ id: String(i), jobId: data.jobs[0].id, status: "completed", createdAt: new Date(f.now + i).toISOString() }); data.runs.push({ id: "active", status: "running", createdAt: new Date(f.now).toISOString() }); });
  assert.equal(store.load().runs.length, 201);
  assert.ok(store.load().runs.some((run) => run.id === "active"));
  fs.writeFileSync(store.file(), "{broken");
  assert.throws(() => f.create(), { code: "storage_unavailable" });
  assert.equal(fs.readFileSync(store.file(), "utf8"), "{broken");
});

test("a timeout retains ownership until the stopped CLI actually exits", async (t) => {
  const f = fixture(t); await f.engine.tick();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const job = f.create({ enabled: false, timeoutMinutes: 1 });
  f.manager.stopTerminal = (id) => { f.manager.getTerminal(id).state = "stopped"; };
  store.requestRun(job.id, f.dir, 1, f.now); await f.engine.tick(); await flush();
  f.advance(60000); t.mock.timers.tick(60000);
  assert.equal(store.load().runs[0].status, "timed_out");
  store.requestRun(job.id, f.dir, 1, f.now); await f.engine.tick(); await flush();
  assert.equal(f.launches.length, 1);
  assert.equal(store.load().runs.at(-1).status, "skipped");
  f.close();
  store.requestRun(job.id, f.dir, 1, f.now); await f.engine.tick(); await flush();
  assert.equal(f.launches.length, 2);
});

test("automatic cleanup bounds owned output records without removing personal terminals", async (t) => {
  const f = fixture(t); await f.engine.tick();
  f.terminals.set("personal", { id: "personal", state: "ended", taskMode: false, endedAt: "2026-11-29T00:00:00Z" });
  const job = f.create({ enabled: false });
  for (let i = 0; i < 23; i++) {
    store.requestRun(job.id, f.dir, 1, f.now); await f.engine.tick(); await flush(); f.close(`terminal-${i}`);
  }
  assert.equal(f.terminals.size, 21);
  assert.ok(f.terminals.has("personal"));
  assert.equal(f.terminals.has("terminal-0"), false);
});

test("removing a stopped output record cannot leave a permanent active claim", async (t) => {
  const f = fixture(t); await f.engine.tick();
  const job = f.create({ enabled: false });
  store.requestRun(job.id, f.dir, 1, f.now); await f.engine.tick(); await flush();
  f.terminals.delete("terminal-0"); // Clear ended records after another viewer clicked Stop.
  await f.engine.tick();
  assert.equal(store.load().runs[0].status, "running");
  f.advance(5000); await f.engine.tick();
  assert.equal(store.load().runs[0].status, "interrupted");
  store.requestRun(job.id, f.dir, 1, f.now); await f.engine.tick(); await flush();
  assert.equal(f.launches.length, 2);
});

test("storage lock contention cannot prevent timeout termination or lose its final status", async (t) => {
  const f = fixture(t); await f.engine.tick();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(console, "warn", () => {});
  const job = f.create({ enabled: false, timeoutMinutes: 1 });
  store.requestRun(job.id, f.dir, 1, f.now); await f.engine.tick(); await flush();
  const release = store.lock(store.file());
  try {
    f.advance(60000); t.mock.timers.tick(60000);
    assert.equal(f.manager.getTerminal("terminal-0").state, "stopped");
    assert.equal(store.load().runs[0].status, "running", "the locked store has not accepted the timeout yet");
  } finally { release(); }
  await f.engine.tick();
  assert.equal(store.load().runs[0].status, "timed_out");
});

test("timeout termination retries a transient stop failure on the next tick", async (t) => {
  const f = fixture(t); await f.engine.tick();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(console, "warn", () => {});
  const stop = f.manager.stopTerminal;
  let attempts = 0;
  f.manager.stopTerminal = (id) => { if (++attempts === 1) throw new Error("Temporary stop failure"); stop(id); };
  const job = f.create({ enabled: false, timeoutMinutes: 1 });
  store.requestRun(job.id, f.dir, 1, f.now); await f.engine.tick(); await flush();
  f.advance(60000); t.mock.timers.tick(60000);
  await f.engine.tick();
  assert.equal(attempts, 2);
  assert.equal(f.manager.getTerminal("terminal-0").state, "stopped");
  assert.equal(store.load().runs[0].status, "timed_out");
});

test("deleting schedules and their histories does not orphan owned terminal output", async (t) => {
  const f = fixture(t); await f.engine.tick();
  f.terminals.set("personal", { id: "personal", taskMode: false, state: "ended", endedAt: "2026-11-29T00:00:00Z" });
  for (let i = 0; i < 23; i++) {
    const job = f.create({ enabled: false });
    store.requestRun(job.id, f.dir, 1, f.now); await f.engine.tick(); await flush(); f.close(`terminal-${i}`);
    store.remove(job.id, f.dir, 1);
  }
  assert.equal(store.load().jobs.length, 0);
  assert.equal(store.load().runs.length, 0);
  assert.equal(f.terminals.size, 21);
  assert.ok(f.terminals.has("personal"));
  assert.equal(f.terminals.has("terminal-0"), false);
});
