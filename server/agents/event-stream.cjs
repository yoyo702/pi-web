"use strict";

const MAX_STREAM_BYTES = 1024 * 1024;

/** Bound Node's writable queue too: res.write(false) must not grow forever. */
function streamEvents(req, res, subscribe, { runtimeId, connected, reset, isClosed = () => false }) {
  let off;
  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    off?.();
    req.off?.("close", cleanup);
    res.off?.("close", cleanup);
    res.off?.("error", cleanup);
  };
  const write = (event) => {
    if (closed || res.destroyed || res.writableEnded) return;
    let frame = `${event.piSeq ? `id: ${runtimeId}:${event.piSeq}\n` : ""}data: ${JSON.stringify(event)}\n\n`;
    const oversized = Buffer.byteLength(frame) > MAX_STREAM_BYTES;
    if (oversized) frame = `data: ${JSON.stringify(reset)}\n\n`;
    if ((res.writableLength || 0) + Buffer.byteLength(frame) > MAX_STREAM_BYTES) {
      cleanup();
      // Destroy drops the unread queue immediately, without stopping the agent.
      if (res.destroy) res.destroy();
      else res.end();
      return;
    }
    try {
      res.write(frame);
      if (oversized || isClosed(event)) { cleanup(); res.end(); }
    } catch {
      cleanup();
      res.destroy?.();
    }
  };
  req.on("close", cleanup);
  res.on?.("close", cleanup);
  res.on?.("error", cleanup);
  write(connected);
  if (!closed) {
    const unsubscribe = subscribe(write);
    if (closed) unsubscribe(); // Replay may close before subscribe returns.
    else off = unsubscribe;
  }
  return cleanup;
}

module.exports = { streamEvents, MAX_STREAM_BYTES };
