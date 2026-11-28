/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// React's development-only async timeline links completed operations through
// previous/awaited. An always-on agent server can retain millions of these
// nodes after the underlying Promises have gone away. Never disable ALS,
// application hooks, HMR, or actual agent work to release that debug history.
const asyncHooks = require("node:async_hooks");
const { Session } = require("node:inspector");
const GROUP = "pi-web-react-async-debug";
function isReactDebugHook(callbacks) {
  const source = (fn) => typeof fn === "function" ? Function.prototype.toString.call(fn) : "";
  // React supplies own data properties. Do not re-run arbitrary callback
  // getters after Node has already read them when creating an unrelated hook.
  const value = (key) => Object.getOwnPropertyDescriptor(callbacks ?? {}, key)?.value;
  try {
    const init = source(value("init"));
    return /pendingOperations\.get/.test(init) && /resolveOwner/.test(init)
      && /case\s+0\s*:\s*lastRanAwait\s*=\s*null/.test(source(value("before")))
      && /resolvePromiseOrAwaitNode/.test(source(value("promiseResolve")))
      && /pendingOperations\.delete/.test(source(value("destroy")));
  } catch { return false; }
}
function state() {
  return globalThis.__piReactAsyncDebugGuard ??= { installed: false, blockedHooks: 0, releasedHooks: 0, busy: false };
}
function install() {
  const current = state();
  if (current.installed) return;
  const original = asyncHooks.createHook;
  asyncHooks.createHook = function createHook(callbacks) {
    const hook = original(callbacks);
    if (isReactDebugHook(callbacks)) {
      current.blockedHooks++;
      Object.defineProperty(hook, "enable", { value() { return this; } });
    }
    return hook;
  };
  current.installed = true;
}

/** Inspect fixed Node/React debug roots, never the heap or user object values.
 * No queryObjects, debugger port, pause, heap snapshot, or forced collection.
 * release=true uses AsyncHook.disable() on positively identified React hooks
 * and clears only their private debug map and lastRanAwait reference.
 */
