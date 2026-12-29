"use client";

import { useCallback, useRef, useState, type DragEvent } from "react";

const hasFiles = (event: DragEvent) => event.dataTransfer.types.includes("Files");

/** Takes files dropped anywhere on an element: `handlers` go on it, `over` is true while files are above it. */
export function useDragDrop(onDrop: (files: File[]) => void) {
  const [over, setOver] = useState(false);
  // Every child that is entered or left reports it too.
  const depth = useRef(0);
  return {
    over,
    handlers: {
      onDragEnter: useCallback((event: DragEvent) => { if (!hasFiles(event)) return; event.preventDefault(); depth.current++; setOver(true); }, []),
      onDragOver: useCallback((event: DragEvent) => { if (hasFiles(event)) event.preventDefault(); }, []),
      onDragLeave: useCallback((event: DragEvent) => { if (hasFiles(event) && --depth.current <= 0) { depth.current = 0; setOver(false); } }, []),
      onDrop: useCallback((event: DragEvent) => { if (!hasFiles(event)) return; event.preventDefault(); depth.current = 0; setOver(false); onDrop(Array.from(event.dataTransfer.files)); }, [onDrop]),
    },
  };
}
