/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// Numeric history only. Never retain sessions, requests, module exports or
// arbitrary caller objects in this long-lived recorder.
const v8 = require("node:v8");
const { createRequire } = require("node:module");
const { join } = require("node:path");
const MB = 1024 * 1024;
const INTERVAL_MS = 30_000;
const MAX_SAMPLES = 240;
const MAX_RECLAIMS = 120;
const LOG_INTERVAL_MS = 300_000;
const SAMPLE_FIELDS = ["at", "heapUsedMB", "heapLimitMB", "rssMB", "externalMB", "arrayBuffersMB",
  "oldSpaceMB", "largeObjectSpaceMB", "codeMB", "bytecodeMB", "sourceMB", "nativeContexts", "detachedContexts",
  "piSessions", "runningPiSessions", "pendingQuestionSessions", "queuedMessages", "piSubscribers",
  "runningSubscribers", "sessionEventSubscribers", "workspaceSubscribers", "authenticatedConnections",
  "readCacheEntries", "readCacheMB", "sessionDirectoryEntries", "sessionPathEntries", "modelCacheEntries",
  "loadedModules", "loadedNextBuildModules"];
const RECLAIM_FIELDS = ["at", "beforeHeapUsedMB", "afterHeapUsedMB", "releasedIdleSessions", "releasedCacheEntries"];
function numbers(value, fields) {
  const result = {};
  for (const field of fields) if (Number.isFinite(value?.[field]) && value[field] >= 0) result[field] = value[field];
  return result;
}
function count(value) { return Number.isFinite(value?.size) ? value.size : 0; }
function sampleMemory() {
  const memory = process.memoryUsage();
  const heap = v8.getHeapStatistics();
  const code = v8.getHeapCodeStatistics();
  const spaces = new Map(v8.getHeapSpaceStatistics().map((space) => [space.space_name, space.space_used_size]));
  const modules = Object.keys(createRequire(join(process.cwd(), "package.json")).cache);
  let running = 0, questions = 0, queued = 0, subscribers = 0, cacheBytes = 0;
  for (const session of globalThis.__piSessions?.values() ?? []) {
    if (session.isRunning?.()) running++;
    if (session.getPendingUiRequests?.().length) questions++;
    queued += session.inner?.pendingMessageCount || 0;
    subscribers += session.listeners?.length || 0;
  }
  for (const entry of globalThis.__piWebSessionFileCache?.values() ?? []) cacheBytes += entry.size || 0;
  const mib = (value) => Math.round((value || 0) / MB * 10) / 10;
  return { at: Date.now(), heapUsedMB: mib(memory.heapUsed), heapLimitMB: mib(heap.heap_size_limit), rssMB: mib(memory.rss),
    externalMB: mib(memory.external), arrayBuffersMB: mib(memory.arrayBuffers),
    oldSpaceMB: mib(spaces.get("old_space")), largeObjectSpaceMB: mib(spaces.get("large_object_space")),
    codeMB: mib(code.code_and_metadata_size), bytecodeMB: mib(code.bytecode_and_metadata_size), sourceMB: mib(code.external_script_source_size),
    nativeContexts: heap.number_of_native_contexts, detachedContexts: heap.number_of_detached_contexts,
    piSessions: count(globalThis.__piSessions), runningPiSessions: running, pendingQuestionSessions: questions, queuedMessages: queued,
    piSubscribers: subscribers, runningSubscribers: count(globalThis.__piRunningListeners), sessionEventSubscribers: count(globalThis.__piSessionEventListeners),
    workspaceSubscribers: count(globalThis.__piWebWorkspaceStatus?.listeners), authenticatedConnections: count(globalThis.__piWebAuthState?.connections),
    readCacheEntries: count(globalThis.__piWebSessionFileCache), readCacheMB: mib(cacheBytes),
    sessionDirectoryEntries: count(globalThis.__piSessionDirCache), sessionPathEntries: count(globalThis.__piSessionPathCache),
    modelCacheEntries: count(globalThis.__piModelsCacheState?.entries), loadedModules: modules.length,
    loadedNextBuildModules: modules.filter((file) => /[/\\]\.next[^/\\]*[/\\]/.test(file)).length };
}
function createRecorder() {
  const samples = [], reclaims = [];
  let lastReclaimAt = -1;
  return {
    record(sample, reclaim) {
      const point = numbers(sample, SAMPLE_FIELDS);
      if (Number.isFinite(point.at) && Number.isFinite(point.heapUsedMB)) {
        if (!samples.length || point.at - samples.at(-1).at >= INTERVAL_MS) {
          samples.push(point);
          if (samples.length > MAX_SAMPLES) samples.shift();
        }
      }
      const cleanup = numbers(reclaim, RECLAIM_FIELDS);
      if (Number.isFinite(cleanup.at) && cleanup.at > lastReclaimAt && Number.isFinite(cleanup.afterHeapUsedMB)) {
        reclaims.push({ ...cleanup, collected: reclaim.collected === true });
        lastReclaimAt = cleanup.at;
        if (reclaims.length > MAX_RECLAIMS) reclaims.shift();
      }
    },
    report() {
      const first = samples[0], last = samples.at(-1);
      const collected = reclaims.filter((entry) => entry.collected);
      return { intervalMs: INTERVAL_MS, maxSamples: MAX_SAMPLES,
        summary: { samples: samples.length, windowMs: last && first ? last.at - first.at : 0,
          heapGrowthMB: last && first ? Math.round((last.heapUsedMB - first.heapUsedMB) * 10) / 10 : 0,
          rssGrowthMB: last && first ? Math.round((last.rssMB - first.rssMB) * 10) / 10 : 0,
          postGcGrowthMB: collected.length > 1 ? Math.round((collected.at(-1).afterHeapUsedMB - collected[0].afterHeapUsedMB) * 10) / 10 : null },
        samples: samples.map((point) => ({ ...point })), reclaims: reclaims.map((entry) => ({ ...entry })) };
    },
  };
}
function state() {
  return globalThis.__piWebMemoryDiagnostics ??= { recorder: createRecorder(), timer: null, startedAt: Date.now(), lastLogAt: -Infinity };
}
function record() {
  const current = state();
  const sample = sampleMemory();
  // Reading the existing controller also works in a dev process whose CJS
  // cleanup implementation predates this recorder. Do not replace it.
  current.recorder.record(sample, globalThis.__piWebMemoryPressure?.status?.().lastReclaim);
  return sample;
}
function start() {
  const current = state();
  if (current.timer) return;
  record();
  current.timer = setInterval(() => {
    try {
      const sample = record();
      if (Date.now() - current.lastLogAt >= LOG_INTERVAL_MS) {
        current.lastLogAt = Date.now();
        console.info("[pi-web memory-sample]", JSON.stringify({ pid: process.pid, ...sample }));
      }
    } catch { console.warn("[pi-web memory-sample] sampling_failed"); }
  }, INTERVAL_MS);
  current.timer.unref();
}
function currentReport() {
  start();
  const current = record();
  return { version: 1, pid: process.pid, nodeVersion: process.version,
    mode: process.env.NODE_ENV || (process.argv.includes("dev") ? "development" : "production"),
    uptimeSeconds: Math.floor(process.uptime()), startedAt: state().startedAt,
    cleanupHistoryMode: globalThis.__piWebMemoryPressure?.diagnosticsVersion === 1 ? "complete" : "sampled",
    current, ...state().recorder.report(), attribution: require("./memory-attribution.cjs").report() };
}
function recordReclaim(reclaim) { state().recorder.record(undefined, reclaim); }
module.exports = { createRecorder, sampleMemory, start, currentReport, recordReclaim, INTERVAL_MS, MAX_SAMPLES, MAX_RECLAIMS };
