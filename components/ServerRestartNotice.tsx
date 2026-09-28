"use client";

import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { useWorkspaceStatusSelector } from "@/hooks/useWorkspaceStatus";

const DISMISSED_KEY = "pi-web:server-restart-dismissed";

/**
 * Says the pi-web server runs older code than is on disk: pages hot-reload,
 * the server's own modules don't, so newer pages can call APIs it lacks.
 * Dismissed per set of changed files for this browser tab.
 */
export function ServerRestartNotice() {
  const changed = useWorkspaceStatusSelector((snapshot) => snapshot.serverCodeChanged);
  const signature = changed?.join("\n") ?? "";
  const [dismissed, setDismissed] = useState<string | null>(null);
  useEffect(() => {
    try { setDismissed(sessionStorage.getItem(DISMISSED_KEY)); } catch { /* storage unavailable */ }
  }, []);
  if (!changed?.length || dismissed === signature) return null;
  const dismiss = () => {
    setDismissed(signature);
    try { sessionStorage.setItem(DISMISSED_KEY, signature); } catch { /* storage unavailable */ }
  };
  const name = changed[0].split("/").at(-1);
  const more = changed.length > 1 ? ` +${changed.length - 1} more` : "";
  return (
    <div role="status" aria-live="polite" data-testid="server-restart-notice" title={changed.join("\n")} style={{ position: "fixed", top: 10, left: "50%", transform: "translateX(-50%)", zIndex: 1400, maxWidth: "min(520px,calc(100vw - 28px))", minHeight: 36, display: "flex", alignItems: "center", gap: 10, padding: "6px 7px 6px 13px", border: "1px solid var(--border)", borderRadius: 9, background: "var(--bg-panel)", color: "var(--text)", boxShadow: "0 16px 44px rgba(0,0,0,.36)", fontSize: 12 }}>
      <span style={{ minWidth: 0, flex: 1, overflowWrap: "anywhere" }}>Server code changed ({name}{more}). Restart the pi-web server to apply it.</span>
      <button type="button" aria-label="Dismiss restart notice" onClick={dismiss} style={{ width: 26, height: 26, display: "grid", placeItems: "center", padding: 0, border: 0, borderRadius: 5, background: "transparent", color: "var(--text-dim)", cursor: "pointer" }}><X size={13} /></button>
    </div>
  );
}
