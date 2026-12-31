"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { MAX_CHAT_NOTICES, NOTICE_LABELS, noticeSummary, noticesText, type NoticeItem } from "@/lib/chat-notices";
import { CopyTextButton } from "./CopyTextButton";

const Count = ({ count = 1 }: { count?: number }) => count > 1 ? <span className="notice-shelf-count" aria-label={`Repeated ${count} times`}>×{count}</span> : null;

/** Each notice owns its timer: unrelated arrivals must not extend older ones.
 * A repeat or the end of an interaction starts a fresh five seconds. */
function NoticeTimer({ notice, paused, onDismiss }: { notice: NoticeItem; paused: boolean; onDismiss: (id: string) => void }) {
  useEffect(() => {
    if (paused) return;
    const timer = setTimeout(() => onDismiss(notice.id), 5000);
    return () => clearTimeout(timer);
  }, [notice.id, notice.count, notice.message, notice.type, paused, onDismiss]);
  return null;
}

function NoticeCard({ notice, onDismiss, onCopyingChange }: {
  notice: NoticeItem;
  onDismiss: (id: string) => void;
  onCopyingChange: (copying: boolean) => void;
}) {
  return <article className="notice-shelf-item" data-type={notice.type}>
    <div className="notice-shelf-actions">
      <CopyTextButton icon text={notice.message} ariaLabel="Copy notice" onCopyingChange={onCopyingChange} />
      <button type="button" className="is-icon" aria-label="Dismiss notice" title="Dismiss" onClick={(event) => {
        event.currentTarget.blur();
        onDismiss(notice.id);
      }}><X size={14} aria-hidden="true" /></button>
    </div>
    <strong>{NOTICE_LABELS[notice.type]}<Count count={notice.count} /></strong>
    <div className="notice-shelf-message" role={notice.type === "error" || notice.type === "warning" ? "alert" : "status"}>{notice.message}</div>
  </article>;
}

/** Whether the user is reading, selecting or copying in `rootRef`, and the handlers that tell. */
function useReading(rootRef: RefObject<HTMLElement | null>) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [selected, setSelected] = useState(false);
  const [copying, setCopying] = useState(0);
  const onCopyingChange = useCallback((active: boolean) => setCopying((count) => Math.max(0, count + (active ? 1 : -1))), []);
  useEffect(() => {
    const updateSelection = () => {
      const root = rootRef.current;
      const selection = document.getSelection();
      setSelected(!!root && !!selection && !selection.isCollapsed && selection.rangeCount > 0
        && selection.getRangeAt(0).intersectsNode(root));
    };
    const leaveOnTouch = (event: PointerEvent) => {
      const root = rootRef.current;
      if (event.pointerType !== "mouse" && root && !root.contains(event.target as Node)) {
        if (document.activeElement instanceof HTMLElement && root.contains(document.activeElement)) document.activeElement.blur();
        setFocused(false);
      }
    };
    document.addEventListener("selectionchange", updateSelection);
    document.addEventListener("pointerdown", leaveOnTouch);
    return () => {
      document.removeEventListener("selectionchange", updateSelection);
      document.removeEventListener("pointerdown", leaveOnTouch);
    };
  }, [rootRef]);
  return { reading: hovered || focused || selected || copying > 0, onCopyingChange, handlers: {
    tabIndex: -1,
    onPointerEnter: (event: React.PointerEvent) => { if (event.pointerType === "mouse") setHovered(true); },
    onPointerLeave: () => setHovered(false),
    onPointerDown: (event: React.PointerEvent<HTMLElement>) => { if (event.pointerType !== "mouse") event.currentTarget.focus({ preventScroll: true }); },
    onFocusCapture: () => setFocused(true),
    onBlurCapture: (event: React.FocusEvent) => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); },
  } };
}

type NoticeShelfProps = {
  notices: NoticeItem[];
  onDismiss: (id: string) => void;
};

/** Errors and warnings, in full and with a place of their own in the layout. */
export function NoticeShelf(props: NoticeShelfProps) {
  return props.notices.length ? <ActiveNoticeShelf {...props} /> : null;
}

function ActiveNoticeShelf({ notices, onDismiss }: NoticeShelfProps) {
  const rootRef = useRef<HTMLElement>(null);
  const { reading, handlers, onCopyingChange } = useReading(rootRef);
  return <section ref={rootRef} className="notice-shelf" aria-label="Conversation notices" {...handlers}>
    {notices.map((notice) => <NoticeTimer key={notice.id} notice={notice} paused={reading} onDismiss={onDismiss} />)}
    {notices.length > 1 && <header className="notice-shelf-header">
      <strong>Notices <span>({notices.length}{notices.length === MAX_CHAT_NOTICES ? " recent" : ""})</span></strong>
      <div className="notice-shelf-actions">
        <CopyTextButton text={noticesText(notices)} label="Copy all" ariaLabel="Copy all notices" onCopyingChange={onCopyingChange} />
        <button type="button" onClick={() => notices.forEach(({ id }) => onDismiss(id))} aria-label="Dismiss all notices">Dismiss all</button>
      </div>
    </header>}
    <div className="notice-shelf-list" tabIndex={0} aria-label="Scrollable notices">
      {notices.map((notice) => <NoticeCard key={notice.id} notice={notice} onDismiss={onDismiss} onCopyingChange={onCopyingChange} />)}
    </div>
  </section>;
}

/** What is only good to know: one line with the latest, which opens to all of it. `floating` lies over the
 * top of the conversation, so that notices coming and going never move what the user reads. */
export function NoticeLine({ floating, ...props }: NoticeShelfProps & { floating?: boolean }) {
  return props.notices.length ? <ActiveNoticeLine floating={floating} {...props} /> : null;
}

function ActiveNoticeLine({ notices, onDismiss, floating }: NoticeShelfProps & { floating?: boolean }) {
  const rootRef = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  const { reading, handlers, onCopyingChange } = useReading(rootRef);
  const [latest] = notices, all = () => notices.forEach(({ id }) => onDismiss(id));
  return <section ref={rootRef} className="notice-line" data-floating={floating || undefined} data-open={open || undefined} aria-label="Conversation information" {...handlers}>
    {notices.map((notice) => <NoticeTimer key={notice.id} notice={notice} paused={reading} onDismiss={onDismiss} />)}
    <header>
      <button type="button" className="notice-line-text" aria-expanded={open} title={open ? "Show less" : "Show all"} onClick={(event) => {
        // Closed again, it goes by itself.
        if (open) event.currentTarget.blur();
        setOpen(!open);
      }}>
        <i data-type={latest.type} aria-hidden="true" />
        <span aria-live="polite">{open ? `Information (${notices.length})` : noticeSummary(latest.message)}</span>
        {!open && <Count count={latest.count} />}
        {!open && notices.length > 1 && <b aria-label={`${notices.length - 1} more`}>+{notices.length - 1}</b>}
        {open ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
      </button>
      <button type="button" className="notice-line-close" aria-label="Dismiss information" title="Dismiss" onClick={all}><X size={14} aria-hidden="true" /></button>
    </header>
    {open && <div className="notice-shelf-list" tabIndex={0} aria-label="Scrollable information">
      {notices.map((notice) => <NoticeCard key={notice.id} notice={notice} onDismiss={onDismiss} onCopyingChange={onCopyingChange} />)}
    </div>}
  </section>;
}
