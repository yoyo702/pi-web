/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { createOperationRecorder, createProfiler, summarizeProfile, MAX_OPERATIONS } = require("../memory-attribution.cjs");

test("operations locate the path, preserve signed resource changes and flag concurrent deltas", () => {
  let memory = { at: 0, heap: 100 * 1024 * 1024, external: 0, rss: 0, piSessions: 0 };
  const recorder = createOperationRecorder(() => ({ ...memory }));
  const start = recorder.begin("session.start");
  memory.heap += 20 * 1024 * 1024; memory.piSessions++;
  const nested = recorder.begin("models.load");
  memory.heap += 10 * 1024 * 1024; memory.at = 10;
  nested(); start(); start();
  const dispose = recorder.begin("session.dispose");
  memory.heap -= 5 * 1024 * 1024; memory.piSessions--; dispose(true);
  const report = recorder.report();
  assert.equal(report.recent.length, 3);
  assert.equal(report.recent[0].heapDeltaMB, 10);
  assert.equal(report.recent[1].heapDeltaMB, 30);
  assert.equal(report.recent[1].resources.piSessions, 1);
  assert.equal(report.recent[2].resources.piSessions, -1);
  assert.equal(report.recent[2].heapDecreased, true);
  assert.equal(report.recent[2].failed, true);
  assert.equal(report.recent[2].overlapping, false);
  assert.ok(report.recent.slice(0, 2).every((row) => row.overlapping));
  assert.match(report.recent[1].source, /rpc-manager.ts:startRpcSession/);
  report.recent[0].resources.piSessions = 999;
  assert.equal(recorder.report().recent[0].resources.piSessions, 0);
});

test("operation keys, active records and completed records stay bounded across repeated failures", () => {
  const recorder = createOperationRecorder(() => ({ at: 0, heap: 0, external: 0, rss: 0 }));
  for (let index = 0; index < 5000; index++) recorder.begin("skills.load")(true);
  const finishes = Array.from({ length: 1000 }, () => recorder.begin("session.prompt"));
  recorder.begin("private prompt /project/secret")();
  const report = recorder.report();
  assert.equal(report.recent.length, MAX_OPERATIONS);
  assert.equal(report.active.length, 128);
  assert.equal(report.skipped, 873);
  assert.equal(report.totals.length, 1);
  assert.equal(report.totals[0].failures, 5000);
  assert.doesNotMatch(JSON.stringify(report), /private|secret/);
  finishes.forEach((finish) => finish());
  assert.equal(recorder.report().active.length, 0);
});

test("profile summaries keep allocation stacks and redact outside paths, query strings and object data", () => {
  const result = summarizeProfile({ head: { callFrame: {}, children: [
    { selfSize: 200, callFrame: { url: "file:///workspace/lib/session-reader.ts?token=private", functionName: "loadAllSessions", lineNumber: 9, columnNumber: 2 }, children: [] },
    { selfSize: 100, callFrame: { url: "/Users/private/secrets.js", functionName: "untrusted[secret]" }, children: [], object: "secret object" },
  ] } }, "/workspace");
  assert.equal(result.totalSampledBytes, 300);
  assert.equal(result.topAllocations[0].file, "lib/session-reader.ts");
  assert.equal(result.topAllocations[0].line, 10);
  assert.equal(result.topAllocations[0].stack.length, 2);
  assert.doesNotMatch(JSON.stringify(result), /private|secret|Users|token|object/);
  assert.equal(result.topAllocations[1].file, "[external]");
});

test("a real 64 MiB child attributes retained allocations to their fixture function without a debug port", () => {
  const output = execFileSync(process.execPath, ["--max-old-space-size=64", join(__dirname, "fixtures/memory-allocation.cjs")], { timeout: 20_000, maxBuffer: 512 * 1024 });
  const profile = JSON.parse(output).last;
  assert.ok(!profile.error, profile.error);
  const rows = profile.topAllocations.filter((row) => row.file === "server/agents/fixtures/memory-allocation.cjs" && row.function === "allocateRetainedArrays");
  assert.ok(rows.length > 0, JSON.stringify(profile.topAllocations));
  assert.ok(rows.reduce((total, row) => total + row.sampledBytes, 0) > 16 * 1024 * 1024);
  assert.equal(profile.truncated, false);
});

function fakeSession({ startError = false, stopError = false, hangStop = false } = {}) {
  return { closed: 0, calls: [], late: null, connect() {}, disconnect() { this.closed++; },
    post(method, params, callback) {
      this.calls.push(method);
      if (method.endsWith("startSampling")) callback(startError ? new Error("private provider payload") : null, {});
      else if (hangStop) this.late = callback;
      else callback(stopError ? new Error("private heap contents") : null, { profile: { head: { callFrame: {}, children: [] } } });
    } };
}
test("one capture auto-stops, concurrent starts are rejected and returned reports cannot mutate stored data", async () => {
  const session = fakeSession();
  const profiler = createProfiler({ createSession: () => session });
  await assert.rejects(profiler.start(121), { status: 400 });
  await profiler.start(1);
  await assert.rejects(profiler.start(1), { status: 409 });
  await delay(1200);
  assert.equal(profiler.status().active, null);
  assert.equal(session.closed, 1);
  assert.deepEqual(session.calls, ["HeapProfiler.startSampling", "HeapProfiler.stopSampling"]);
  const report = profiler.status(); report.last.error = "caller mutation";
  assert.equal(profiler.status().last.error, undefined);
});

test("failed and timed-out inspector commands disconnect and late callbacks cannot replace a newer report", async () => {
  const bad = fakeSession({ startError: true });
  const failedStart = createProfiler({ createSession: () => bad });
  await assert.rejects(failedStart.start(1), /memory_profile_start_failed/);
  assert.equal(bad.closed, 1);
  assert.doesNotMatch(JSON.stringify(failedStart.status()), /private/);
  const hung = fakeSession({ hangStop: true }), fresh = fakeSession();
  let count = 0;
  const profiler = createProfiler({ createSession: () => count++ === 0 ? hung : fresh, commandTimeoutMs: 30 });
  await profiler.start(1);
  const stopping = profiler.stop();
  await delay(100);
  await stopping;
  assert.equal(hung.closed, 1);
  assert.equal(profiler.status().last.error, "memory_profile_stop_failed");
  await profiler.start(1); await profiler.stop();
  const saved = profiler.status();
  hung.late(null, { profile: { head: { selfSize: 999_999, callFrame: {}, children: [] } } });
  assert.deepEqual(profiler.status(), saved);
});

test("HMR shares operation history and the single capture rather than restarting it", async () => {
  const path = require.resolve("../memory-attribution.cjs");
  const first = require(path);
  const finish = first.beginOperation("models.load");
  delete require.cache[path];
  const second = require(path);
  assert.equal(second.report().operations.active.length, 1);
  finish();
  assert.equal(second.report().operations.active.length, 0);
  assert.equal(second.report().operations.recent.at(-1).name, "models.load");
  const expected = new Error("original task error");
  await assert.rejects(second.traceOperation("session.prompt", async () => { throw expected; }), (error) => error === expected);
  assert.equal(second.report().operations.recent.at(-1).failed, true);
});
