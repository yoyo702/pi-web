import { createHubStatusStream, createHubStatusTracker, keepLastGood } from "@/lib/hub-status";
import { createBoundedSseWriter, SSE_QUEUE_BYTES } from "@/lib/bounded-sse";
import { getProjectCatalog } from "@/lib/project-catalog";
import { archivedProjects } from "@/lib/pi-web-archive";
import { getRunningRpcSessionIds, subscribeRunningSessions } from "@/lib/rpc-manager";
import { listAllSessions } from "@/lib/session-reader";

export const dynamic = "force-dynamic";

type StatusMessage = { type: string; [key: string]: unknown };
type WorkspaceStatusBus = {
  subscribe(listener: (message: StatusMessage) => void): () => void;
  snapshot(kind: string): StatusMessage;
};
type HubTracker = ReturnType<typeof createHubStatusTracker>;

/** Only the error's name and code: a damaged file's parse error can quote its contents. */
const bounded = (error: unknown) => {
  if (!(error instanceof Error)) return "error";
  const code = (error as NodeJS.ErrnoException).code;
  return code ? `${error.name} ${code}` : error.name;
};

// One tracker for every connection: "recently completed" depends on what was
// seen running, which a reconnecting hub must not lose. It lives on `global`
// because route bundles can load separate copies of this module.
function sharedTracker(workspaceStatus: WorkspaceStatusBus, machine: () => { machineName: string; version: string }): HubTracker {
  const holder = globalThis as { __piWebHubStatusTracker?: HubTracker };
  return holder.__piWebHubStatusTracker ??= (() => {
    // A failing provider keeps its last good value and a retry is armed; one that
    // never read successfully fails the update, so nothing false is sent.
    let stale = false;
    const reader = (kind: string, field: string) => {
      const read = keepLastGood(() => (workspaceStatus.snapshot(kind)[field] ?? []) as never);
      return () => read((error) => { stale = true; console.error(`[hub-link] ${kind} snapshot failed: ${bounded(error)}`); }).value;
    };
    const terminals = reader("terminals", "terminals");
    const codexRuntimes = reader("codex_runtimes", "runtimes");
    const claudeRuntimes = reader("claude_runtimes", "runtimes");
    const notifications = reader("notifications", "notifications");
    return createHubStatusTracker({
      status: () => {
        stale = false;
        const input = {
          terminals: terminals(), runningSessionIds: getRunningRpcSessionIds(),
          codexRuntimes: codexRuntimes(), claudeRuntimes: claudeRuntimes(), notifications: notifications(),
        };
        return { ...input, stale };
      },
      listSessions: listAllSessions,
      catalogProjects: () => getProjectCatalog().projects,
      archivedRoots: () => new Set(archivedProjects().map((project) => project.path)),
      machine: () => ({ name: machine().machineName, version: machine().version }),
    });
  })();
}

// GET /api/hub-link/status - SSE stream for a hub: one summary per project of
// this machine, sent when it changes. Needs a hub session, also without a password.
export async function GET(req: Request) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const auth = require("@/server/auth.cjs") as { getHubFromRequest(req: Request): { grantId: string } | null };
  if (!auth.getHubFromRequest(req)) {
    return Response.json({ error: "A hub session is required", code: "hub_session_required" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const workspaceStatus = require("@/server/workspace-status.cjs") as WorkspaceStatusBus;
  // Registers the notifications provider even before anything was recorded in this process.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("@/server/notifications.cjs");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { machine } = require("@/server/hub-link-api.cjs") as { machine(): { machineName: string; version: string } };
  const tracker = sharedTracker(workspaceStatus, machine);

  let cleanupStream: (() => void) | null = null;
  let writer: ReturnType<typeof createBoundedSseWriter> | null = null;
  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      const hubStream = createHubStatusStream({
        tracker,
        bus: workspaceStatus,
        subscribeRunning: subscribeRunningSessions,
        send: (summary) => writer?.send(summary, "summary"),
        onError: (error) => console.error(`[hub-link] status summary failed: ${bounded(error)}`),
        stillAuthorized: () => auth.getHubFromRequest(req) !== null,
        onEnd: () => cleanup(),
        heartbeat: () => writer?.heartbeat(),
      });
      const cleanup = () => {
        if (closed) return;
        closed = true;
        hubStream.close();
        writer?.close();
        req.signal?.removeEventListener("abort", cleanup);
        try { controller.close(); } catch { /* already closed */ }
      };
      cleanupStream = cleanup;
      writer = createBoundedSseWriter(controller, cleanup, { type: "summary_refresh" });
      req.signal?.addEventListener("abort", cleanup);
      if (req.signal?.aborted) cleanup();
    },
    pull() { writer?.flush(); },
    cancel() { cleanupStream?.(); },
  }, { highWaterMark: SSE_QUEUE_BYTES, size: (chunk: Uint8Array) => chunk.byteLength });

  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-store", Connection: "keep-alive" },
  });
}
