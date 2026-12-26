"use client";
import { useEffect, useRef, useState } from "react";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { comparePosition, type Position } from "@/lib/chat-position";
import { subscribePageResume } from "@/lib/page-resume";

type Sample = { url: string; cursor: string; server?: Position; at: number; ms: number };

// A streamed event can arrive before the probe response. Never replace a
// newer local view with a snapshot just because a sample was in flight.
export function useChatPosition(url: string | undefined, open: boolean, readCursor: () => string, recover?: () => void) {
  const { fetch } = useWorkspaceScope();
  const [sample, setSample] = useState<Sample>();
  const [tick, check] = useState(0);
  const retry = useRef(recover);
  retry.current = recover;
  const lastRecovery = useRef({ url: "", at: 0 });
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    let inFlight = false;
    let recovery: number | undefined;
    const probe = async () => {
      const cursor = readCursor();
      if (inFlight || document.hidden || !cursor) return;
      inFlight = true;
      const start = performance.now();
      let server: Position | undefined;
      try {
        const path = url + (url.includes("?") ? "&" : "?") + new URLSearchParams({ after: cursor });
        const response = await fetch(path, { cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]) });
        if (response.ok) server = await response.json();
      } catch { /* Keep the conversation visible when a probe fails. */ }
      finally { inFlight = false; }
      if (controller.signal.aborted) return;
      const at = Date.now();
      setSample({ url, cursor, at, server, ms: Math.round(performance.now() - start) });
      window.clearTimeout(recovery);
      if (!server || !["behind", "replaced", "expired"].includes(comparePosition(server, cursor))) return;
      // Give normal SSE replay a chance to close the gap before reloading.
      recovery = window.setTimeout(() => {
        if (document.hidden || cursor !== readCursor() || !retry.current) return;
        if (lastRecovery.current.url === url && Date.now() - lastRecovery.current.at < 15000) return;
        lastRecovery.current = { url, at: Date.now() };
        retry.current();
      }, 1200);
    };
    void probe();
    const stop = subscribePageResume(() => void probe(), document, window, false);
    const timer = window.setInterval(() => void probe(), open ? 5000 : 30000);
    return () => { controller.abort(); stop(); clearInterval(timer); clearTimeout(recovery); };
  }, [url, fetch, readCursor, open, tick]);
  return { sample: sample?.url === url ? sample : undefined, check: () => check(value => value + 1) };
}
