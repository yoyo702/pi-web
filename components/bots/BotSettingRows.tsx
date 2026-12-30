"use client";

import { createContext, useContext, useEffect, type ReactNode } from "react";

export const Group = ({ title, note, action, children }: { title?: string; note?: string; action?: ReactNode; children: ReactNode }) => <section className="bot-group">
  {(title || action) && <header>{title && <h2>{title}</h2>}{action}</header>}
  <div className="bot-rows">{children}</div>
  {note && <p>{note}</p>}
</section>;
export const Row = ({ title, hint, detail, children }: { title: string; hint?: string; detail?: ReactNode; children?: ReactNode }) => <div className="bot-set-row"><div><strong>{title}</strong>{hint && <small>{hint}</small>}</div>{children}{detail}</div>;

/** Counts what is not saved on a page: each part adds itself, so that one that is saved does not hide another. */
export const Unsaved = createContext<(() => () => void) | null>(null);
export function useUnsaved(dirty: boolean) {
  const note = useContext(Unsaved);
  useEffect(() => dirty ? note?.() : undefined, [dirty, note]);
}
