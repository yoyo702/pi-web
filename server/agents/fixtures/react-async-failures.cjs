/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const assert = require("node:assert/strict");
const inspector = require("node:inspector");
const { AsyncLocalStorage, createHook } = require("node:async_hooks");
const mode = process.argv[2];
let fault = true;
let late;
const OriginalSession = inspector.Session;
const originalPost = OriginalSession.prototype.post;
const originalDisconnect = OriginalSession.prototype.disconnect;
let connections = 0, disconnections = 0;
inspector.Session = class extends OriginalSession {
  constructor() {
    if (mode === "constructor" && fault) { fault = false; throw new Error("private constructor details"); }
    super();
  }
  connect() { super.connect(); connections++; }
  disconnect() {
    originalDisconnect.call(this); disconnections++;
    if (mode === "disconnect" && fault) { fault = false; throw new Error("private disconnect details"); }
  }
  post(method, params, callback) {
    if (mode === "timeout" && fault && method === "Runtime.evaluate") {
      fault = false; late = callback; return;
    }
    if (["exception", "unconfirmed"].includes(mode) && fault && method === "Runtime.callFunctionOn" && /\.disable\(\)/.test(params.functionDeclaration)) {
      fault = false;
      const functionDeclaration = mode === "exception" ? "function() { throw new Error('private evaluation details'); }" : "function() { return false; }";
      return originalPost.call(this, method, { ...params, functionDeclaration }, callback);
    }
    return originalPost.call(this, method, params, callback);
  }
};
const guard = require("../../react-async-debugging.cjs");
const extraHooks = mode === "overflow" ? Array.from({ length: 130 }, () => createHook({ init() {} }).enable()) : [];
if (["exception", "unconfirmed", "overflow"].includes(mode)) {
  globalThis.AsyncLocalStorage = AsyncLocalStorage;
  require("next/dist/compiled/next-server/app-page-turbo.runtime.dev.js");
}
(async () => {
  if (mode === "constructor") {
    await assert.rejects(guard.inspect(), /inspection unavailable/);
  } else if (["exception", "unconfirmed"].includes(mode)) {
    await assert.rejects(guard.inspect({ release: true }), /inspection unavailable/);
    const retained = await guard.inspect();
    assert.equal(retained.releasedHooks, 0, "A thrown cleanup must never count as released");
    assert.equal(retained.hooks.length, 1, "A rejected cleanup leaves the existing hook available for retry");
    const retried = await guard.inspect({ release: true });
    assert.equal(retried.releasedHooks, 1);
    assert.deepEqual((await guard.inspect()).hooks, []);
  } else if (mode === "timeout") {
    // Keep this child alive while the production command deadline is unref'ed.
    const keepAlive = setInterval(() => {}, 1000);
    try {
      const pending = guard.inspect();
      await assert.rejects(guard.inspect(), { status: 409 });
      await assert.rejects(pending, /inspection unavailable/);
    }
    finally { clearInterval(keepAlive); }
    await guard.inspect();
    late(null, { result: { type: "undefined" } });
  } else if (mode === "overflow") {
    try { await assert.rejects(guard.inspect({ release: true }), /inspection unavailable/); }
    finally { extraHooks.forEach((hook) => hook.disable()); }
    assert.equal((await guard.inspect()).releasedHooks, 0);
    assert.equal((await guard.inspect({ release: true })).releasedHooks, 1);
  } else await guard.inspect();
  assert.equal(globalThis.__piReactAsyncDebugGuard.busy, false);
  await guard.inspect();
  assert.equal(connections, disconnections);
  assert.equal(inspector.url(), undefined);
  process.stdout.write(JSON.stringify({ recovered: true, connections, disconnections }));
})().catch((error) => { process.stderr.write(error.stack); process.exitCode = 1; });
