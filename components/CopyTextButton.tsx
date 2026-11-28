"use client";

import { useEffect, useState } from "react";
import { copyText } from "@/lib/clipboard";

export function CopyTextButton({ text, label = "Copy", ariaLabel = label, onCopyingChange }: { text: string; label?: string; ariaLabel?: string; onCopyingChange?: (copying: boolean) => void }) {
  const [feedback, setFeedback] = useState<{ text: string; result: "copied" | "failed" } | null>(null);
  const result = feedback?.text === text ? feedback.result : null;
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(null), 3000);
    return () => clearTimeout(timer);
  }, [feedback]);
  return <button type="button" className="copy-text-button" aria-label={ariaLabel}
    title={result === "failed" ? "Select the text and copy it manually" : ariaLabel}
    onClick={async () => {
      onCopyingChange?.(true);
      try { await copyText(text); setFeedback({ text, result: "copied" }); }
      catch { setFeedback({ text, result: "failed" }); }
      finally { onCopyingChange?.(false); }
    }}><span aria-live="polite">{result === "copied" ? "Copied" : result === "failed" ? "Copy failed · select text" : label}</span></button>;
}
