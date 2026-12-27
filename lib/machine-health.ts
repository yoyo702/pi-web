import { subscribePageResume } from "@/lib/page-resume";
import { nodeApi } from "@/lib/workspace-scope";

type Resources = { load: number | null; cores: number; total: number; free: number; rss: number };
type Reading = { resources?: Resources; features: Record<string, boolean>; version?: string; api?: number; changed?: string[]; ms: number; at: number };
type Sample = { state: "checking" | "failed" | "done"; reading?: Reading };
const checking: Sample = { state: "checking" };

async function check(id: string, signal: AbortSignal): Promise<Reading> {
  const start = performance.now();
  const response = await fetch(nodeApi(id, "/api/home?capabilities=1&health=1&resources=1"),
    { signal, cache: "no-store", redirect: "error" });
  if (!response.ok) throw new Error();
  const data = await response.json();
  return { resources: data.resources, features: data.capabilities ?? {}, version: typeof data.version === "string" ? data.version : undefined,
    api: Number.isInteger(data.apiVersion) ? data.apiVersion : undefined,
    changed: Array.isArray(data.changed) ? data.changed.filter((f: unknown) => typeof f === "string") : undefined,
    ms: Math.round(performance.now() - start), at: Date.now() };
}

// The bar and detail panel share one request and clock. No subscribers means
// no cached sample, so reconnecting to the same node starts in "checking".
function monitor(id: string) {
  const listeners = new Set<() => void>();
  let sample = checking;
  let controller: AbortController | undefined;
  const publish = (next: Sample) => {
    sample = next;
    listeners.forEach(listener => listener());
  };
  const update = () => {
    if (document.hidden || controller) return;
    const request = controller = new AbortController();
    void check(id, AbortSignal.any([request.signal, AbortSignal.timeout(8000)])).then(reading => {
      if (!request.signal.aborted) publish({ state: "done", reading });
    }).catch(() => {
      if (!request.signal.aborted) publish({ state: "failed" });
    }).finally(() => { if (controller === request) controller = undefined; });
  };
  const refresh = () => {
    controller?.abort();
    controller = undefined;
    publish(checking);
    update();
  };
  const stop = subscribePageResume(refresh, document, window, false);
  const timer = window.setInterval(update, 30000);
  update();
  return {
    listeners, refresh, get: () => sample,
    dispose() { stop(); clearInterval(timer); controller?.abort(); },
  };
}

const active = new Map<string, ReturnType<typeof monitor>>();

export function refreshMachineHealth(id: string) {
  active.get(id)?.refresh();
}

export function machineHealthSnapshot(id?: string) {
  return (id && active.get(id)?.get()) || checking;
}

export function subscribeMachineHealth(id: string, listener: () => void) {
  const entry = active.get(id) ?? monitor(id);
  active.set(id, entry);
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
    if (!entry.listeners.size) {
      entry.dispose();
      active.delete(id);
    }
  };
}
