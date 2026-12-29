"use client";

import { useRef, useState, type ReactNode } from "react";
import { ChevronRight, Ellipsis } from "lucide-react";
import { ModelList, Popover, type ModelEntry } from "@/components/ModelMenu";

/** Something to choose, or to do, beside the message. `name` tells what it is, `label` what is chosen. */
export type ComposerControl = { id: string; icon: ReactNode; name: string; label: string; title?: string; disabled?: boolean } & (
  | { kind: "choice"; /** What it is, beside its value in a menu. */ short: string; value: string; options: ModelEntry[]; note?: string; /** Worth a warning colour. */ alert?: boolean; onPick(value: string): void }
  | { kind: "action"; onClick(): void }
);

/** In a row where there is room, else behind one button. */
export function ComposerControls({ controls, compact, status }: { controls: ComposerControl[]; compact: boolean; status?: string }) {
  const more = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false), [shown, setShown] = useState<string | null>(null);
  if (!compact) return <>
    {status && <span className="composer-status">{status}</span>}
    {controls.map((control) => <Control key={control.id} control={control} />)}
  </>;
  if (!controls.length && !status) return null;
  const alert = controls.some((control) => control.kind === "choice" && control.alert);
  return <>
    <button ref={more} type="button" className="composer-button is-icon" aria-label="More controls" title="More controls" aria-haspopup="dialog" aria-expanded={open} data-alert={alert || undefined} onClick={() => { setShown(null); setOpen(!open); }}><Ellipsis size={19} aria-hidden="true" /></button>
    {open && <Popover anchor={more} label="Controls" className="composer-more" align="end" onClose={() => setOpen(false)}>
      {status && <p className="composer-status">{status}</p>}
      {controls.map((control) => <div key={control.id}>
        <button type="button" aria-label={control.name} title={control.title ?? control.name} disabled={control.disabled} aria-expanded={control.kind === "choice" ? shown === control.id : undefined} data-alert={(control.kind === "choice" && control.alert) || undefined}
          onClick={() => { if (control.kind === "choice") setShown(shown === control.id ? null : control.id); else { setOpen(false); control.onClick(); } }}>
          {control.icon}<span>{control.kind === "choice" ? control.short : control.label}</span>{control.kind === "choice" && <><small>{control.label}</small><ChevronRight size={14} aria-hidden="true" /></>}
        </button>
        {control.kind === "choice" && shown === control.id && <Options control={control} onDone={() => setShown(null)} />}
      </div>)}
    </Popover>}
  </>;
}

function Options({ control, onDone }: { control: Extract<ComposerControl, { kind: "choice" }>; onDone(): void }) {
  return <ModelList label={control.name} models={control.options} value={control.value} note={control.note} search={false} onPick={(value) => { onDone(); if (value !== control.value) control.onPick(value); }} />;
}

function Control({ control }: { control: ComposerControl }) {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false), choice = control.kind === "choice" ? control : null;
  return <>
    <button ref={button} type="button" className="composer-button" aria-label={control.name} title={control.title ?? control.name} disabled={control.disabled} aria-haspopup={choice ? "dialog" : undefined} aria-expanded={choice ? open : undefined} data-alert={choice?.alert || undefined}
      onClick={() => { if (control.kind === "action") control.onClick(); else setOpen(!open); }}>{control.icon}<span>{control.label}</span></button>
    {choice && open && <Popover anchor={button} label={control.name} className="composer-options" align="end" onClose={() => setOpen(false)}><Options control={choice} onDone={() => setOpen(false)} /></Popover>}
  </>;
}
