export const SERVER_MEMORY_EVENT = "pi-web:server-memory";

export interface ServerMemoryStatus {
  heapUsedMB: number;
  heapLimitMB: number;
  sampledAt: number;
  acceptingNewWork: boolean;
  pressure?: "normal" | "elevated" | "high";
  gcAvailable?: boolean;
  reclaiming?: boolean;
  restartRequired?: boolean;
  piSessions?: number;
  runningPiSessions?: number;
  pendingUiPiSessions?: number;
  rssMB?: number;
  lastReclaim?: { beforeHeapUsedMB: number; afterHeapUsedMB: number; releasedIdleSessions: number; releasedCacheEntries: number; collected: boolean; at: number } | null;
}

export interface MemorySample {
  at: number; heapUsedMB: number; heapLimitMB: number; rssMB: number;
  externalMB: number; arrayBuffersMB: number; oldSpaceMB: number; largeObjectSpaceMB: number;
  codeMB: number; bytecodeMB: number; sourceMB: number; nativeContexts: number; detachedContexts: number;
  piSessions: number; runningPiSessions: number; pendingQuestionSessions: number; queuedMessages: number;
  piSubscribers: number; runningSubscribers: number; sessionEventSubscribers: number;
  workspaceSubscribers: number; authenticatedConnections: number; readCacheEntries: number; readCacheMB: number;
  sessionDirectoryEntries: number; sessionPathEntries: number; modelCacheEntries: number;
  loadedModules: number; loadedNextBuildModules: number;
}
export interface MemoryDiagnostics {
  version: number; pid: number; nodeVersion: string; mode: string; uptimeSeconds: number;
  startedAt: number; intervalMs: number; maxSamples: number; current: MemorySample;
  cleanupHistoryMode: "complete" | "sampled";
  summary: { samples: number; windowMs: number; heapGrowthMB: number; rssGrowthMB: number; postGcGrowthMB: number | null };
  samples: MemorySample[];
  reclaims: Array<NonNullable<ServerMemoryStatus["lastReclaim"]>>;
  /** Developer report, copied with the JSON; no task contents or object values. */
  attribution?: unknown;
}

export function readServerMemory(value: unknown): ServerMemoryStatus | null {
  if (!value || typeof value !== "object") return null;
  const item = value as ServerMemoryStatus;
  return Number.isFinite(item.heapUsedMB) && item.heapUsedMB >= 0 && Number.isFinite(item.heapLimitMB) && item.heapLimitMB > 0
    && Number.isFinite(item.sampledAt) && typeof item.acceptingNewWork === "boolean" ? item : null;
}

/** Older servers returned only a message, so their refusals must stay visible too. */
export function memoryFromRefusal(body: { code?: string; memory?: unknown; error?: string }): ServerMemoryStatus | null {
  const memory = readServerMemory(body.memory);
  if (body.code === "server_memory_pressure" && memory) return memory;
  const match = body.error?.match(/Server memory pressure: ([\d.]+) \/ ([\d.]+) MiB heap/);
  return match ? readServerMemory({ heapUsedMB: Number(match[1]), heapLimitMB: Number(match[2]), sampledAt: Date.now(), acceptingNewWork: false }) : null;
}

export function reportMemoryRefusal(body: Parameters<typeof memoryFromRefusal>[0]): void {
  const memory = memoryFromRefusal(body);
  if (memory && typeof window !== "undefined") window.dispatchEvent(new CustomEvent(SERVER_MEMORY_EVENT, { detail: memory }));
}
