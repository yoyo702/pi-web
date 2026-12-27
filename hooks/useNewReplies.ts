"use client";

import { useEffect, useState, type RefObject } from "react";

// Count finalized replies arriving while reading history. Paging backwards and
// reconnecting a stream must not make every older reply appear new.
export function useNewReplies(
  viewport: RefObject<HTMLElement | null>,
  key: string | undefined,
  away: boolean,
  tail?: string,
) {
  const [count, setCount] = useState(0);
  useEffect(() => {
    const root = viewport.current;
    setCount(0);
    if (!root || !key || !away) return;
    const rows = () => Array.from(root.querySelectorAll<HTMLElement>("[data-readable][data-entry-id]"));
    let boundary = rows().at(-1)?.dataset.entryId;
    let frame = 0;
    const update = () => {
      frame = 0;
      const list = rows();
      const start = list.findIndex((el) => el.dataset.entryId === boundary);
      if (start < 0) {
        boundary = list.at(-1)?.dataset.entryId;
        setCount(0);
        return;
      }
      const bottom = root.getBoundingClientRect().bottom;
      let replies = 0;
      for (const el of list.slice(start + 1)) {
        if (el.getBoundingClientRect().bottom <= bottom + 1) boundary = el.dataset.entryId;
        else if (!el.hasAttribute("data-prompt")) replies++;
      }
      setCount(replies);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    const observer = new MutationObserver(schedule);
    observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-readable", "data-entry-id"],
    });
    root.addEventListener("scroll", schedule);
    return () => {
      observer.disconnect();
      root.removeEventListener("scroll", schedule);
      cancelAnimationFrame(frame);
    };
  }, [viewport, key, away]);
  return away && tail ? count : 0;
}
