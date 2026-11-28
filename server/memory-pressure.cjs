/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const v8 = require("node:v8");
const MB = 1024 * 1024;
const CLEANUP_RATIO = 0.75;
const RECLAIM_RATIO = 0.85;
const ADMISSION_RATIO = 0.90;
const COLLECTION_INTERVAL_MS = 10_000;
const SAMPLE_MS = 5_000;

function memorySnapshot() {
  const memory = process.memoryUsage();
  let runningPiSessions = 0;
  let pendingUiPiSessions = 0;
  for (const session of globalThis.__piSessions?.values() ?? []) {
    if (session.isRunning?.()) runningPiSessions++;
    if (session.getPendingUiRequests?.().length) pendingUiPiSessions++;
  }
  return { pid: process.pid, uptimeSeconds: Math.floor(process.uptime()),
    heapUsedMB: Math.round(memory.heapUsed / MB), heapLimitMB: Math.round(v8.getHeapStatistics().heap_size_limit / MB),
    rssMB: Math.round(memory.rss / MB), externalMB: Math.round(memory.external / MB), arrayBuffersMB: Math.round(memory.arrayBuffers / MB),
    piSessions: globalThis.__piSessions?.size ?? 0,
    runningPiSessions, pendingUiPiSessions,
    sessionFileCacheEntries: globalThis.__piWebSessionFileCache?.size ?? 0,
    gcAvailable: typeof globalThis.gc === "function",
  };
}

async function releaseIdleResources({ urgent = false } = {}) {
  // This cache belongs to read-only browsing, not the live SDK writers.
  // Dropping it changes no session files or running tasks.
  const releasedCacheEntries = globalThis.__piWebSessionFileCache?.size ?? 0;
  globalThis.__piWebSessionFileCache?.clear();
  let releasedIdleSessions = 0;
  // The wrapper owns the synchronous eligibility check and normal shutdown.
  // Never clear this registry: active writers and pending questions must survive.
  for (const session of [...(globalThis.__piSessions?.values() ?? [])]) {
    try {
      if (session.tryReleaseForMemoryPressure?.(Date.now(), urgent ? 0 : 60_000)) releasedIdleSessions += 1;
    } catch (error) {
      console.error("[pi-web memory-pressure] idle cleanup failed", error);
    }
  }
  // Shutdown handlers can retain the SDK history until dispose has finished.
  // Finish releasing those references before asking V8 to collect them.
  await Promise.allSettled([...(globalThis.__piStopLocks?.values() ?? [])]);
  return { releasedCacheEntries, releasedIdleSessions };
}

function canStartWork(snapshot = memorySnapshot()) {
  return snapshot.heapUsedMB < snapshot.heapLimitMB * ADMISSION_RATIO;
}

async function collectGarbage() {
  if (typeof globalThis.gc !== "function") return false;
  await globalThis.gc({ type: "major", execution: "async" });
  return true;
}

function createMemoryPressureController({ snapshot = memorySnapshot, release = releaseIdleResources,
  collect = collectGarbage, now = Date.now, warn = console.warn } = {}) {
  let reclaiming = null;
  let lastCollectionAt = -Infinity;
  let lastWarningAt = -Infinity;
  let lastReclaim = null;
  const status = () => {
    const current = snapshot();
    return { ...current, sampledAt: now(), acceptingNewWork: canStartWork(current),
      pressure: current.heapUsedMB >= current.heapLimitMB * RECLAIM_RATIO ? "high"
        : current.heapUsedMB >= current.heapLimitMB * CLEANUP_RATIO ? "elevated" : "normal",
      reclaiming: !!reclaiming, lastReclaim };
  };
  const report = (before, after, released, collected, error) => {
    if (now() - lastWarningAt < 60_000) return;
    lastWarningAt = now();
    warn("[pi-web memory-pressure]", JSON.stringify({ ...after, ...released,
      action: "released_idle_resources", beforeHeapUsedMB: before.heapUsedMB,
      collected, collectionError: error, acceptingNewWork: canStartWork(after) }));
  };
  const reclaim = () => {
    if (reclaiming) return reclaiming;
    if (now() - lastCollectionAt < COLLECTION_INTERVAL_MS) return Promise.resolve();
    reclaiming = (async () => {
      const before = snapshot();
      const released = await release({ urgent: true });
      let collected = false;
      let error;
      try { collected = await collect(); }
      catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
      lastCollectionAt = now();
      const after = snapshot();
      lastReclaim = { ...released, beforeHeapUsedMB: before.heapUsedMB, afterHeapUsedMB: after.heapUsedMB, collected, at: now() };
      require("./memory-diagnostics.cjs").recordReclaim(lastReclaim);
      report(before, after, released, collected, error);
    })().finally(() => { reclaiming = null; });
    return reclaiming;
  };
  return {
    diagnosticsVersion: 1,
    status,
    async reclaimNow() { await reclaim(); return status(); },
    async prepareForWork() {
      let current = snapshot();
      if (current.heapUsedMB >= current.heapLimitMB * RECLAIM_RATIO) {
        await reclaim();
        current = snapshot(); // A pre-GC sample must never decide admission.
      }
      return { allowed: canStartWork(current), snapshot: current };
    },
    async checkPressure() {
      const before = snapshot();
      if (before.heapUsedMB < before.heapLimitMB * CLEANUP_RATIO) return false;
      if (before.heapUsedMB >= before.heapLimitMB * RECLAIM_RATIO) await reclaim();
      else {
        const released = await release();
        const after = snapshot();
        lastReclaim = { ...released, beforeHeapUsedMB: before.heapUsedMB, afterHeapUsedMB: after.heapUsedMB, collected: false, at: now() };
        require("./memory-diagnostics.cjs").recordReclaim(lastReclaim);
        report(before, after, released, false);
      }
      return true;
    },
  };
}

// Next route bundles and the custom server must share the in-flight recovery
// and cooldown, rather than issuing a full collection for every request.
const controller = globalThis.__piWebMemoryPressure ??= createMemoryPressureController();
const workspaceStatus = require("./workspace-status.cjs");
function currentStatus() {
  // A dev process may still own the previous controller; retain its in-flight
  // collection and report the required restart instead of silently replacing it.
  return controller.status?.() ?? { ...memorySnapshot(), sampledAt: Date.now(), acceptingNewWork: canStartWork(), restartRequired: true };
}
workspaceStatus.registerProvider("server_memory", () => ({ memory: currentStatus() }));
let timer;
function start() {
  if (timer) return;
  console.info("[pi-web memory]", JSON.stringify({ ...memorySnapshot(), monitorVersion: 3, sampleIntervalMs: SAMPLE_MS }));
  if (typeof globalThis.gc !== "function") console.warn("[pi-web memory-pressure] Start Node with --expose-gc to enable proactive memory reclamation.");
  timer = setInterval(() => {
    void controller.checkPressure().then(() => workspaceStatus.notify("server_memory"))
      .catch((error) => console.error("[pi-web memory-pressure] cleanup failed", error));
  }, SAMPLE_MS);
  timer.unref();
}
module.exports = { memorySnapshot, canStartWork, createMemoryPressureController,
  currentStatus,
  reclaimNow: async () => {
    if (controller.reclaimNow) await controller.reclaimNow();
    else await controller.prepareForWork?.();
    workspaceStatus.notify("server_memory");
    return currentStatus();
  },
  prepareForWork: () => controller.prepareForWork(), checkPressure: () => controller.checkPressure(), start };
