import { useEffect, useEffectEvent, type RefObject } from "react";
import { Ellipsis, Quote } from "lucide-react";

export function QuoteButton({ text }: { text: string }) {
  return <button type="button" title="Quote, copy or save message" aria-label="Quote message" className="message-quote"
    onClick={event => event.currentTarget.dispatchEvent(new CustomEvent("quote-message", { bubbles: true, detail: text }))}>
    <Quote size={13} /><Ellipsis size={17} />
  </button>;
}

// One listener per conversation, including when several agent tabs are mounted.
export function useMessageQuote(trigger: RefObject<HTMLButtonElement | null>, show: (text: string, entryId?: string) => void) {
  const offer = useEffectEvent(show);
  useEffect(() => {
    const root = trigger.current?.closest<HTMLElement>(".pi-chat, .codex-aui-thread");
    if (!root) return;
    let timer: number | undefined;
    let x = 0, y = 0;
    const cancel = () => { window.clearTimeout(timer); timer = undefined; };
    const start = (event: PointerEvent) => {
      cancel();
      if (!event.isPrimary || event.pointerType === "mouse" || !(event.target instanceof Element)) return;
      if (event.target.closest("a, button, input, textarea, img, summary")) return;
      const source = event.target.closest(".markdown-user-message, .message-quote-source");
      const button = event.target.closest(".markdown-code-block")?.querySelector<HTMLButtonElement>(".quote-code") ?? source?.closest("[data-chat-message]")?.querySelector<HTMLButtonElement>(".message-quote");
      if (!button || !source) return;
      x = event.clientX;
      y = event.clientY;
      const selection = window.getSelection();
      const excerpt = selection && source.contains(selection.anchorNode) && source.contains(selection.focusNode)
        ? selection.toString().trim() : "";
      timer = window.setTimeout(() => {
        if (!button.isConnected) return;
        const selected = window.getSelection();
        if (!excerpt && selected && !selected.isCollapsed) return;
        if (excerpt) offer(excerpt, button.closest<HTMLElement>("[data-entry-id]")?.dataset.entryId);
        else button.click();
      }, 430);
    };
    const move = (event: PointerEvent) => {
      if (timer !== undefined && Math.hypot(event.clientX - x, event.clientY - y) > 10) cancel();
    };
    const quote = (event: Event) => offer((event as CustomEvent<string>).detail, (event.target as Element).closest<HTMLElement>("[data-entry-id]")?.dataset.entryId);
    root.addEventListener("quote-message", quote);
    root.addEventListener("pointerdown", start);
    root.addEventListener("pointermove", move);
    root.addEventListener("pointerup", cancel);
    root.addEventListener("pointercancel", cancel);
    root.addEventListener("scroll", cancel, true);
    return () => {
      cancel();
      root.removeEventListener("quote-message", quote);
      root.removeEventListener("pointerdown", start);
      root.removeEventListener("pointermove", move);
      root.removeEventListener("pointerup", cancel);
      root.removeEventListener("pointercancel", cancel);
      root.removeEventListener("scroll", cancel, true);
    };
  }, [trigger]);
}
