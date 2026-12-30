import { workspaceService, standalone } from "@/lib/workspace-scope";

export const fetchJsonFor = workspaceService(scope => {
  const { fetch } = scope;
  /** Browser-compatible cancellation and deadline for headers AND JSON reception.
   * Safari 14 supports AbortController, but not the newer AbortSignal helpers.
   */
  async function fetchJsonWithTimeout<T>(url: string, init: RequestInit = {}, timeoutMs = 10_000): Promise<{ response: Response; body: T }> {
    const controller = new AbortController();
    const parent = init.signal;
    let reason: unknown;
    const abort = (cause: unknown) => {
      if (controller.signal.aborted) return;
      reason = cause;
      controller.abort(cause);
    };
    const onParentAbort = () => abort(parent?.reason ?? new DOMException("Request cancelled", "AbortError"));
    parent?.addEventListener("abort", onParentAbort, { once: true });
    if (parent?.aborted) onParentAbort();
    const timer = setTimeout(() => abort(new Error("Request timed out; retry when the connection returns")), timeoutMs);
    let rejectAbort: () => void = () => {};
    try {
      return await Promise.race([
        new Promise<never>((_, reject) => {
          rejectAbort = () => reject(reason);
          controller.signal.addEventListener("abort", rejectAbort, { once: true });
          if (controller.signal.aborted) rejectAbort();
        }),
        Promise.resolve().then(async () => {
          if (controller.signal.aborted) throw reason;
          const response = await fetch(url, { ...init, signal: controller.signal });
          // Framework failures and expired sign-ins can return an HTML page.
          // Keep the status and route, never the document or query parameters.
          if (response.headers?.get("content-type")?.toLowerCase().includes("text/html")) {
            const path = new URL(url, "http://localhost").pathname;
            throw new Error(`HTTP ${response.status} · ${path} · HTML`);
          }
          const body = await response.json() as T;
          return { response, body };
        }),
      ]);
    } finally {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
      controller.signal.removeEventListener("abort", rejectAbort);
    }
  }

  return { fetchJsonWithTimeout };
});

export const { fetchJsonWithTimeout } = fetchJsonFor(standalone);
