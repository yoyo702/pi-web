"use client";

import { useHubEmbed } from "@/hooks/useHubEmbed";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useEffect, useState } from "react";
import { HubStatusHost } from "./ChatSync";
import { createPortal } from "react-dom";
import { useContext } from "react";
import { RotateCw, X } from "lucide-react";
import { useWorkspaceStatusSelector } from "@/hooks/useWorkspaceStatus";

const DISMISSED_KEY = "pi-web:server-restart-dismissed";

/**
 * Says the pi-web server runs older code than is on disk: pages hot-reload,
 * the server's own modules don't, so newer pages can call APIs it lacks.
 * Dismissed per set of changed files for this browser tab.
 */
export function ServerRestartNotice() {
  const host = useContext(HubStatusHost);
  const scope = useWorkspaceScope();
  const { machineName } = useHubEmbed();
  const { workspaceTabStorage } = scope;

  const changed = useWorkspaceStatusSelector((snapshot) => snapshot.serverCodeChanged);
  const signature = changed?.join("\n") ?? "";
  const [dismissed, setDismissed] = useState<string | null>(null);
  useEffect(() => {
    try { setDismissed(workspaceTabStorage.getItem(DISMISSED_KEY)); } catch { /* storage unavailable */ }
  }, [workspaceTabStorage]);
  if (!changed?.length || dismissed === signature) return null;
  const dismiss = () => {
    setDismissed(signature);
    try { workspaceTabStorage.setItem(DISMISSED_KEY, signature); } catch { /* storage unavailable */ }
  };
  const name = changed[0].split("/").at(-1);
  const more = changed.length > 1 ? ` +${changed.length - 1} more` : "";
  const notice = (
    <div role="status" aria-live="polite" data-testid="server-restart-notice" title={changed.join("\n")} style={{ flexShrink: 0, minHeight: 36, display: "flex", alignItems: "center", gap: 10, padding: "6px 42px 6px 13px", borderBottom: "1px solid var(--border)", background: "var(--bg-panel)", color: "var(--text)", fontSize: 12 }}>
      <span style={{ minWidth: 0, flex: 1, overflowWrap: "anywhere" }}>{machineName ? <><strong>{machineName}</strong> · Restart this machine’s pi-web agent to apply changes ({name}{more}).</> : <>Server code changed ({name}{more}). Restart the pi-web server to apply it.</>}</span>
      <button type="button" aria-label="Dismiss restart notice" onClick={dismiss} style={{ width: 26, height: 26, display: "grid", placeItems: "center", padding: 0, border: 0, borderRadius: 5, background: "transparent", color: "var(--text-dim)", cursor: "pointer" }}><X size={13} /></button>
    </div>
  );
  return host ? createPortal(<details className="hub-restart">
    <summary className="hub-indicator" data-warning="true" title="Agent restart needed" aria-label="Agent restart needed"><RotateCw size={13}/></summary>
    {notice}
  </details>, host) : notice;
}
