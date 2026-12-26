import { workspaceService, standalone } from "@/lib/workspace-scope";

export const sessionReadFor = workspaceService(scope => {
  const { fetch } = scope;
  /** Bound the entire read, including JSON/body reception, without caching API state. */
  async function readSessionJson<T>(url: string, signal?: AbortSignal, timeoutMs = 10_000): Promise<T> {
    const controller = new AbortController();
    let reason: unknown;
    const cancel = (cause: unknown) => {
      if (controller.signal.aborted) return;
      reason = cause;
      controller.abort(cause);
    };
    const abort = () => cancel(signal?.reason ?? new DOMException("Session sync cancelled", "AbortError"));
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    let rejectAbort: () => void = () => {};
    const timer = setTimeout(() => cancel(new Error("Session sync timed out; retry when the connection returns")), timeoutMs);
    try {
      return await Promise.race([
        new Promise<never>((_, reject) => {
          rejectAbort = () => reject(reason);
          controller.signal.addEventListener("abort", rejectAbort, { once: true });
          if (controller.signal.aborted) rejectAbort();
        }),
        Promise.resolve().then(async () => {
          if (controller.signal.aborted) throw reason;
          const priority = /^\/api\/sessions\/[^/]+(?:\?|\/state$)/.test(url) ? "high" : "auto";
          const response = await fetch(url, { cache: "no-store", signal: controller.signal, priority } as RequestInit);
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return await response.json() as T;
        }),
      ]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      controller.signal.removeEventListener("abort", rejectAbort);
    }
  }

  return { readSessionJson };
});

export const { readSessionJson } = sessionReadFor(standalone);
