"use client";

import { useId, type ReactNode } from "react";
import styles from "./ChatDock.module.css";

export interface DockMenuItemProps {
  icon?: ReactNode;
  label: string;
  /** A short second line while enabled. */
  hint?: string | null;
  disabled?: boolean;
  /** Why the entry is disabled: shown as its second line and as its accessible description. */
  reason?: string | null;
  testId?: string;
  onSelect(): void;
}

/**
 * One action in a dock item's popover menu. A disabled entry stays focusable (aria-disabled) so its
 * reason is reachable by keyboard and screen readers; selecting it does nothing.
 */
export function DockMenuItem({ icon, label, hint, disabled = false, reason, testId, onSelect }: DockMenuItemProps) {
  const lineId = useId();
  const line = disabled ? reason : hint;
  return <button type="button" role="menuitem" className={styles.menuItem} data-testid={testId} aria-disabled={disabled || undefined}
    aria-describedby={line ? lineId : undefined} title={line ?? undefined} onClick={() => { if (!disabled) onSelect(); }}>
    <span className={styles.menuIcon} aria-hidden="true">{icon}</span>
    <span className={styles.menuText}>
      <span className={styles.menuLabel}>{label}</span>
      {line && <span id={lineId} className={styles.menuHint}>{line}</span>}
    </span>
  </button>;
}

/** Non-interactive context at the top of a popover (e.g. the current task and its stage). */
export function DockMenuHeader({ title, detail, testId }: { title: string; detail?: string | null; testId?: string }) {
  return <div role="none" className={styles.menuHeader} data-testid={testId}>
    <span className={styles.menuHeaderTitle} title={title}>{title}</span>
    {detail && <span className={styles.menuHeaderDetail}>{detail}</span>}
  </div>;
}
