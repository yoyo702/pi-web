import { useEffect, useRef, type MouseEvent, type PointerEvent } from "react";

/** Keep normal project switching on tap and allow a finger to scroll the list. */
export function useProjectPress() {
  const timer = useRef<number | undefined>(undefined);
  const touch = useRef<{ button: HTMLButtonElement; x: number; y: number; opened: boolean } | null>(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (open: (button: HTMLButtonElement) => void, reset?: () => void) => ({
    onPointerDown(event: PointerEvent<HTMLButtonElement>) {
      clearTimeout(timer.current);
      touch.current = null;
      reset?.();
      if (event.pointerType !== "touch" || !event.isPrimary) return;
      const button = event.currentTarget;
      touch.current = { button, x: event.clientX, y: event.clientY, opened: false };
      timer.current = window.setTimeout(() => {
        if (!touch.current || !button.isConnected) return;
        touch.current.opened = true;
        open(button);
      }, 500);
    },
    onPointerMove(event: PointerEvent<HTMLButtonElement>) {
      const start = touch.current;
      if (start && Math.hypot(start.x - event.clientX, start.y - event.clientY) > 10) clearTimeout(timer.current);
    },
    onPointerUp() { clearTimeout(timer.current); },
    onPointerCancel() { clearTimeout(timer.current); },
    onContextMenu(event: MouseEvent<HTMLButtonElement>) {
      if (touch.current?.button === event.currentTarget) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    onClickCapture(event: MouseEvent<HTMLButtonElement>) {
      if (touch.current?.opened && touch.current.button === event.currentTarget && event.detail) {
        event.preventDefault();
        event.stopPropagation();
      }
      touch.current = null;
    },
  });
}
