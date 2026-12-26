/** Byte budgets apply per browser, including browsers that stop reading. */
export const SSE_QUEUE_BYTES = 1024 * 1024;
export const SSE_PENDING_BYTES = 256 * 1024;
const MAX_PENDING_KEYS = 32;
const encoder = new TextEncoder();
const comment = encoder.encode(":\n\n");
const pulse = encoder.encode("event: heartbeat\ndata: {}\n\n");
const defaultRefresh = encoder.encode('data: {"type":"session_refresh"}\n\n');

export function createBoundedSseWriter(controller: ReadableStreamDefaultController<Uint8Array>, onOverflow: () => void, refreshEvent?: { type: string }) {
  const refresh = refreshEvent ? encoder.encode(`data: ${JSON.stringify(refreshEvent)}\n\n`) : defaultRefresh;
  const pending = new Map<string, Uint8Array>();
  let pendingBytes = 0;
  let closed = false;
  let needsRefresh = false;
  const remove = (key: string) => {
    const previous = pending.get(key);
    if (previous) { pendingBytes -= previous.byteLength; pending.delete(key); }
  };
  const enqueue = (frame: Uint8Array) => {
    if (closed) return false;
    if (frame.byteLength > (controller.desiredSize ?? 0)) {
      closed = true;
      pending.clear(); pendingBytes = 0;
      // Error, rather than close, releases unread frames immediately. The
      // browser reconnects and reconciles from the session file/live state.
      controller.error(new Error("SSE client stopped reading; reconnect to refresh state"));
      onOverflow();
      return false;
    }
    controller.enqueue(frame);
    return true;
  };
  return {
    send(data: unknown, progressKey?: string) {
      if (closed) return;
      let frame: Uint8Array;
      try { frame = encoder.encode(`data: ${JSON.stringify(data)}\n\n`); }
      catch { frame = refresh; }
      // A giant event is recovered by a paged file/state read; it must not
      // make the stream queue exceed its budget in a single enqueue.
      if (frame.byteLength > SSE_QUEUE_BYTES) frame = refresh;
      if (!progressKey) {
        enqueue(frame);
        return;
      }
      remove(progressKey);
      if (frame.byteLength <= (controller.desiredSize ?? 0)) { enqueue(frame); return; }
      if (frame.byteLength > SSE_PENDING_BYTES) { needsRefresh = true; return; }
      pending.set(progressKey, frame);
      pendingBytes += frame.byteLength;
      while (pendingBytes > SSE_PENDING_BYTES || pending.size > MAX_PENDING_KEYS) {
        remove(pending.keys().next().value!);
        needsRefresh = true;
      }
    },
    flush() {
      if (closed) return;
      if (needsRefresh && refresh.byteLength <= (controller.desiredSize ?? 0)) {
        needsRefresh = false;
        if (!enqueue(refresh)) return;
      }
      for (const [key, frame] of pending) {
        if (frame.byteLength > (controller.desiredSize ?? 0)) break;
        remove(key);
        if (!enqueue(frame)) return;
      }
    },
    discardProgress() { pending.clear(); pendingBytes = 0; needsRefresh = false; },
    heartbeat(visible = false) {
      const frame = visible ? pulse : comment;
      if (!closed && (controller.desiredSize ?? 0) >= frame.byteLength) controller.enqueue(frame);
    },
    close() { closed = true; pending.clear(); pendingBytes = 0; needsRefresh = false; },
    get pendingBytes() { return pendingBytes; },
    get pendingCount() { return pending.size; },
  };
}
