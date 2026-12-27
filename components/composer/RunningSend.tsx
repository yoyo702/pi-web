import { ArrowUp, ChevronDown, ListPlus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useIsMobile } from "@/hooks/useIsMobile";

export function RunningSend({ steer, queue, disabled, reason }: {
  steer?: () => void; queue?: () => void; disabled: boolean; reason?: string;
}) {
  const mobile = useIsMobile();
  const dialog = useRef<HTMLDialogElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const held = useRef(false);
  const [open, setOpen] = useState(false);
  const cancel = () => window.clearTimeout(timer.current);
  useEffect(() => cancel, []);
  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    el.showModal();
    return () => el.close();
  }, [open]);
  if (!steer && !queue) return null;
  const choose = (send: () => void) => { setOpen(false); send(); };
  return <div className="running-send">
    <button type="button" disabled={disabled} aria-label={steer ? "Steer" : "Queue"}
      title={reason || (steer ? "Guide this turn" : "Send after this turn")} data-hint=""
      onPointerDown={event => {
        held.current = false;
        if (!event.isPrimary || event.button || !steer || !queue) return;
        cancel();
        timer.current = window.setTimeout(() => { held.current = true; setOpen(true); }, 450);
      }}
      onPointerCancel={cancel} onPointerLeave={cancel} onPointerUp={cancel}
      onContextMenu={event => event.preventDefault()}
      onClick={event => { if (!held.current || event.detail === 0) (steer ?? queue)?.(); }}>
      {steer ? <ArrowUp size={18} /> : <ListPlus size={18} />}{!mobile && (steer ? "Steer" : "Queue")}
    </button>
    {steer && queue && (mobile ?
      <button type="button" aria-label="Send options" aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(true)}><ChevronDown size={16} /></button> :
      <button type="button" disabled={disabled} title={reason || "Send after this turn"} onClick={queue}>Queue</button>)}
    {open && steer && queue && createPortal(<dialog ref={dialog} className="composer-actions-sheet" aria-label="Send options"
      onCancel={() => setOpen(false)} onClick={event => { event.stopPropagation(); if (event.target === event.currentTarget) setOpen(false); }}
      onKeyDown={event => event.stopPropagation()}>
      <div className="composer-actions-content">
        <header><strong>Send options</strong><button type="button" onClick={() => setOpen(false)}>Close</button></header>
        {reason && <p>{reason}</p>}
        <button type="button" disabled={disabled} onClick={() => choose(steer)}><ArrowUp/>Steer · Guide this turn</button>
        <button type="button" disabled={disabled} onClick={() => choose(queue)}><ListPlus/>Queue · Send after this turn</button>
      </div>
    </dialog>, document.body)}
  </div>;
}
