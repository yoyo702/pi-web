import { useRef, type TouchEvent } from "react";

// Bind only to the mobile title or a conversation row. Leave the edges
// for system navigation, and vertical movement and pinching to the browser.
export function useHubSwipe(selector?: string) {
  const origin = useRef<{ el: EventTarget; x: number; y: number } | null>(null);
  return (open: (direction: "left" | "right") => void) => ({
    onTouchStart(event: TouchEvent) {
      if (selector && (!(event.target instanceof Element) || !event.target.closest(selector))) {
        origin.current = null;
        return;
      }
      const touch = event.touches[0];
      origin.current = event.touches.length === 1 && touch.clientX > 28 && touch.clientX < innerWidth - 28
        ? { el: event.currentTarget, x: touch.clientX, y: touch.clientY } : null;
    },
    onTouchCancel() { origin.current = null; },
    onTouchEnd(event: TouchEvent) {
      const start = origin.current;
      origin.current = null;
      if (!start || start.el !== event.currentTarget || event.touches.length || window.getSelection()?.toString()) return;
      const touch = event.changedTouches[0];
      if (Math.abs(touch.clientX - start.x) >= 72 && Math.abs(touch.clientY - start.y) < 24) {
        open(touch.clientX < start.x ? "left" : "right");
      }
    },
  });
}
