export type ProbeResult = {
  label: string; ms: number; headersMs?: number; bodyMs?: number; serverMs?: number; kbps?: number; error?: string;
};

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
      if (bytes !== 131072) return { label, ms: elapsed(), error: "样本大小异常" };
      const ms = elapsed();
      return { label, ms, headersMs, bodyMs: ms - headersMs, kbps: Math.round(bytes / Math.max(1, ms)) };
    }
    if (path === "/api/network-check") {
      if (response.status !== 204) return { label, ms: elapsed(), error: "探测响应异常" };
    } else {
      await response.json();
    }
    const match = response.headers.get("Server-Timing")?.match(/\bpi;dur=([\d.]+)/);
    const ms = elapsed();
    return { label, ms, headersMs, bodyMs: ms - headersMs, serverMs: match ? Math.round(Number(match[1])) : undefined };
  } catch {
    return { label, ms: elapsed(), error: controller.signal.aborted ? "超时" : "请求失败" };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

export async function probeNetwork(sessionId: string | null, limit: number, signal: AbortSignal, update: (row: ProbeResult) => void) {
  const steps: [string, string, number, boolean?][] = [
    ["往返 1", "/api/network-check", 5000],
    ["往返 2", "/api/network-check", 5000],
    ["往返 3", "/api/network-check", 5000],
    ["下载", "/api/network-check?download=1", 20000, true],
    ["会话列表", "/api/sessions", 15000],
  ];
  if (sessionId && sessionId !== "." && sessionId !== "..") {
    steps.push(["会话历史", `/api/sessions/${encodeURIComponent(sessionId)}?deferThinking=1&deferMedia=1&limit=${limit}`, 30000]);
  }
  for (const [label, path, timeout, download] of steps) {
    if (signal.aborted) return;
    const row = await measure(label, path, signal, timeout, download);
    if (signal.aborted) return;
    update(row);
    if (row.error === "HTTP 401") break;
  }
}

export function describeProbe(rows: ProbeResult[]) {
  const ping = rows.filter(row => row.label.startsWith("往返") && !row.error).map(row => row.ms).sort((a,b) => a-b);
  const median = ping.length ? Math.round((ping[Math.floor((ping.length-1)/2)] + ping[Math.floor(ping.length/2)]) / 2) : undefined;
  const speed = rows.find(row => row.label === "下载")?.kbps;
  const alerts: string[] = [];
  if (rows.some(r => r.error)) alerts.push("部分请求失败，请查看下方记录。");
  if (rows.some(r => (r.serverMs ?? 0) >= 1000)) alerts.push("服务端处理超过 1 秒。");
  if (median != null && median >= 500) alerts.push("小请求往返较慢，建议对比不同网络。");
  if (speed != null && speed < 100) alerts.push("下载低于 100 KB/s，大会话可能需要更长时间。");
  return { median, speed, alerts };
}
