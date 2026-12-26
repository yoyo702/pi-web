// Only fixed labels and numbers leave the observer. Never retain paths, queries,
// session IDs, message bodies, hostnames, or Server-Timing descriptions.
export function requestKind(path: string) {
  const known = [
    "/api/projects", "/api/project-groups", "/api/session-groups", "/api/archive/snapshot",
    "/api/favorites", "/api/favorites/files", "/api/favorites/projects", "/api/archive/projects",
    "/api/cwd/validate", "/api/git/overview", "/api/network-path", "/api/agent/running",
    "/api/notifications", "/api/server-memory", "/api/terminals", "/api/claude/sessions",
    "/api/codex/sessions", "/api/models-config", "/api/skills", "/api/plugins", "/api/home",
  ];
  if (known.includes(path)) return path.slice(5);
  if (/^\/api\/sessions\/[^/]+\/meta$/.test(path)) return "Session change check";
  if (path === "/api/sessions") return "Session list";
  if (/^\/api\/sessions\/[^/]+$/.test(path)) return "Session history";
  if (/^\/api\/sessions\/[^/]+\/context$/.test(path)) return "History page";
  if (/^\/api\/sessions\/[^/]+\/state$/.test(path)) return "Session state";
  if (path === "/api/models") return "Model list";
  if (path === "/api/network-check" || path.endsWith("/events") || !path.startsWith("/api/")) return null;
  if (path.startsWith("/api/agent/")) return "Agent";
  return "Other API";
}

export const slowMs = 2000;
type Sample = { beforeRequestMs?: number; firstByteMs?: number; downloadMs?: number; protocol?: string; at: number; kind: string; ms: number; serverMs?: number; bytes?: number; status?: number };
type Snapshot = { recent: Sample[]; slow: Sample[]; render?: { at: number; ms: number } };
let snapshot: Snapshot = { recent: [], slow: [] };
const listeners = new Set<() => void>();
export const readMetrics = () => snapshot;
export function subscribeMetrics(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function publish(next: Snapshot) {
  snapshot = next;
  for (const listener of listeners) listener();
}
export function recordRender(ms: number) {
  publish({ ...snapshot, render: { at: Date.now(), ms: Math.round(ms) } });
}

export function captureRequests(entries: PerformanceResourceTiming[], origin: string) {
  let next = snapshot;
  for (const entry of entries) {
    if (entry.initiatorType !== "fetch" && entry.initiatorType !== "xmlhttprequest") continue;
    let url: URL;
    try { url = new URL(entry.name); } catch { continue; }
    if (url.origin !== origin) continue;
    const kind = requestKind(url.pathname);
    if (!kind || entry.duration < 0 || !Number.isFinite(entry.duration)) continue;
    const server = entry.serverTiming?.find(item => item.name === "pi")?.duration;
    // requestStart includes time spent waiting for an available connection,
    // DNS and TLS. It cannot isolate browser queue time by itself.
    const hasHeaders = entry.requestStart > 0 && entry.responseStart >= entry.requestStart;
    const sample: Sample = {
      beforeRequestMs: hasHeaders ? Math.max(0, Math.round(entry.requestStart - entry.startTime)) : undefined,
      firstByteMs: hasHeaders ? Math.round(entry.responseStart - entry.requestStart) : undefined,
      downloadMs: hasHeaders ? Math.max(0, Math.round(entry.responseEnd - entry.responseStart)) : undefined,
      protocol: entry.nextHopProtocol || undefined,
      at: Math.round(performance.timeOrigin + entry.responseEnd), kind, ms: Math.round(entry.duration),
      serverMs: server == null ? undefined : Math.round(server),
      bytes: entry.encodedBodySize || undefined, status: entry.responseStatus || undefined,
    };
    next = { ...next, recent: [sample, ...next.recent].slice(0, 20),
      slow: sample.ms >= slowMs ? [sample, ...next.slow].slice(0, 20) : next.slow };
  }
  if (next !== snapshot) publish(next);
}

export function observeRequests() {
  if (typeof PerformanceObserver === "undefined") return;
  const observer = new PerformanceObserver(list => captureRequests(list.getEntries() as PerformanceResourceTiming[], location.origin));
  try { observer.observe({ type: "resource", buffered: true }); }
  catch { observer.observe({ entryTypes: ["resource"] }); }
  return () => observer.disconnect();
}
