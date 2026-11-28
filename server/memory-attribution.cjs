/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const { Session } = require("node:inspector");
const { relative, isAbsolute } = require("node:path");
const { fileURLToPath } = require("node:url");
const MB = 1024 * 1024;
const MAX_OPERATIONS = 200;
// Fixed labels and source locations only; never use URLs, cwd, session ids or
// command arguments as keys in this process-lifetime store.
const SOURCES = Object.freeze({
  "session.start": "lib/rpc-manager.ts:startRpcSession",
  "session.dispose": "lib/rpc-manager.ts:destroy",
  "session.prompt": "lib/rpc-manager.ts:AgentSessionWrapper.sendCommand",
  "resources.load": "lib/rpc-manager.ts:createAgentSessionServices",
  "resources.reload": "lib/rpc-manager.ts:performReload",
  "session.list": "lib/session-reader.ts:loadAllSessions",
  "session.read": "lib/session-file-cache.ts:openSessionForRead",
  "models.load": "app/api/models/route.ts:loadModels",
  "skills.load": "lib/skills-service.ts:loadSkillsWithInstallInfo",
  ...Object.fromEntries(["prompt", "steer", "follow_up", "bash", "fork", "fork_current", "navigate_tree", "compact", "recover_context", "reload"]
    .map((name) => [`command.${name}`, "lib/rpc-manager.ts:AgentSessionWrapper.send"])),
});
function snapshot() {
  const memory = process.memoryUsage();
  const size = (value) => value?.size || 0;
  let runningPiSessions = 0;
  for (const session of globalThis.__piSessions?.values() || []) if (session.isRunning?.()) runningPiSessions++;
  return { at: Date.now(), heap: memory.heapUsed, external: memory.external, rss: memory.rss,
    runningPiSessions,
    piSessions: size(globalThis.__piSessions), readCacheEntries: size(globalThis.__piWebSessionFileCache),
    modelCacheEntries: size(globalThis.__piModelsCacheState?.entries),
    runningSubscribers: size(globalThis.__piRunningListeners), sessionEventSubscribers: size(globalThis.__piSessionEventListeners),
    workspaceSubscribers: size(globalThis.__piWebWorkspaceStatus?.listeners) };
}
const round = (value) => Math.round(value * 100) / 100;
function createOperationRecorder(read = snapshot, onCompleted = () => {}) {
  const recent = [], totals = new Map(), active = new Map();
  let sequence = 0, skipped = 0;
  return {
    begin(name) {
      if (!Object.hasOwn(SOURCES, name) || active.size >= 128) { skipped++; return () => {}; }
      const before = read(), id = ++sequence;
      const overlappingAtStart = active.size > 0;
      active.set(id, { id, name, source: SOURCES[name], startedAt: before.at });
      let finished = false;
      return (failed = false) => {
        if (finished) return;
        finished = true;
        active.delete(id);
        const after = read();
        const resources = {};
        for (const key of Object.keys(before)) if (!["at", "heap", "external", "rss"].includes(key)) resources[key] = after[key] - before[key];
        const heapDelta = (after.heap - before.heap) / MB;
        const row = { name, source: SOURCES[name], startedAt: before.at, endedAt: after.at, durationMs: after.at - before.at,
          heapDeltaMB: round(heapDelta), externalDeltaMB: round((after.external - before.external) / MB),
          rssDeltaMB: round((after.rss - before.rss) / MB), overlapping: overlappingAtStart || sequence !== id,
          backgroundPiActive: before.runningPiSessions > 0 || after.runningPiSessions > 0,
          heapDecreased: heapDelta < 0, failed: failed === true, resources };
        recent.push(row);
        if (recent.length > MAX_OPERATIONS) recent.shift();
        const total = totals.get(name) || { name, source: SOURCES[name], count: 0, failures: 0, overlapping: 0,
          netHeapMB: 0, positiveHeapMB: 0, maxHeapMB: 0, durationMs: 0 };
        total.count++; total.failures += Number(row.failed); total.overlapping += Number(row.overlapping);
        total.netHeapMB = round(total.netHeapMB + heapDelta);
        total.positiveHeapMB = round(total.positiveHeapMB + Math.max(0, heapDelta));
        total.maxHeapMB = round(Math.max(total.maxHeapMB, heapDelta)); total.durationMs += row.durationMs;
        totals.set(name, total);
        try { onCompleted(row); } catch { /* diagnostics cannot fail the operation */ }
      };
    },
    report() {
      return { maxRecent: MAX_OPERATIONS, skipped, active: Array.from(active.values(), (row) => ({ ...row })),
        totals: Array.from(totals.values(), (row) => ({ ...row })).sort((a, b) => b.positiveHeapMB - a.positiveHeapMB),
        recent: recent.map((row) => ({ ...row, resources: { ...row.resources } })) };
    },
  };
}

