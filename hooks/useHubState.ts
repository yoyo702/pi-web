"use client";

import { useEffect, useState } from "react";
import { watchStream } from "@/lib/stream-health";
import { subscribePageResume } from "@/lib/page-resume";
import { hubRequest } from "@/lib/hub-client";
import { settleState, type HubState } from "@/lib/hub-shell";

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
/** Shorter interruptions are not shown. */
const GRACE_MS = 3_000;

/** The state of all machines, pushed by the hub. `live` turns false while there is no connection to it. */
export function useHubState(): { hub: HubState | null; live: boolean } {
  const [hub, setHub] = useState<HubState | null>(null);
  const [live, setLive] = useState(true);

  useEffect(() => {
    let source: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    let stopWatch: (() => void) | undefined;
    let delay = RECONNECT_MIN_MS;
    const cancelReconnect = () => { if (reconnectTimer) clearTimeout(reconnectTimer); reconnectTimer = null; };
    const cancelGrace = () => { if (graceTimer) clearTimeout(graceTimer); graceTimer = null; };

    const open = () => {
      cancelReconnect();
      stopWatch?.();
      source?.close();
      const current = new EventSource("/api/hub/events");
      source = current;
      stopWatch = watchStream(current, () => {
        if (source !== current) return;
        setLive(false);
        open();
      }, true);
      const draftsChanged = () => window.dispatchEvent(new Event("hub-drafts-changed"));
      const repliesChanged = () => window.dispatchEvent(new Event("hub-quick-replies-changed"));
      current.addEventListener("quick-replies", repliesChanged);
      current.addEventListener("open", repliesChanged);
      current.addEventListener("drafts", draftsChanged);
      current.addEventListener("open", draftsChanged);
      current.onmessage = (event) => {
        if (source !== current) return;
        let data: { type?: string; state?: HubState };
        try { data = JSON.parse(event.data); } catch { return; }
        const { type, state } = data;
        if (type !== "state" || !state) return;
        delay = RECONNECT_MIN_MS;
        cancelGrace();
        setLive(true);
        setHub((previous) => settleState(previous, state));
      };
      current.onerror = () => {
        if (source !== current) return;
        graceTimer ??= setTimeout(() => setLive(false), GRACE_MS);
        // Network errors are retried by EventSource itself; a refusal closes it for good.
        if (current.readyState !== EventSource.CLOSED) return;
        stopWatch?.();
        // EventSource does not say why it was refused. When the sign-in has expired, this request shows AuthExpiryGuard's notice.
        void hubRequest("GET", "state").catch(() => {});
        reconnectTimer = setTimeout(open, delay);
        delay = Math.min(delay * 2, RECONNECT_MAX_MS);
      };
    };
    open();
    // Focus fires on transitions between the hub and its machine frames.
    const stopResume = subscribePageResume(() => {
      delay = RECONNECT_MIN_MS;
      open();
    }, document, window, false);
    return () => {
      stopResume();
      cancelReconnect();
      cancelGrace();
      stopWatch?.();
      source?.close();
      source = null;
    };
  }, []);

  return { hub, live };
}