async function inspect({ release = false } = {}) {
  const current = state();
  if (current.busy) throw Object.assign(new Error("React async inspection is already running"), { status: 409 });
  current.busy = true;
  let session;
  let connected = false;
  const deadline = Date.now() + 10000;
  async function post(method, params = {}) {
    return new Promise((resolve, reject) => {
      const budget = method === "Runtime.releaseObjectGroup" ? 3000 : Math.min(3000, deadline - Date.now());
      if (budget <= 0) { reject(new Error("React async inspection timed out")); return; }
      const timer = setTimeout(() => reject(new Error("React async inspection timed out")), budget);
      timer.unref();
      try {
        session.post(method, params, (error, result) => {
          clearTimeout(timer);
          // Runtime evaluation exceptions are successful protocol responses;
          // ignoring exceptionDetails would falsely report a cleanup success.
          if (error || result?.exceptionDetails) reject(new Error("React async inspection unavailable"));
          else resolve(result);
        });
      } catch {
        clearTimeout(timer);
        reject(new Error("React async inspection unavailable"));
      }
    });
  }
  const props = async (object) => (await post("Runtime.getProperties", { objectId: object.objectId, ownProperties: true }));
  async function bindings(fn, names) {
    const scopes = (await props(fn)).internalProperties?.find((p) => p.name === "[[Scopes]]")?.value;
    if (!scopes?.objectId) return [];
    const result = [];
    for (const scope of (await props(scopes)).result.filter((p) => /^\d+$/.test(p.name))) {
      if (!scope.value?.objectId || scope.value.description === "Global") continue;
      for (const binding of (await props(scope.value)).result) {
        if (names.includes(binding.name) && !result.some((p) => p.name === binding.name)) result.push(binding);
      }
      if (result.length === names.length) break;
    }
    return result;
  }
  const call = async (object, functionDeclaration, args = []) => (await post("Runtime.callFunctionOn", {
    objectId: object.objectId, functionDeclaration, arguments: args.map((value) => value?.objectId ? { objectId: value.objectId } : { value }), returnByValue: true, silent: true,
  })).result?.value;
  try {
    session = new Session();
    session.connect(); connected = true;
    const enable = (await post("Runtime.evaluate", { expression: "process.getBuiltinModule('node:async_hooks').createHook({}).enable", objectGroup: GROUP, silent: true })).result;
    const hookArrays = (await bindings(enable, ["getHookArrays"])).find((p) => p.name === "getHookArrays")?.value;
    if (!hookArrays) throw new Error("Node async hook inspection is unsupported");
    const active = (await bindings(hookArrays, ["active_hooks"])).find((p) => p.name === "active_hooks")?.value;
    if (!active) throw new Error("Node async hook inspection is unsupported");
    const array = (await props(active)).result.find((p) => p.name === "array")?.value;
    if (!array) throw new Error("Node async hook inspection is unsupported");
    if (!await call(array, "function() { return this.length <= 128; }")) throw new Error("Node async hook inspection limit exceeded");
    const hooks = (await props(array)).result.filter((p) => /^\d+$/.test(p.name));
    const reports = [];
    for (const hook of hooks) {
      const fields = (await props(hook.value)).result;
      const init = fields.find((p) => p.name === "Symbol(init)")?.value;
      const before = fields.find((p) => p.name === "Symbol(before)")?.value;
      const destroy = fields.find((p) => p.name === "Symbol(destroy)")?.value;
      const resolve = fields.find((p) => /Symbol\(promiseResolve\)/.test(p.name))?.value;
      if (!init || !before || !destroy || !resolve) continue;
      const matches = await call(init, `function(before, destroy, resolved) {
        return (${isReactDebugHook.toString()})({init: this, before, destroy, promiseResolve: resolved});
      }`, [before, destroy, resolve]);
      if (!matches) continue;
      const scope = await bindings(init, ["pendingOperations", "lastRanAwait"]);
      const operations = scope.find((p) => p.name === "pendingOperations")?.value;
      const last = scope.find((p) => p.name === "lastRanAwait")?.value;
      if (!operations?.objectId || !scope.some((p) => p.name === "lastRanAwait")) throw new Error("React async debug roots unavailable");
      const report = await call(operations, `function(last) {
        const seen = new Set(), stack = []; const start = Date.now(); let links = 0;
        const visit = (node) => { if (node && !seen.has(node) && seen.size < 50000) { seen.add(node); stack.push(node); } };
        visit(last);
        for (const node of this.values()) { visit(node); if (seen.size >= 50000 || Date.now()-start > 50) break; }
        while (stack.length && seen.size < 50000 && Date.now()-start <= 50) {
          const node = stack.pop(); if (node.previous) { links++; visit(node.previous); } if (node.awaited) { links++; visit(node.awaited); }
        }
        return { trackedOperations: this.size, reachableDebugNodes: seen.size, debugLinks: links, truncated: stack.length > 0, released: false };
      }`, [last?.objectId ? last : null]);
      if (release) {
        const released = await call(operations, `function(hook, before) {
          const marker = Symbol(); Map.prototype.set.call(this, marker, { tag: 0, end: -1 });
          try {
            before(marker);
            hook.disable();
            Map.prototype.clear.call(this);
            return true;
          } finally { Map.prototype.delete.call(this, marker); }
        }`, [hook.value, before]);
        if (released !== true) throw new Error("React async debug release unconfirmed");
        report.released = true; current.releasedHooks++;
      }
      reports.push(report);
    }
    if (release) install();
    return { installed: current.installed, blockedHooks: current.blockedHooks, releasedHooks: current.releasedHooks, hooks: reports };
  } catch { throw new Error("React async inspection unavailable"); }
  finally {
    try {
      if (connected) {
        try { await post("Runtime.releaseObjectGroup", { objectGroup: GROUP }); } catch { /* disconnect releases diagnostic roots too */ }
      }
    } finally {
      try { session?.disconnect(); } catch { /* never leave the diagnostics lock held */ }
      current.busy = false;
    }
  }
}
module.exports = { install, inspect, isReactDebugHook };