function frameLocation(frame, root) {
  let url = String(frame?.url || "").split(/[?#]/, 1)[0];
  try {
    if (url.startsWith("file://")) url = fileURLToPath(url);
    // Next dev's inspector frames may identify source files or generated
    // bundles. Preserve the generated location; do not invent source-map lines.
    url = url.replace(/^.*?\[project\]\//, "").replace(/^webpack-internal:\/\/\/[^]*?\/\.\//, "");
    if (isAbsolute(url)) {
      const local = relative(root, url);
      const dependency = url.lastIndexOf("/node_modules/");
      url = dependency >= 0 ? url.slice(dependency + 1) : local.startsWith("..") || isAbsolute(local) ? "[external]" : local;
    }
  } catch { url = "[external]"; }
  if (!/^(?:node:|node_modules\/|lib\/|app\/|server\/|scripts\/|\.next[^/]*\/|tests?\/)/.test(url)) url = url ? "[external]" : "[native]";
  url = url.replaceAll("\\", "/").slice(0, 240);
  const name = String(frame?.functionName || "(anonymous)");
  return { file: url, function: /^[\w$ .:<>()/\-]{1,120}$/.test(name) ? name : "(anonymous)",
    line: Number.isInteger(frame?.lineNumber) ? Math.max(0, frame.lineNumber + 1) : 0,
    column: Number.isInteger(frame?.columnNumber) ? Math.max(0, frame.columnNumber + 1) : 0 };
}
function summarizeProfile(profile, root = process.cwd()) {
  const rows = new Map(), files = new Map();
  const pending = [{ node: profile?.head, stack: [] }];
  let visited = 0, totalBytes = 0, truncated = false;
  while (pending.length && visited < 100_000) {
    const { node, stack } = pending.pop();
    if (!node) continue;
    visited++;
    const frame = frameLocation(node.callFrame, root);
    const trace = [...stack.slice(-7), frame];
    const bytes = Number.isFinite(node.selfSize) && node.selfSize > 0 ? node.selfSize : 0;
    totalBytes += bytes;
    if (bytes) {
      const key = JSON.stringify(trace);
      if (rows.has(key)) rows.get(key).sampledBytes += bytes;
      else if (rows.size < 2048) rows.set(key, { ...frame, sampledBytes: bytes, stack: trace });
      else truncated = true;
      if (files.has(frame.file)) files.set(frame.file, files.get(frame.file) + bytes);
      else if (files.size < 256) files.set(frame.file, bytes);
      else truncated = true;
    }
    // Bound our traversal too, even if a future V8 changes the profile shape.
    for (const child of node.children || []) {
      if (pending.length >= 100_000) { truncated = true; break; }
      pending.push({ node: child, stack: trace });
    }
  }
  return { totalSampledBytes: totalBytes, visitedNodes: visited, truncated: truncated || pending.length > 0,
    topAllocations: [...rows.values()].sort((a, b) => b.sampledBytes - a.sampledBytes).slice(0, 100),
    topFiles: [...files].map(([file, sampledBytes]) => ({ file, sampledBytes })).sort((a, b) => b.sampledBytes - a.sampledBytes).slice(0, 50) };
}
function diagnosticError(code, status = 500) { return Object.assign(new Error(code), { code, status }); }
function createProfiler({ createSession = () => new Session(), commandTimeoutMs = 5000 } = {}) {
  let active = null, last = null;
  function post(capture, method, params = {}) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(diagnosticError("memory_profile_command_timeout")), commandTimeoutMs);
      timeout.unref();
      try {
        capture.session.post(method, params, (error, result) => {
          clearTimeout(timeout);
          if (error) reject(diagnosticError("memory_profile_command_failed")); else resolve(result);
        });
      } catch { clearTimeout(timeout); reject(diagnosticError("memory_profile_command_failed")); }
    });
  }
  function close(capture) {
    clearTimeout(capture.timer);
    try { capture.session.disconnect(); } catch { /* already disconnected */ }
    if (active === capture) active = null;
  }
  const api = {
    status() {
      return { active: active ? { phase: active.phase, startedAt: active.startedAt, deadlineAt: active.deadlineAt,
        samplingIntervalBytes: active.samplingIntervalBytes } : null,
      last: last ? JSON.parse(JSON.stringify(last)) : null };
    },
    async start(durationSeconds = 60) {
      if (!Number.isInteger(durationSeconds) || durationSeconds < 1 || durationSeconds > 120) throw diagnosticError("durationSeconds must be an integer from 1 to 120", 400);
      if (active) throw diagnosticError("memory_profile_already_running", 409);
      const capture = { session: createSession(), phase: "starting", startedAt: Date.now(), deadlineAt: Date.now() + durationSeconds * 1000,
        samplingIntervalBytes: MB, timer: null, stopping: null };
      active = capture;
      try {
        capture.session.connect();
        await post(capture, "HeapProfiler.startSampling", { samplingInterval: capture.samplingIntervalBytes });
        capture.phase = "sampling";
        capture.timer = setTimeout(() => { void api.stop().catch(() => {}); }, Math.max(1, capture.deadlineAt - Date.now()));
        capture.timer.unref();
        return api.status();
      } catch {
        last = { startedAt: capture.startedAt, endedAt: Date.now(), error: "memory_profile_start_failed" };
        close(capture);
        throw diagnosticError("memory_profile_start_failed");
      }
    },
    async stop() {
      const capture = active;
      if (!capture) return api.status();
      if (capture.phase === "starting") throw diagnosticError("memory_profile_starting", 409);
      if (capture.stopping) return capture.stopping;
      capture.phase = "stopping";
      clearTimeout(capture.timer);
      capture.stopping = (async () => {
        try {
          const { profile } = await post(capture, "HeapProfiler.stopSampling");
          last = { startedAt: capture.startedAt, endedAt: Date.now(), samplingIntervalBytes: capture.samplingIntervalBytes,
            ...summarizeProfile(profile) };
        } catch {
          last = { startedAt: capture.startedAt, endedAt: Date.now(), error: "memory_profile_stop_failed" };
        } finally { close(capture); }
        return api.status();
      })();
      return capture.stopping;
    },
  };
  return api;
}
function state() {
  if (!globalThis.__piWebMemoryAttribution) {
    const lastLog = new Map();
    const operations = createOperationRecorder(snapshot, (row) => {
      if (row.heapDeltaMB < 16 || row.endedAt - (lastLog.get(row.name) ?? -Infinity) < 30_000) return;
      lastLog.set(row.name, row.endedAt);
      console.info("[pi-web memory-operation]", JSON.stringify({ pid: process.pid, ...row }));
    });
    globalThis.__piWebMemoryAttribution = { startedAt: Date.now(), operations, profiler: createProfiler() };
  }
  return globalThis.__piWebMemoryAttribution;
}
// Diagnostic failures must never change task settlement or mask its error.
function beginOperation(name) {
  try {
    const finish = state().operations.begin(name);
    return (failed = false) => { try { finish(failed); } catch { /* best effort */ } };
  } catch { return () => {}; }
}
async function traceOperation(name, callback) {
  const finish = beginOperation(name);
  try { const result = await callback(); finish(); return result; }
  catch (error) { finish(true); throw error; }
}
function traceSync(name, callback) {
  const finish = beginOperation(name);
  try { const result = callback(); finish(); return result; }
  catch (error) { finish(true); throw error; }
}
function report() {
  return { version: 1, pid: process.pid, startedAt: state().startedAt,
    interpretation: { operations: "Process-wide before/after deltas; concurrent work and GC can affect them. overlapping counts tracked operations only; backgroundPiActive flags running Pi tasks. Totals overlap and must not be added together.",
      allocations: "Estimated live JS allocations since capture began, grouped by allocation stack. Not retaining paths or pre-existing objects; excludes native/Buffer payload memory. Generated locations are not source-mapped." },
    operations: state().operations.report(), profile: state().profiler.status() };
}
module.exports = { beginOperation, traceOperation, traceSync, report,
  startProfile: (seconds) => state().profiler.start(seconds), stopProfile: () => state().profiler.stop(),
  createOperationRecorder, createProfiler, summarizeProfile, MAX_OPERATIONS };
