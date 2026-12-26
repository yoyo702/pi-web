"use client";

import { useEffect } from "react";
import { keyboardSpace } from "@/lib/keyboard-space";

/**
 * Tells app/globals.css what the on-screen keyboard covers, as --covered-top and
 * --covered-bottom. The hub's page ends there, and with it the frames: a page in
 * a frame cannot see the keyboard. For the same reason its own way of staying
 * above it (AgentTerminalPanel) does nothing there, so they do not add up.
 */
export function useKeyboardSpace() {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const { style } = document.documentElement;
    let top = 0;
    const measure = () => {
      const space = keyboardSpace(window.innerHeight, viewport, top);
      top = space.top;
      style.setProperty("--covered-top", `${space.top}px`);
      style.setProperty("--covered-bottom", `${space.bottom}px`);
    };
    measure();
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    const events = new AbortController();
    for (const event of ["resize", "scroll"]) viewport.addEventListener(event, schedule, { signal: events.signal });
    for (const event of ["resize", "pageshow", "focusin", "focusout", "orientationchange"]) {
      window.addEventListener(event, schedule, { signal: events.signal });
    }
    return () => {
      events.abort();
      cancelAnimationFrame(frame);
      style.removeProperty("--covered-top");
      style.removeProperty("--covered-bottom");
    };
  }, []);
}
