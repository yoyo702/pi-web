"use client";

import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { CLOSED_OVERLAY } from "@/hooks/useMobileOverlayHistory";

/** Browsers keep no more entries than this per tab. From then on their number says nothing. */
const HISTORY_LIMIT = 50;
/** Nobody presses Back this soon after opening something. */
const SETTLE_MS = 300;

/**
 * The Back button in the hub's shell on phones. The tab has one history, to which
 * this page and the pages in the frames all add entries (in pi-web
 * hooks/useMobileOverlayHistory.ts), also pages that are hidden or gone by now.
 *
 * So the shell keeps an entry of its own above theirs, and puts it back whenever
 * Back takes it away. Back then reaches the shell first, except for what the page
 * on screen has added since, and never a hidden page. The shell itself never goes
 * back: that is carried out later, when something else may be on top.
 *
 * An entry knows the frames that were there when it was added or was current, and
 * Back only works in those. The one below the shell's is what the next one is
 * made from, so it has to know them too: `onPageStart` adds another entry.
 *
 * With nothing open Back goes to `onIdle`, or does nothing. A second one in a row, without touching
 * the page in between, still leaves: browsers skip entries added without a touch.
 */
export function useHubBack({ isPhone, machineId, isOpen, onBack, onIdle }: {
  isPhone: boolean;
  /** On screen. */
  machineId: string | null;
  /** Whether something of the shell is open that Back closes. */
  isOpen: boolean;
  onBack: () => void;
  /** Back with nothing open, neither here nor in the page. */
  onIdle?: () => void;
}) {
  /** How many entries there were once the shell's was added; 0 without one. */
  const length = useRef(0);
  const openedAt = useRef(0);
  const latest = useRef({ isOpen, onBack, onIdle });
  latest.current = { isOpen, onBack, onIdle };

  const addEntry = useCallback((always = false) => {
    // Any entry of a frame would have made it longer.
    if (!always && history.length === length.current && length.current < HISTORY_LIMIT) return;
    history.pushState({ ...history.state, piWebHub: true }, "");
    length.current = history.length;
  }, []);

  useLayoutEffect(() => {
    if (isOpen) openedAt.current = Date.now();
    // Once there are entries, turning the phone to the desktop layout changes nothing about them.
    if (isPhone || length.current) addEntry();
  }, [addEntry, isOpen, isPhone, machineId]);

  useEffect(() => {
    const onPopState = (event: PopStateEvent) => {
      if (!length.current) return;
      addEntry(true);
      const hasDialog = document.querySelector('[aria-modal="true"], dialog[open]') !== null;
      // Once everyone has heard of it: listeners of a window are called in the order they came, and the page's may be later.
      setTimeout(() => {
        // A page that closes its own overlay goes back a moment later, and took the shell's entry instead of its own.
        if (CLOSED_OVERLAY in event) return;
        if (latest.current.isOpen) { if (Date.now() - openedAt.current > SETTLE_MS) latest.current.onBack(); }
        // A dialog of the page has no entry of its own: Back leaves it alone, as before.
        else if (!hasDialog) latest.current.onIdle?.();
      });
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [addEntry]);

  /** A page has started in a frame. */
  const onPageStart = useCallback(() => { if (length.current) addEntry(true); }, [addEntry]);
  return { onPageStart };
}
