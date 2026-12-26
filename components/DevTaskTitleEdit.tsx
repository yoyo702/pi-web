"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Pencil, X } from "lucide-react";
import styles from "./DevTaskTitleEdit.module.css";

interface Props {
  title: string;
  /** Saves the new name; resolves to an error message, or null on success. */
  onSave(title: string): Promise<string | null>;
  /** How the title is shown when not editing (defaults to bold text). */
  render?(title: string): ReactNode;
}

/** A task name with an inline pencil: Enter saves, Esc cancels, an error stays next to the field. */
export function DevTaskTitleEdit({ title, onSave, render }: Props) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (editing) input.current?.select(); }, [editing]);

  const start = () => { setValue(title); setError(null); setEditing(true); };
  const cancel = () => { setEditing(false); setError(null); };
  const save = async () => {
    const next = value.trim();
    if (!next || next === title) return cancel();
    setBusy(true);
    try {
      const failure = await onSave(next);
      if (failure) setError(failure); else cancel();
    } finally { setBusy(false); }
  };

  if (!editing) {
    return <span className={styles.view}>
      {render ? render(title) : <strong>{title}</strong>}
      <button type="button" className={styles.icon} aria-label="Rename task" title="Rename task" onClick={start}><Pencil size={12} /></button>
    </span>;
  }
  return <span className={styles.edit}>
    <input ref={input} value={value} maxLength={120} disabled={busy} aria-label="Task name" aria-invalid={error ? true : undefined}
      onChange={(event) => setValue(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void save(); }
        else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancel(); }
      }} />
    <button type="button" className={styles.icon} aria-label="Save task name" disabled={busy} onClick={() => void save()}><Check size={13} /></button>
    <button type="button" className={styles.icon} aria-label="Cancel rename" disabled={busy} onClick={cancel}><X size={13} /></button>
    {error && <span role="alert" className={styles.error}>{error}</span>}
  </span>;
}
