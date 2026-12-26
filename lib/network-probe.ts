import { workspaceService, standalone } from "@/lib/workspace-scope";
export type ProbeResult = {
  label: string; ms: number; headersMs?: number; bodyMs?: number; serverMs?: number; kbps?: number; error?: string;
};

export function describeProbe(rows: ProbeResult[]) {
  const ping = rows.filter(row => row.label.startsWith("Round trip") && !row.error).map(row => row.ms).sort((a,b) => a-b);
  const median = ping.length ? Math.round((ping[Math.floor((ping.length-1)/2)] + ping[Math.floor(ping.length/2)]) / 2) : undefined;
  const speed = rows.find(row => row.label === "Download")?.kbps;
  const alerts: string[] = [];
  if (rows.some(r => r.error)) alerts.push("Request failed for one or more tests. See the results below.");
  if (rows.some(r => (r.serverMs ?? 0) >= 1000)) alerts.push("Server processing exceeded 1 second.");
  if (median != null && median >= 500) alerts.push("Slow round trip for small requests. Try another network for comparison.");
  if (speed != null && speed < 100) alerts.push("Download speed is below 100 KB/s. Large sessions may take longer to load.");
  return { median, speed, alerts };
}

export const networkProbeFor = workspaceService(scope => {
  const { fetch } = scope;
  async function measure(label: string, path: string, signal: AbortSignal, timeout: number, download = false): Promise<ProbeResult> {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(cancel, timeout);
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    try {
      const response = await fetch(path, { cache: "no-store", signal: controller.signal, redirect: "error" });
      const headersMs = elapsed();
      if (!response.ok) return { label, ms: elapsed(), error: "HTTP " + response.status };
      if (download) {
        const bytes = (await response.arrayBuffer()).byteLength;
        if (bytes !== 131072) return { label, ms: elapsed(), error: "Unexpected sample size" };
        const ms = elapsed();
        return { label, ms, headersMs, bodyMs: ms - headersMs, kbps: Math.round(bytes / Math.max(1, ms)) };
      }
      if (path === "/api/network-check") {
        if (response.status !== 204) return { label, ms: elapsed(), error: "Unexpected probe response" };
      } else {
        await response.json();
      }
      const match = response.headers.get("Server-Timing")?.match(/\bpi;dur=([\d.]+)/);
      const ms = elapsed();
      return { label, ms, headersMs, bodyMs: ms - headersMs, serverMs: match ? Math.round(Number(match[1])) : undefined };
    } catch {
      return { label, ms: elapsed(), error: controller.signal.aborted ? "Timed out" : "Request failed" };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
    }
  }

  async function probeNetwork(sessionId: string | null, limit: number, signal: AbortSignal, update: (row: ProbeResult) => void) {
    const steps: [string, string, number, boolean?][] = [
      ["Round trip 1", "/api/network-check", 5000],
      ["Round trip 2", "/api/network-check", 5000],
      ["Round trip 3", "/api/network-check", 5000],
      ["Download", "/api/network-check?download=1", 20000, true],
      ["Session list", "/api/sessions", 15000],
    ];
    if (sessionId && sessionId !== "." && sessionId !== "..") {
      steps.push(["Session history", `/api/sessions/${encodeURIComponent(sessionId)}?deferThinking=1&deferMedia=1&limit=${limit}`, 30000]);
    }
    for (const [label, path, timeout, download] of steps) {
      if (signal.aborted) return;
      const row = await measure(label, path, signal, timeout, download);
      if (signal.aborted) return;
      update(row);
      if (row.error === "HTTP 401") break;
    }
  }

  return { probeNetwork };
});

export const { probeNetwork } = networkProbeFor(standalone);
