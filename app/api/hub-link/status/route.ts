import { createHubStatusTracker } from "@/lib/hub-status";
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

const COALESCE_MS = 200;
const HEARTBEAT_MS = 30_000;
// The kinds that change a summary; server_code, server_memory and schedules do not.
const STATUS_KINDS = new Set(["terminals", "codex_runtimes", "claude_runtimes", "notifications", "projects"]);

// One tracker for every connection: "recently completed" depends on what was
// seen running, which a reconnecting hub must not lose. It lives on `global`
// because route bundles can load separate copies of this module.
function sharedTracker(workspaceStatus: WorkspaceStatusBus, machine: () => { machineName: string; version: string }): HubTracker {
  const holder = globalThis as { __piWebHubStatusTracker?: HubTracker };
  return holder.__piWebHubStatusTracker ??= createHubStatusTracker({
    status: () => ({
      terminals: (workspaceStatus.snapshot("terminals").terminals ?? []) as never,
      runningSessionIds: getRunningRpcSessionIds(),
      codexRuntimes: (workspaceStatus.snapshot("codex_runtimes").runtimes ?? []) as never,
      claudeRuntimes: (workspaceStatus.snapshot("claude_runtimes").runtimes ?? []) as never,
      notifications: (workspaceStatus.snapshot("notifications").notifications ?? []) as never,
    }),
    listSessions: listAllSessions,
    catalogProjects: () => getProjectCatalog().projects,
    archivedRoots: () => new Set(archivedProjects().map((project) => project.path)),
    machine: () => ({ name: machine().machineName, version: machine().version }),
  });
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
      let coalesce: ReturnType<typeof setTimeout> | null = null;
      let expiryTimer: ReturnType<typeof setTimeout> | null = null;
      let computing = false;
      let again = false;
      let lastSent = "";

      const recompute = async () => {
        if (closed) return;
        if (computing) { again = true; return; }
        computing = true;
        try {
          do {
            again = false;
            const summary = await tracker.update();
            if (closed) return;
            const serialized = JSON.stringify(summary);
            if (serialized !== lastSent) { lastSent = serialized; writer?.send(summary, "summary"); }
            if (expiryTimer) clearTimeout(expiryTimer);
            expiryTimer = null;
            const expiry = tracker.nextExpiry();
            if (Number.isFinite(expiry)) expiryTimer = setTimeout(schedule, Math.max(0, expiry - Date.now()));
          } while (again && !closed);
        } catch (error) {
          console.error("[hub-link] status summary failed:", error);
        } finally { computing = false; }
      };
      function schedule() {
        if (closed || coalesce) return;
        coalesce = setTimeout(() => { coalesce = null; void recompute(); }, COALESCE_MS);
      }

      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (coalesce) clearTimeout(coalesce);
        if (expiryTimer) clearTimeout(expiryTimer);
        clearInterval(heartbeat);
        unsubscribeRunning();
        unsubscribeStatus();
        writer?.close();
        req.signal?.removeEventListener("abort", cleanup);
        try { controller.close(); } catch { /* already closed */ }
      };
      cleanupStream = cleanup;
      writer = createBoundedSseWriter(controller, cleanup, { type: "summary_refresh" });

      // Subscribe BEFORE the first summary so no change slips through the gap.
      const unsubscribeRunning = subscribeRunningSessions(() => schedule());
      const unsubscribeStatus = workspaceStatus.subscribe((message) => { if (STATUS_KINDS.has(message.type)) schedule(); });
      const heartbeat = setInterval(() => {
        // A revoked grant normally ends the response itself; this also covers a close that was missed.
        if (!auth.getHubFromRequest(req)) { cleanup(); return; }
        try { writer?.heartbeat(); } catch { /* controller already closed */ }
      }, HEARTBEAT_MS);

      req.signal?.addEventListener("abort", cleanup);
      if (req.signal?.aborted) { cleanup(); return; }
      void recompute();
    },
    pull() { writer?.flush(); },
    cancel() { cleanupStream?.(); },
  }, { highWaterMark: SSE_QUEUE_BYTES, size: (chunk: Uint8Array) => chunk.byteLength });

  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-store", Connection: "keep-alive" },
  });
}
