type StatusMessage = { type: string; [key: string]: unknown };
const isMessage = (value: unknown): value is StatusMessage => !!value && typeof value === "object" && typeof (value as StatusMessage).type === "string";

/** One fetch per refresh hint burst; newer pushed state wins per snapshot kind. */
export function createWorkspaceStatusRefresh(options: {
  fetch: typeof fetch;
  onMessage: (message: StatusMessage) => void;
  onFailure: () => void;
}) {
  const versions = new Map<string, number>();
  let stopped = false;
  let again = false;
  let pending: Promise<void> | null = null;
  let controller: AbortController | null = null;
  const deliver = (message: StatusMessage) => {
    versions.set(message.type, (versions.get(message.type) ?? 0) + 1);
    options.onMessage(message);
  };
  const refresh = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    again = true;
    pending ??= (async () => {
      while (again && !stopped) {
        again = false;
        const before = new Map(versions);
        controller = new AbortController();
        const timer = setTimeout(() => controller?.abort(), 10_000);
        try {
          const response = await options.fetch("/api/agent/running", { cache: "no-store", signal: controller.signal });
          if (!response.ok) throw new Error(`Workspace status failed (HTTP ${response.status})`);
          const data: unknown = await response.json();
          const messages = (data as { messages?: unknown } | null)?.messages;
          if (!Array.isArray(messages) || !messages.every(isMessage)) throw new Error("Invalid workspace status response");
          if (stopped) return;
          if (!again) for (const message of messages) {
            if (versions.get(message.type) === before.get(message.type)) deliver(message);
          }
        } catch {
          if (!stopped) options.onFailure();
          return;
        } finally { clearTimeout(timer); controller = null; }
      }
    })().finally(() => { pending = null; });
    return pending;
  };
  return {
    receive(value: unknown) {
      if (stopped || !isMessage(value)) return;
      if (value.type === "workspace_refresh") void refresh();
      else deliver(value);
    },
    stop() { stopped = true; controller?.abort(); },
  };
}
