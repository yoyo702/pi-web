import { useLayoutEffect, type RefObject } from "react";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";

export function readingAnchor(storage: { getItem: (key: string) => string | null }, id: string) {
  try {
    const value = JSON.parse(storage.getItem("reading:" + id) || "null");
    if (Number.isFinite(value?.top) && Number.isFinite(value.offset) && typeof value.id === "string") return value.id as string;
  } catch { /* Unavailable or invalid tab storage. */ }
  return null;
}

// Markdown wraps differently on a phone. Keep the paragraph at the
// viewport edge stable without storing any of its contents.
function readingBlocks(entry: HTMLElement) {
  return entry.querySelectorAll<HTMLElement>(".message-quote-source > *");
}

function blockAtTop(entry: HTMLElement, top: number) {
  const blocks = readingBlocks(entry);
  let low = 0, high = blocks.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (blocks[mid].getBoundingClientRect().bottom <= top) low = mid + 1;
    else high = mid;
  }
  const rect = blocks[low]?.getBoundingClientRect();
  if (rect && rect.top <= top) return { index: low, offset: rect.top - top };
}

// Per-tab reading progress. Persist only a position, never message text.
export function useReadingPosition(ref: RefObject<HTMLElement | null>, id: string | undefined,
  ready: boolean, follow: RefObject<boolean>, setReading: (reading: boolean) => void, initial?: RefObject<boolean>) {
  const { workspaceTabStorage: storage } = useWorkspaceScope();
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !ready || !id) return;
    const key = "reading:" + id;
    let timer = 0;
    let frame = 0;
    const cancel = () => cancelAnimationFrame(frame);
    const events = new AbortController();
    function save() {
      if (!el?.clientHeight) return;
      try {
        if (el.scrollHeight - el.clientHeight - el.scrollTop < 48) storage.removeItem(key);
        else {
          const top = el.getBoundingClientRect().top;
          const messages = el.querySelectorAll<HTMLElement>("[data-entry-id]");
          let start = 0, end = messages.length;
          while (start < end) {
            const mid = (start + end) >>> 1;
            if (messages[mid].getBoundingClientRect().bottom > top) end = mid;
            else start = mid + 1;
          }
          const anchor = messages[start];
          storage.setItem(key, JSON.stringify({ top: el.scrollTop, id: anchor?.dataset.entryId,
            block: anchor && blockAtTop(anchor, top),
            offset: anchor ? anchor.getBoundingClientRect().top - top : 0 }));
        }
      } catch { /* Browser storage may be disabled. */ }
    }
    try {
      const saved = JSON.parse(storage.getItem(key) || "null");
      if (saved && Number.isFinite(saved.top)) {
        // The thread renderer may commit its messages after its owning panel.
        // Re-query the anchor during layout instead of retaining a replaced node.
        const selector = saved.id && '[data-entry-id="' + CSS.escape(saved.id) + '"]';
        let remaining = 12;
        follow.current = false;
        if (initial) initial.current = true;
        const restore = () => {
          const anchor = selector && el.querySelector<HTMLElement>(selector);
          if (anchor) {
            const block = Number.isSafeInteger(saved.block?.index) && Number.isFinite(saved.block.offset)
              ? readingBlocks(anchor)[saved.block.index] : undefined;
            const delta = (block ?? anchor).getBoundingClientRect().top - el.getBoundingClientRect().top
              - (block ? saved.block.offset : saved.offset);
            if (Math.abs(delta) > 1) el.scrollTo({ top: el.scrollTop + delta, behavior: "instant" });
          } else if (!selector) el.scrollTop = saved.top;
          if (--remaining) frame = requestAnimationFrame(restore);
          else {
            if (selector && !anchor) el.scrollTop = el.scrollHeight;
            follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 48;
            setReading(!follow.current);
            save();
          }
        };
        restore();
        for (const event of ["wheel", "pointerdown", "touchstart", "keydown"]) {
          window.addEventListener(event, cancel, { signal: events.signal, passive: true });
        }
        setReading(true);
      } else if (!initial) follow.current = true;
    } catch { /* Ignore invalid or unavailable progress. */ }
    const scroll = () => {
      clearTimeout(timer);
      timer = window.setTimeout(save, 140);
    };
    el.addEventListener("scroll", scroll, { passive: true });
    window.addEventListener("pagehide", save);
    return () => {
      events.abort();
      cancel();
      clearTimeout(timer);
      el.removeEventListener("scroll", scroll);
      window.removeEventListener("pagehide", save);
      save();
    };
  }, [storage, id, ready, ref, follow, setReading, initial]);
}
