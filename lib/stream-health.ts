import { workspaceService, standalone } from "@/lib/workspace-scope";
import { nodeCapabilitiesFor } from "@/lib/node-capabilities";

/** An OPEN EventSource may outlive its socket on a phone. Allow two missed
 * 15s heartbeats plus jitter. Ordinary traffic also proves the link is alive. */
export const STREAM_SILENCE_MS = 40_000;

export const streamHealthFor = workspaceService(scope => {
  const { nodeCapabilities } = nodeCapabilitiesFor(scope);
  function watchStream(source: EventSource, reconnect: () => void, hub = false) {
    let lastFrame = Date.now();
    let stopped = false;
    let supported = hub;
    // Legacy SSE comments never reach EventSource listeners. Either an explicit
    // capability or an observed heartbeat proves this stream can be monitored.
    if (!hub) void nodeCapabilities().then(flags => {
      if (!stopped && flags.visibleHeartbeat) supported = true;
    });
    const heard = () => { lastFrame = Date.now(); };
    const pulse = () => { supported = true; heard(); };
    function check() {
      if (stopped) return;
      const remaining = STREAM_SILENCE_MS - (Date.now() - lastFrame);
      if (supported && remaining <= 0 && document.visibilityState === "visible" && navigator.onLine !== false) {
        stop();
        reconnect();
        return;
      }
      // No retries from hidden hub frames or an offline browser. Resume events
      // reopen immediately, even when the OS suspended this timer.
      timer = setTimeout(check, remaining > 0 ? remaining : STREAM_SILENCE_MS);
    }
    let timer = setTimeout(check, STREAM_SILENCE_MS);
    function stop() {
      stopped = true;
      clearTimeout(timer);
      source.removeEventListener?.("heartbeat", pulse);
      source.removeEventListener?.("message", heard);
    }
    source.addEventListener?.("heartbeat", pulse);
    source.addEventListener?.("message", heard);
    return stop;
  }

  return { watchStream };
});

export const { watchStream } = streamHealthFor(standalone);
