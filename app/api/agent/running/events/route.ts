import { sessionIndex } from "@/lib/bot-store";
import { getRunningRpcSessionIds, subscribeRpcSessionEvents, subscribeRunningSessions } from "@/lib/rpc-manager";
import "@/lib/project-catalog";
import { createBoundedSseWriter, SSE_QUEUE_BYTES } from "@/lib/bounded-sse";

export const dynamic = "force-dynamic";

type WorkspaceStatusBus = {
  subscribe(listener: (message: { type: string }) => void): () => void;
  snapshot(kind: string): { type: string };
};

// GET /api/agent/running/events - SSE stream of running ids plus the bounded,
// completion-level events used to keep unmounted session snapshots warm, plus
// terminal, Codex runtime, activity notification and server code snapshots
// from the workspace-status bus.
export async function GET(req: Request) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const workspaceStatus = require("@/server/workspace-status.cjs") as WorkspaceStatusBus;
  // Registers the notifications provider even before anything was recorded in this process.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("@/server/notifications.cjs");

  let cleanupStream: (() => void) | null = null;
  let writer: ReturnType<typeof createBoundedSseWriter> | null = null;
  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      let overflowed = false;
      writer = createBoundedSseWriter(controller, () => { overflowed = true; cleanupStream?.(); }, { type: "workspace_refresh" });
      const encode = (data: unknown, dropIfBackpressured = false) => {
        if (closed) return;
        // Background events are cache hints. If a browser stops reading, drop
        // them instead of retaining serialized frames indefinitely; reopening
        // the session reconciles from its JSONL file.
        if (dropIfBackpressured && controller.desiredSize !== null && controller.desiredSize <= 0) return;
        writer?.send(data);
      };
      // Status snapshots (terminals, codex_runtimes, claude_runtimes, notifications) are
      // coalesced upstream by the bus, so under backpressure we keep only the latest per kind and
      // flush it once the stream drains, instead of dropping it outright.
      const sendSnapshot = (message: { type: string }) => {
        if (!closed) writer?.send(message, message.type);
      };

      // Subscribe BEFORE taking the initial snapshot so no state change can slip
      // through the gap between snapshot and subscription.
      const unsubscribe = subscribeRunningSessions((ids) => {
        try {
          sendSnapshot({ type: "running", runningSessionIds: ids } as { type: string });
        } catch {
          // controller already closed
        }
      });
      const unsubscribeSessionEvents = subscribeRpcSessionEvents((sessionId, event) => {
        try {
          if (sessionIndex().hidden(sessionId)) return;
          encode({ type: "session_event", sessionId, event }, true);
        } catch {
          // controller already closed
        }
      });
      const unsubscribeStatus = workspaceStatus.subscribe((message) => {
        try {
          sendSnapshot(message);
        } catch {
          // controller already closed
        }
      });

      // Initial snapshot so the client renders the correct state immediately.
      // (A duplicate frame here is harmless: the client just sets the same set.)
      encode({ type: "running", runningSessionIds: getRunningRpcSessionIds() });
      // A failing provider skips its kind; it must not fail the whole stream
      // (and leak the subscriptions above, whose cleanup is installed below).
      for (const kind of ["terminals", "codex_runtimes", "claude_runtimes", "notifications", "server_code", "server_memory", "projects", "task_schedules", "bots"]) {
        try {
          sendSnapshot(workspaceStatus.snapshot(kind));
        } catch (error) {
          console.error(`[workspace-status] ${kind} snapshot failed:`, error);
        }
      }

      // Heartbeat to keep the connection alive through proxies/timeouts.
      const heartbeat = setInterval(() => {
        try {
          writer?.heartbeat(true);
        } catch {
          // controller already closed
        }
      }, 15_000);

      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
        unsubscribeSessionEvents();
        unsubscribeStatus();
        writer?.close();
        req.signal?.removeEventListener("abort", cleanup);
        try { controller.close(); } catch { /* already closed */ }
      };
      cleanupStream = cleanup;
      if (overflowed) { cleanup(); return; }

      req.signal?.addEventListener("abort", cleanup);
      if (req.signal?.aborted) cleanup();
    },
    pull() {
      writer?.flush();
    },
    cancel() {
      cleanupStream?.();
    },
  }, { highWaterMark: SSE_QUEUE_BYTES, size: (chunk: Uint8Array) => chunk.byteLength });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
