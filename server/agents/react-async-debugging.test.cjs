/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { join } = require("node:path");
const { isReactDebugHook } = require("../react-async-debugging.cjs");
const run = (mode) => JSON.parse(execFileSync(process.execPath, ["--expose-gc", "--max-old-space-size=128", join(__dirname, "fixtures/react-async-retention.cjs"), mode], { timeout: 15000, maxBuffer: 100000 }));
test("only React's specific debug timeline matches the guard", () => {
  for (const callbacks of [undefined, {}, { init() {}, destroy() {}, promiseResolve() {} },
    { init() { /* pendingOperations.get resolveOwner */ }, destroy() {} },
    { init() { /* pendingOperations.get resolveOwner */ }, before() {},
      promiseResolve() { /* resolvePromiseOrAwaitNode */ }, destroy() { /* pendingOperations.delete */ } }]) assert.equal(isReactDebugHook(callbacks), false);
});
test("matching never invokes arbitrary callback getters", () => {
  let reads = 0;
  assert.equal(isReactDebugHook({ get init() { reads++; throw new Error("must not run twice"); } }), false);
  assert.equal(reads, 0);
});
test("an existing React debug history is located and released while ALS and other hooks keep working", () => {
  const result = run("hot");
  assert.ok(result.before.hooks[0].reachableDebugNodes >= 10000);
  assert.equal(result.before.releasedHooks, 0, "Read-only inspection must not disable hooks");
  assert.equal(result.released.releasedHooks, 1);
  assert.ok(result.released.hooks.every((hook) => hook.released));
  assert.deepEqual(result.after.hooks, []);
  assert.ok(result.releasedMB > 8, JSON.stringify(result));
  assert.equal(result.preserved, 42);
});
test("startup prevents unbounded completed-Promise debugging history without disabling normal development", () => {
  const result = run("cold");
  assert.ok(result.after.blockedHooks >= 1);
  assert.deepEqual(result.before.hooks, []);
  assert.ok(result.growthMB < 8, JSON.stringify(result));
  assert.equal(result.preserved, 42);
});

for (const mode of ["constructor", "disconnect", "exception", "unconfirmed", "timeout", "overflow"]) {
  test(`React diagnostics recover from ${mode} failures without falsely reporting a release`, () => {
    const result = JSON.parse(execFileSync(process.execPath, [join(__dirname, "fixtures/react-async-failures.cjs"), mode], { timeout: 15000, maxBuffer: 100000, stdio: ["ignore", "pipe", "pipe"] }));
    assert.equal(result.recovered, true);
  });
}
