/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { execFileSync } = require("node:child_process");
const { memorySnapshot, createMemoryPressureController, canStartWork } = require("../memory-pressure.cjs");

test("pressure cleanup releases read cache and idle resources without clearing live writers", async () => {
  const previous = globalThis.__piWebSessionFileCache;
  const live = globalThis.__piSessions;
  const cache = new Map([["file", { entries: ["history"] }]]);
  globalThis.__piWebSessionFileCache = cache;
  globalThis.__piSessions = new Map([["session", { alive: true }]]);
  let sample = { heapUsedMB: 50, heapLimitMB: 100 };
  const warnings = [];
  const pressure = createMemoryPressureController({ snapshot: () => sample, collect: async () => false,
    warn: (...args) => warnings.push(JSON.parse(args[1])) });
  try {
    assert.equal(await pressure.checkPressure(), false);
    assert.equal(cache.size, 1);
    sample = { heapUsedMB: 85, heapLimitMB: 100 };
    assert.equal(await pressure.checkPressure(), true);
    assert.equal(cache.size, 0);
    assert.equal(globalThis.__piSessions.size, 1);
    assert.equal(warnings[0].releasedCacheEntries, 1);
    assert.equal(warnings[0].releasedIdleSessions, 0);
    assert.equal(warnings[0].collected, false);
    assert.equal(warnings[0].acceptingNewWork, true);
    const counters = memorySnapshot();
    assert.ok(counters.heapLimitMB > 0);
    assert.equal(counters.piSessions, 1);
  } finally { globalThis.__piWebSessionFileCache = previous; globalThis.__piSessions = live; }
});

test("75% cleans idle resources; 85% requests collection; 90% after reclamation pauses work", async () => {
  let used = 74, releases = 0, collections = 0;
  const pressure = createMemoryPressureController({ snapshot: () => ({ heapUsedMB: used, heapLimitMB: 100 }),
    release: async () => { releases++; return {}; }, collect: async () => { collections++; return true; }, warn() {} });
  assert.equal(await pressure.checkPressure(), false);
  assert.equal(releases, 0);
  used = 75;
  assert.equal(await pressure.checkPressure(), true);
  assert.equal(releases, 1);
  assert.equal(collections, 0);
  used = 85;
  assert.equal((await pressure.prepareForWork()).allowed, true);
  assert.equal(collections, 1);
  assert.equal(canStartWork({ heapUsedMB: 89, heapLimitMB: 100 }), true);
  assert.equal(canStartWork({ heapUsedMB: 90, heapLimitMB: 100 }), false);
});

test("a pre-collection high sample cannot permanently block recoverable work", async () => {
  let used = 94;
  const order = [];
  const pressure = createMemoryPressureController({ snapshot: () => ({ heapUsedMB: used, heapLimitMB: 100 }),
    release: async () => { await Promise.resolve(); order.push("disposed"); return {}; },
    collect: async () => { order.push("collected"); used = 45; return true; }, warn() {} });
  assert.equal((await pressure.prepareForWork()).allowed, true);
  assert.deepEqual(order, ["disposed", "collected"]);
});

test("critical pressure and explicit cleanup skip only the idle grace period", async () => {
  const calls = [];
  let used = 76;
  const pressure = createMemoryPressureController({ snapshot: () => ({ heapUsedMB: used, heapLimitMB: 100 }),
    release: async (options) => { calls.push(options); return { releasedIdleSessions: 1 }; },
    collect: async () => { used = 40; return true; }, warn() {} });
  await pressure.checkPressure();
  assert.notEqual(calls[0]?.urgent, true);
  used = 92;
  await pressure.reclaimNow();
  assert.equal(calls[1].urgent, true);
  const status = pressure.status();
  assert.equal(status.acceptingNewWork, true);
  assert.equal(status.reclaiming, false);
  assert.equal(status.lastReclaim.beforeHeapUsedMB, 92);
  assert.equal(status.lastReclaim.afterHeapUsedMB, 40);
  assert.equal(status.lastReclaim.releasedIdleSessions, 1);
});

test("explicit and admission cleanup share the in-flight collection and cooldown", async () => {
  let finish, collections = 0;
  const gate = new Promise((resolve) => { finish = resolve; });
  const pressure = createMemoryPressureController({ snapshot: () => ({ heapUsedMB: 94, heapLimitMB: 100 }),
    release: async () => { await gate; return {}; }, collect: async () => { collections++; return true; }, warn() {} });
  const manual = pressure.reclaimNow();
  const submission = pressure.prepareForWork();
  assert.equal(pressure.status().reclaiming, true);
  finish();
  await Promise.all([manual, submission]);
  await pressure.reclaimNow();
  assert.equal(collections, 1);
});

test("concurrent submissions share collection and sustained pressure is retried after a bounded cooldown", async () => {
  let used = 94, clock = 0, collections = 0, finish;
  const gate = new Promise((resolve) => { finish = resolve; });
  const pressure = createMemoryPressureController({ snapshot: () => ({ heapUsedMB: used, heapLimitMB: 100 }),
    now: () => clock, release: async () => { await gate; return {}; },
    collect: async () => { collections++; if (collections > 1) used = 40; return true; }, warn() {} });
  const waiting = Array.from({ length: 20 }, () => pressure.prepareForWork());
  finish();
  assert.ok((await Promise.all(waiting)).every((result) => !result.allowed));
  assert.equal(collections, 1);
  used = 89;
  assert.equal((await pressure.prepareForWork()).allowed, true);
  used = 94;
  assert.equal((await pressure.prepareForWork()).allowed, false);
  assert.equal(collections, 1);
  clock = 10_000;
  assert.equal((await pressure.prepareForWork()).allowed, true);
  assert.equal(collections, 2);
});

test("an unavailable or failing collector does not restore the old 85% hard gate", async () => {
  for (const collect of [async () => false, async () => { throw new Error("collection unavailable"); }]) {
    const pressure = createMemoryPressureController({ snapshot: () => ({ heapUsedMB: 87, heapLimitMB: 100 }),
      release: async () => ({}), collect, warn() {} });
    assert.equal((await pressure.prepareForWork()).allowed, true);
  }
});

test("real async major GC reclaims discarded history before deciding whether a request can run", () => {
  const script = `
    const assert = require('node:assert/strict');
    const {createMemoryPressureController} = require('./server/memory-pressure.cjs');
    const cache = new Map([['discardable', Array(4500000).fill(1)]]);
    const snapshot = () => ({heapUsedMB: process.memoryUsage().heapUsed / 1024 / 1024, heapLimitMB: 40});
    const before = snapshot().heapUsedMB;
    assert.ok(before > 36);
    const pressure = createMemoryPressureController({snapshot, release: async () => {cache.clear(); return {};}, warn() {}});
    pressure.prepareForWork().then(result => {
      assert.equal(result.allowed, true);
      assert.ok(before - result.snapshot.heapUsedMB > 25);
      process.stdout.write('recovered');
    }).catch(error => {console.error(error); process.exitCode = 1;});
  `;
  assert.equal(execFileSync(process.execPath, ["--expose-gc", "--max-old-space-size=64", "-e", script], {
    cwd: require("node:path").resolve(__dirname, "../.."), encoding: "utf8", timeout: 10_000,
  }), "recovered");
});
