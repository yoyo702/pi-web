"use client";

import { useEffect, useState } from "react";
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
    let delay = RECONNECT_MIN_MS;
    const cancelReconnect = () => { if (reconnectTimer) clearTimeout(reconnectTimer); reconnectTimer = null; };
    const cancelGrace = () => { if (graceTimer) clearTimeout(graceTimer); graceTimer = null; };

    const open = () => {
      cancelReconnect();
      source?.close();
      const current = new EventSource("/api/hub/events");
      source = current;
      current.onmessage = (event) => {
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
        graceTimer ??= setTimeout(() => setLive(false), GRACE_MS);
        // Network errors are retried by EventSource itself; a refusal closes it for good.
        if (current.readyState !== EventSource.CLOSED || source !== current) return;
        // EventSource does not say why it was refused. When the sign-in has expired, this request shows AuthExpiryGuard's notice.
        void hubRequest("GET", "state").catch(() => {});
        reconnectTimer = setTimeout(open, delay);
        delay = Math.min(delay * 2, RECONNECT_MAX_MS);
      };
    };
    open();
    // As lib/page-resume.ts, but not on focus: this window gets that with every click that comes from a machine's page.
    const resume = () => { if (document.visibilityState === "visible") { delay = RECONNECT_MIN_MS; open(); } };
    const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) resume(); };
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("online", resume);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("online", resume);
      window.removeEventListener("pageshow", onPageShow);
      cancelReconnect();
      cancelGrace();
      source?.close();
    };
  }, []);

  return { hub, live };
}
