/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const assert = require("node:assert/strict");
const asyncHooks = require("node:async_hooks");
const { AsyncLocalStorage } = asyncHooks;
const inspector = require("node:inspector");
const guard = require("../../react-async-debugging.cjs");
globalThis.AsyncLocalStorage = AsyncLocalStorage;
const cold = process.argv[2] === "cold";
if (cold) guard.install();
require("next/dist/compiled/next-server/app-page-turbo.runtime.dev.js");
let otherEvents = 0, getterReads = 0;
const other = asyncHooks.createHook({ get init() { getterReads++; return () => { otherEvents++; }; } }).enable();
assert.equal(getterReads, 1, "The guard must not invoke unrelated callback getters twice");
const store = new AsyncLocalStorage();
const originalPost = inspector.Session.prototype.post;
inspector.Session.prototype.post = function(method, ...args) {
  assert.doesNotMatch(method, /HeapProfiler|Debugger|queryObjects/);
  return originalPost.call(this, method, ...args);
};
(async () => {
  global.gc();
  const baseline = process.memoryUsage().heapUsed;
  for (let i = 0; i < 50000; i++) await Promise.resolve(i);
  await new Promise((resolve) => setImmediate(resolve));
  global.gc();
  const beforeBytes = process.memoryUsage().heapUsed;
  const savedGc = global.gc;
  global.gc = () => { throw new Error("Diagnostics must not force GC"); };
  const before = await guard.inspect();
  const released = await guard.inspect({ release: !cold });
  global.gc = savedGc;
  const priorEvents = otherEvents;
  const preserved = await store.run({ marker: 42 }, async () => {
    await Promise.resolve(); return store.getStore().marker;
  });
  assert.equal(preserved, 42);
  assert.ok(otherEvents > priorEvents, "Application async hooks remain active");
  await new Promise((resolve) => setTimeout(resolve, 20));
  global.gc();
  const afterBytes = process.memoryUsage().heapUsed;
  const after = await guard.inspect();
  assert.equal(inspector.url(), undefined);
  other.disable();
  process.stdout.write(JSON.stringify({ before, released, after,
    growthMB: (beforeBytes - baseline) / 1048576, releasedMB: (beforeBytes - afterBytes) / 1048576, preserved }));
})().catch((error) => { process.stderr.write(error.stack); process.exitCode = 1; });
