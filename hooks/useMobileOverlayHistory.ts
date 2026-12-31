"use client";

import { useCallback, useEffect, useRef } from "react";

/** Set on the Back that closed an overlay, or that an overlay sent when it was closed: for the Hub around the page
 * it is not a Back of its own. */
export const CLOSED_OVERLAY = "piWebClosedOverlay";

/**
 * On mobile, give open overlays (sidebar drawer, right panel) a history entry
 * so the system back gesture closes them instead of leaving the page.
 */
export function useMobileOverlayHistory({ isMobile, ready, overlayOpen, onBack }: {
  isMobile: boolean;
  /** False until the mobile layout has settled after hydration. */
  ready: boolean;
  overlayOpen: boolean;
  /** Close every overlay after the user navigates back. */
  onBack: () => void;
}) {
  const overlayHistoryRef = useRef(false);
  const overlayHistoryReadyRef = useRef(false);
  const closingRef = useRef(false);
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;

  useEffect(() => {
    if (!isMobile) {
      overlayHistoryRef.current = false;
      overlayHistoryReadyRef.current = false;
      return;
    }
    const handlePopState = (event: PopStateEvent) => {
      const isOwn = closingRef.current;
      closingRef.current = false;
      if (isOwn || overlayHistoryRef.current) Object.assign(event, { [CLOSED_OVERLAY]: true });
      if (!overlayHistoryRef.current) return;
      overlayHistoryRef.current = false;
      onBackRef.current();
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, [isMobile]);

  useEffect(() => {
    if (!isMobile || !ready) return;
    // Hydration starts with the desktop sidebar open and then closes it for
    // mobile. Do not create a disposable history entry during that transition.
    if (!overlayHistoryReadyRef.current) {
      if (!overlayOpen) overlayHistoryReadyRef.current = true;
      return;
    }
    if (overlayOpen && !overlayHistoryRef.current) {
      window.history.pushState({ ...window.history.state, piWebMobileOverlay: true }, "");
      overlayHistoryRef.current = true;
    } else if (!overlayOpen && overlayHistoryRef.current) {
      overlayHistoryRef.current = false;
      if (window.history.state?.piWebMobileOverlay) { closingRef.current = true; window.history.back(); }
    }
  }, [isMobile, ready, overlayOpen]);

  /** Push the history entry before an overlay opens from a non-React path. */
  const prepare = useCallback(() => {
    if (!isMobile || overlayHistoryRef.current) return;
    window.history.pushState({ ...window.history.state, piWebMobileOverlay: true }, "");
    overlayHistoryRef.current = true;
  }, [isMobile]);

  // Session selection replaces this entry with its destination. Popping the
  // overlay during that replacement would race the router back to the old URL.
  const consumeForNavigation = useCallback(() => {
    if (!isMobile || !overlayHistoryRef.current) return;
    overlayHistoryRef.current = false;
    if (window.history.state?.piWebMobileOverlay) {
      const state = { ...window.history.state };
      delete state.piWebMobileOverlay;
      window.history.replaceState(state, "");
    }
  }, [isMobile]);

  return { prepare, consumeForNavigation };
}
