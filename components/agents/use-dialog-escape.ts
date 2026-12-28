"use client";

import { useEffect, useRef } from "react";
import { isComposingKeyEvent } from "@/lib/keyboard";

/** Open dialogs, the one on top last. */
const open: object[] = [];

/** Escape cancels the dialog on top, and nothing underneath it. */
export function useDialogEscape(onCancel: () => void, disabled: boolean) {
  const cancel = useRef(onCancel);
  useEffect(() => { cancel.current = onCancel; });
  useEffect(() => {
    // Also of those that are there but closed.
    if (disabled) return;
    const self = {};
    open.push(self);
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || open.at(-1) !== self) return;
      // An IME committing composed text with Escape (e.g. cancelling a
      // candidate window) must not also close the dialog underneath it.
      if (isComposingKeyEvent(event)) return;
      // On the window, before the menus and panels that listen on the document.
      event.preventDefault();
      event.stopPropagation();
      cancel.current();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => { window.removeEventListener("keydown", handleKeyDown, true); open.splice(open.indexOf(self), 1); };
  }, [disabled]);
}
