"use client";

import { useEffect, useState } from "react";
import english from "@/server/locales/en.json";
import { Check, Copy } from "lucide-react";
import { copyText } from "@/lib/clipboard";

export function CopyTextButton({ text, label, ariaLabel, onCopyingChange, icon, labels: clipboard = english.clipboard }: { /** Only an icon, unless copying failed. */ icon?: boolean; labels?: typeof english.clipboard; text: string; label?: string; ariaLabel?: string; onCopyingChange?: (copying: boolean) => void }) {
  const title = ariaLabel ?? label ?? clipboard.copy;
  const [feedback, setFeedback] = useState<{ text: string; result: "copied" | "failed" } | null>(null);
  const result = feedback?.text === text ? feedback.result : null;
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(null), 3000);
    return () => clearTimeout(timer);
  }, [feedback]);
  return <button type="button" className={icon && result !== "failed" ? "copy-text-button is-icon" : "copy-text-button"} aria-label={title}
    title={result === "failed" ? clipboard.manual : title}
    onClick={async () => {
      onCopyingChange?.(true);
      try { await copyText(text); setFeedback({ text, result: "copied" }); }
      catch { setFeedback({ text, result: "failed" }); }
      finally { onCopyingChange?.(false); }
    }}>{icon && result !== "failed" && (result ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />)}<span aria-live="polite">{result === "copied" ? clipboard.copied : result === "failed" ? clipboard.failed : label ?? clipboard.copy}</span></button>;
}
