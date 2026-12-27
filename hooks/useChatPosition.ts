"use client";
import { useEffect, useRef, useState } from "react";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { eventRange, positionGap, type Position } from "@/lib/chat-position";
import { subscribePageResume } from "@/lib/page-resume";

type Sample = { url: string; cursor: string; server?: Position; at: number; ms: number };

// A streamed event can arrive before the probe response. Never replace a
// newer local view with a snapshot just because a sample was in flight.
export function useChatPosition(url: string | undefined, open: boolean, readCursor: () => string, recover?: () => void) {
  const { fetch } = useWorkspaceScope();
  const [sample, setSample] = useState<Sample>();
  const [gap, setGap] = useState<{ url: string; range: NonNullable<ReturnType<typeof eventRange>> }>();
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
      if (cursor.split(":")[0] !== readCursor().split(":")[0]) return;
      setSample({ url, cursor, at, server, ms: Math.round(performance.now() - start) });
      const range = server && eventRange(server, readCursor());
      if (range) setGap({ url, range });
      window.clearTimeout(recovery);
      if (!server || !positionGap(server, cursor, readCursor())) return;
      // Wait for replay to stall, even if it advanced partway during the
      // probe. Never reload a newer runtime or interrupt an advancing stream.
      let previous = readCursor();
      const settle = () => {
        const current = readCursor();
        if (document.hidden || !retry.current || !positionGap(server, cursor, current)) return;
        if (previous !== current) {
          previous = current;
          recovery = window.setTimeout(settle, 1200);
          return;
        }
        if (lastRecovery.current.url === url && Date.now() - lastRecovery.current.at < 15000) return;
        lastRecovery.current = { url, at: Date.now() };
        retry.current();
      };
      recovery = window.setTimeout(settle, 1200);
    };
    void probe();
    const stop = subscribePageResume(() => void probe(), document, window, false);
    const timer = window.setInterval(() => void probe(), open ? 5000 : 30000);
    return () => { controller.abort(); stop(); clearInterval(timer); clearTimeout(recovery); };
  }, [url, fetch, readCursor, open, tick]);
  return { gap: gap?.url === url ? gap?.range : undefined, sample: sample && sample.url === url && sample.cursor.split(":")[0] === readCursor().split(":")[0] ? sample : undefined, check: () => check(value => value + 1) };
}
