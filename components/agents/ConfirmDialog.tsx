"use client";

import { useLayoutEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useDialogEscape } from "./use-dialog-escape";

export const dialogOverlayStyle: CSSProperties = { position: "fixed", inset: 0, zIndex: 1000, display: "grid", placeItems: "center", padding: 20, background: "rgb(0 0 0 / 55%)" };
export const dialogStyle: CSSProperties = { width: "min(100%, 460px)", maxHeight: "min(720px, 90vh)", overflowY: "auto", padding: 18, border: "1px solid var(--border)", borderRadius: 10, background: "var(--bg-panel)", color: "var(--text)", boxShadow: "0 20px 60px rgb(0 0 0 / 45%)" };
export const dialogButtonStyle: CSSProperties = { padding: "6px 9px", border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg-hover)", color: "var(--text)", cursor: "pointer", font: "11.5px/1.3 inherit" };

/** A modal yes/no question; destructive confirms are red. Esc and a click outside cancel. */
export function ConfirmDialog({ title, description, confirmLabel, cancelLabel = "Cancel", destructive = false, busy = false, confirmDisabled = busy, role = "dialog", question, onCancel, onConfirm, children }: {
  title: string; description: string; confirmLabel: string;
  /** Null for something the user only takes note of. */
  cancelLabel?: string | null;
  destructive?: boolean; busy?: boolean; confirmDisabled?: boolean; role?: "dialog" | "alertdialog";
  /** What was asked, word for word. */
  question?: { kind: string; message: string };
  onCancel: () => void; onConfirm: () => void; children?: ReactNode;
}) {
  const root = useRef<HTMLDialogElement>(null), confirm = useRef<HTMLButtonElement>(null);
  useDialogEscape(onCancel, busy);
  useLayoutEffect(() => {
    const opener = document.activeElement, dialog = root.current!;
    // Above other <dialog>s too, which no z-index reaches. Older Safari has none of them.
    if (typeof dialog.showModal === "function") dialog.showModal(); else dialog.setAttribute("open", "");
    // Enter answers it, as in the browser's own dialogs.
    (dialog.querySelector<HTMLElement>("input, textarea, select") ?? confirm.current)?.focus();
    const keepFocus = (event: KeyboardEvent) => {
      // Still held down from what opened it: no answer.
      if (event.key === "Enter" && event.repeat && event.target instanceof HTMLButtonElement) event.preventDefault();
      if (event.key !== "Tab") return;
      const items = [...dialog.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]")];
      const index = items.indexOf(document.activeElement as HTMLElement), next = event.shiftKey ? index - 1 : index + 1;
      if (index >= 0 && next >= 0 && next < items.length) return;
      event.preventDefault();
      (event.shiftKey ? items.at(-1) : items[0])?.focus();
    };
    dialog.addEventListener("keydown", keepFocus);
    return () => {
      dialog.removeEventListener("keydown", keepFocus);
      // Closing it gives the focus back to where it was.
      if (typeof dialog.close === "function") dialog.close();
      else if (opener instanceof HTMLElement) opener.focus();
    };
  }, []);
  return createPortal(<dialog ref={root} role={role} aria-modal="true" aria-label={title} className="confirm-dialog" data-question={question?.message} data-kind={question?.kind} onCancel={(event) => { event.preventDefault(); if (!busy) onCancel(); }} onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onCancel(); }}>
    <section>
      <h2>{title}</h2>
      {description && <p>{description}</p>}
      {children}
      <footer>
        {cancelLabel && <button type="button" disabled={busy} onClick={onCancel}>{cancelLabel}</button>}
        <button ref={confirm} type="button" className={destructive ? "is-danger" : "is-primary"} disabled={confirmDisabled} onClick={onConfirm}>{busy ? "Working…" : confirmLabel}</button>
      </footer>
    </section>
  </dialog>, document.body);
}
