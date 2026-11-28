/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { createRecorder, sampleMemory, INTERVAL_MS, MAX_SAMPLES, MAX_RECLAIMS } = require("../memory-diagnostics.cjs");

test("numeric history stays bounded, rejects arbitrary contents and survives caller mutations", () => {
  const recorder = createRecorder();
  const sample = { at: 0, heapUsedMB: 100, rssMB: 200, path: "/private/path", contents: { secret: "private" } };
  recorder.record(sample);
  sample.heapUsedMB = 999;
  assert.equal(recorder.report().samples[0].heapUsedMB, 100);
  for (let index = 1; index < 5000; index++) {
    recorder.record({ ...sample, at: index * INTERVAL_MS, heapUsedMB: index, rssMB: index * 2 },
      { at: index * INTERVAL_MS, beforeHeapUsedMB: index + 1, afterHeapUsedMB: index,
        releasedIdleSessions: 0, releasedCacheEntries: 1, collected: true, contents: sample.contents });
  }
  const report = recorder.report();
  assert.equal(report.samples.length, MAX_SAMPLES);
  assert.equal(report.reclaims.length, MAX_RECLAIMS);
  assert.equal(report.summary.heapGrowthMB, MAX_SAMPLES - 1);
  assert.equal(report.summary.postGcGrowthMB, MAX_RECLAIMS - 1);
  assert.doesNotMatch(JSON.stringify(report), /private|secret|contents/);
  assert.ok(JSON.stringify(report).length < 256 * 1024);
  report.samples[0].heapUsedMB = -1; report.reclaims.length = 0;
  assert.ok(recorder.report().samples[0].heapUsedMB > 0);
  assert.equal(recorder.report().reclaims.length, MAX_RECLAIMS);
});

test("frequent reads do not multiply samples, cleanup deduplicates and failed GC is not a baseline", () => {
  const recorder = createRecorder();
  const point = (at) => ({ at, heapUsedMB: 100, rssMB: 200 });
  const gc = (at, value, collected = true) => ({ at, beforeHeapUsedMB: 200, afterHeapUsedMB: value, collected });
  recorder.record(point(0), gc(1, 100));
  for (let index = 0; index < 100; index++) recorder.record(point(index), gc(1, 100));
  recorder.record(point(INTERVAL_MS), gc(2, 130, false));
  assert.equal(recorder.report().summary.postGcGrowthMB, null);
  recorder.record(point(INTERVAL_MS + 1), gc(3, 110));
  assert.equal(recorder.report().samples.length, 2);
  assert.equal(recorder.report().reclaims.length, 3);
  assert.equal(recorder.report().summary.postGcGrowthMB, 10);
});

test("live sampler counts resources without retaining their data or changing active sessions", (t) => {
  const previous = globalThis.__piSessions;
  const entry = { isRunning: () => true, getPendingUiRequests: () => [{ text: "private question" }],
    inner: { pendingMessageCount: 2 }, listeners: [() => {}] };
  globalThis.__piSessions = new Map([["private-session", entry]]);
  t.after(() => { globalThis.__piSessions = previous; });
  const sample = sampleMemory();
  assert.equal(sample.runningPiSessions, 1);
  assert.equal(sample.pendingQuestionSessions, 1);
  assert.equal(sample.queuedMessages, 2);
  assert.equal(sample.piSubscribers, 1);
  assert.ok(Object.values(sample).every(Number.isFinite));
  assert.doesNotMatch(JSON.stringify(sample), /private|listeners|inner/);
  assert.equal(globalThis.__piSessions.get("private-session"), entry);
});

test("module reloads share one unreferenced sampling timer", (t) => {
  const file = require.resolve("../memory-diagnostics.cjs");
  const previousModule = require.cache[file];
  const previousState = globalThis.__piWebMemoryDiagnostics;
  delete globalThis.__piWebMemoryDiagnostics;
  t.after(() => {
    clearInterval(globalThis.__piWebMemoryDiagnostics?.timer);
    globalThis.__piWebMemoryDiagnostics = previousState;
    require.cache[file] = previousModule;
  });
  const original = require(file);
  original.start();
  const timer = globalThis.__piWebMemoryDiagnostics.timer;
  assert.equal(timer.hasRef(), false);
  delete require.cache[file];
  require(file).start();
  assert.equal(globalThis.__piWebMemoryDiagnostics.timer, timer);
  assert.equal(require(file).currentReport().samples.length, 1);
});

test("cleanup records each GC before the next periodic sample", async (t) => {
  const previous = globalThis.__piWebMemoryDiagnostics;
  delete globalThis.__piWebMemoryDiagnostics;
  t.after(() => { globalThis.__piWebMemoryDiagnostics = previous; });
  const { createMemoryPressureController } = require("../memory-pressure.cjs");
  let clock = 0, used = 95;
  const controller = createMemoryPressureController({ snapshot: () => ({ heapUsedMB: used, heapLimitMB: 100 }),
    now: () => clock, release: async () => ({ releasedIdleSessions: 1, releasedCacheEntries: 0 }),
    collect: async () => { used = 40; return true; }, warn() {} });
  await controller.reclaimNow();
  clock = 10000; used = 96;
  await controller.reclaimNow();
  const report = globalThis.__piWebMemoryDiagnostics.recorder.report();
  assert.equal(report.samples.length, 0);
  assert.equal(report.reclaims.length, 2);
  assert.deepEqual(report.reclaims.map((entry) => [entry.beforeHeapUsedMB, entry.afterHeapUsedMB]), [[95, 40], [96, 40]]);
});
