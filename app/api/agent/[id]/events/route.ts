import { getOrStartRpcSession, type AgentSessionWrapper } from "@/lib/rpc-manager";
import { errorResponse } from "@/lib/http-error";
import { createBoundedSseWriter, SSE_QUEUE_BYTES } from "@/lib/bounded-sse";

export const dynamic = "force-dynamic";

// Pi can emit dozens of message_update events per second, and each event
// contains the whole accumulated assistant message. Sending every one creates
// quadratic serialization churn as a response grows. ~13 fps is visually
// smooth while keeping CPU and heap allocation bounded.
const MESSAGE_UPDATE_INTERVAL_MS = 75;

// GET /api/agent/[id]/events - SSE stream of agent events
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  let session: AgentSessionWrapper;
  try {
    session = await getOrStartRpcSession(id);
  } catch (error) {
    // streamFailure reads JSON to expose startup refusals beside Reconnect.
    return errorResponse(error);
  }

  let flushPendingUpdate: (() => void) | null = null;
  let cleanupStream: (() => void) | null = null;
  let writer: ReturnType<typeof createBoundedSseWriter> | null = null;
  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      let pendingUpdate: unknown = null;
      let updateTimer: ReturnType<typeof setTimeout> | null = null;
      let lastUpdateAt = 0;
      let overflowed = false;

      writer = createBoundedSseWriter(controller, () => { overflowed = true; cleanupStream?.(); });
      const encode = (data: unknown, key?: string) => {
        if (closed) return;
        if (!key) writer?.discardProgress();
        writer?.send(data, key);
      };

      const clearUpdateTimer = () => {
        if (!updateTimer) return;
        clearTimeout(updateTimer);
        updateTimer = null;
      };

      const flushUpdate = () => {
        clearUpdateTimer();
        if (!pendingUpdate || closed) return;
        // Keep exactly one latest update while the response consumer is
        // backpressured. ReadableStream.pull() flushes it once demand returns.
        if (controller.desiredSize !== null && controller.desiredSize <= 0) return;
        const event = pendingUpdate;
        pendingUpdate = null;
        lastUpdateAt = Date.now();
        encode(event, "message_update");
      };
      flushPendingUpdate = flushUpdate;

      const queueMessageUpdate = (event: unknown) => {
        pendingUpdate = event;
        if (updateTimer || (controller.desiredSize !== null && controller.desiredSize <= 0)) return;
        const delay = Math.max(0, MESSAGE_UPDATE_INTERVAL_MS - (Date.now() - lastUpdateAt));
        updateTimer = setTimeout(flushUpdate, delay);
      };

      // Send initial connected event
      encode({ type: "connected", sessionId: id });

      const unsubscribe = session.onEvent((event) => {
        if (event.type === "message_update") {
          queueMessageUpdate(event);
          return;
        }
        if (event.type === "tool_execution_update" || event.type === "context_recovery") {
          encode(event, `${event.type}:${event.toolCallId ?? ""}`);
          return;
        }
        // A later state transition supersedes the pending visual progress.
        // Discarding it also prevents an old update from being flushed after a
        // tool/message completion when a backpressured connection recovers.
        pendingUpdate = null;
        clearUpdateTimer();
        encode(event);
      });
      // Reconcile dialogs even when the request was answered during SSE
      // reconnect, before this listener could receive its close event.
      // A dev hot reload may retain a wrapper created by the old module.
      if (typeof session.getPendingUiRequests === "function") {
        encode({ type: "extension_ui_state", requests: session.getPendingUiRequests() });
      }

      // Heartbeat every 15s to prevent server/proxy timeout (Next.js default ~120-150s)
      const heartbeat = setInterval(() => {
        try {
          writer?.heartbeat(true);
        } catch {
          // controller already closed
        }
      }, 15_000);

      // Cleanup when client disconnects
      let stopDestroyWatch = () => {};
      const cleanup = () => {
        if (closed) return;
        closed = true;
        pendingUpdate = null;
        clearUpdateTimer();
        flushPendingUpdate = null;
        writer?.close();
        clearInterval(heartbeat);
        unsubscribe();
        stopDestroyWatch();
        req.signal?.removeEventListener("abort", cleanup);
        try { controller.close(); } catch { /* already closed */ }
      };
      cleanupStream = cleanup;
      if (overflowed) { cleanup(); return; }

      // When the server releases this session (idle timeout, delete), tell the
      // client and end the stream so it does not pin the dead session.
      stopDestroyWatch = session.onDestroy(() => {
        pendingUpdate = null;
        encode({ type: "session_closed", sessionId: id,
          ...(session.releasedForMemoryPressure ? { reason: "memory_pressure" } : {}),
        });
        cleanup();
      });

      // Detect client disconnect via abort signal
      req.signal?.addEventListener("abort", cleanup);
      if (req.signal?.aborted) cleanup();
    },
    pull() {
      flushPendingUpdate?.();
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
