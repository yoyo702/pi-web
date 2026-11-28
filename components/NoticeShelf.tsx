"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { MAX_CHAT_NOTICES, NOTICE_LABELS, noticesText, type NoticeItem } from "@/lib/chat-notices";
import { CopyTextButton } from "./CopyTextButton";

function NoticeCard({ notice, paused, onDismiss, onCopyingChange }: {
  notice: NoticeItem;
  paused: boolean;
  onDismiss: (id: string) => void;
  onCopyingChange: (copying: boolean) => void;
}) {
  // Each card owns its timer: unrelated arrivals must not extend older notices.
  // A repeat or the end of an interaction starts a fresh five seconds.
  useEffect(() => {
    if (paused) return;
    const timer = setTimeout(() => onDismiss(notice.id), 5000);
    return () => clearTimeout(timer);
  }, [notice.id, notice.count, notice.message, notice.type, paused, onDismiss]);
  return <article className="notice-shelf-item" data-type={notice.type}>
    <header className="notice-shelf-item-header">
      <strong>{NOTICE_LABELS[notice.type]}{(notice.count ?? 1) > 1 && <span className="notice-shelf-count" aria-label={`Repeated ${notice.count} times`}>×{notice.count}</span>}</strong>
      <div className="notice-shelf-actions">
        <CopyTextButton text={notice.message} ariaLabel="Copy notice" onCopyingChange={onCopyingChange} />
        <button type="button" aria-label="Dismiss notice" onClick={(event) => {
          event.currentTarget.blur();
          onDismiss(notice.id);
        }}>Dismiss</button>
      </div>
    </header>
    <div className="notice-shelf-message" role={notice.type === "error" || notice.type === "warning" ? "alert" : "status"}>{notice.message}</div>
  </article>;
}

type NoticeShelfProps = {
  notices: NoticeItem[];
  onDismiss: (id: string) => void;
  onClear: () => void;
};

export function NoticeShelf(props: NoticeShelfProps) {
  return props.notices.length ? <ActiveNoticeShelf {...props} /> : null;
}

function ActiveNoticeShelf({ notices, onDismiss, onClear }: NoticeShelfProps) {
  const rootRef = useRef<HTMLElement>(null);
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
  }, []);
  const paused = hovered || focused || selected || copying > 0;
  return <section ref={rootRef} className="notice-shelf" aria-label="Conversation notices" tabIndex={-1}
    onPointerEnter={(event) => { if (event.pointerType === "mouse") setHovered(true); }}
    onPointerLeave={() => setHovered(false)}
    onPointerDown={(event) => { if (event.pointerType !== "mouse") event.currentTarget.focus({ preventScroll: true }); }}
    onFocusCapture={() => setFocused(true)}
    onBlurCapture={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}>
    <header className="notice-shelf-header">
      <strong>Notices <span>({notices.length}{notices.length === MAX_CHAT_NOTICES ? " recent" : ""})</span></strong>
      <div className="notice-shelf-actions">
        <CopyTextButton text={noticesText(notices)} label="Copy all" ariaLabel="Copy all notices" onCopyingChange={onCopyingChange} />
        <button type="button" onClick={onClear} aria-label="Dismiss all notices">Dismiss all</button>
      </div>
    </header>
    <div className="notice-shelf-list" tabIndex={0} aria-label="Scrollable notices">
      {notices.map((notice) => <NoticeCard key={notice.id} notice={notice} paused={paused} onDismiss={onDismiss} onCopyingChange={onCopyingChange} />)}
    </div>
  </section>;
}
