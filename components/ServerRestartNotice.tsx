"use client";

import { confirmAction } from "@/lib/confirm-action";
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
  const restart = useWorkspaceStatusSelector(snapshot => snapshot.restart);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const waiting = restart?.waiting;
  async function toggle() {
    if (!restart || busy) return;
    if (!waiting && !await confirmAction("Restart " + (machineName || "this agent") + " after all tasks and terminals have been idle for 10 seconds? The connection will briefly drop.")) return;
    setBusy(true);
    setError("");
    try { await control(scope.fetch, restart.boot, waiting ? "cancel" : "schedule"); }
    catch { setError("Could not update restart. Check the connection and retry."); }
    finally { setBusy(false); }
  }
  const signature = changed?.join("\n") ?? "";
  const [dismissed, setDismissed] = useState<string | null>(null);
  useEffect(() => {
    try { setDismissed(workspaceTabStorage.getItem(DISMISSED_KEY)); } catch { /* storage unavailable */ }
  }, [workspaceTabStorage]);
  if (!waiting && (!changed?.length || dismissed === signature)) return null;
  const dismiss = () => {
    setDismissed(signature);
    try { workspaceTabStorage.setItem(DISMISSED_KEY, signature); } catch { /* storage unavailable */ }
  };
  const name = changed?.[0]?.split("/").at(-1);
  const more = changed && changed.length > 1 ? ` +${changed.length - 1} more` : "";
  const notice = (
    <div role="status" aria-live="polite" data-testid="server-restart-notice" title={signature} style={{ flexShrink: 0, minHeight: 36, display: "flex", alignItems: "center", gap: 10, padding: waiting ? "8px 12px" : "6px 42px 6px 13px", borderBottom: "1px solid var(--border)", background: "var(--bg-panel)", color: "var(--text)", fontSize: 12 }}>
      <div style={{ minWidth: 0, flex: 1, overflowWrap: "anywhere" }}>
      {waiting && restart ? <strong>{machineName || "Agent"} · {restart.error ? "Restart paused. Status unavailable." :
        restart.seconds !== null ? `Restarting in ${restart.seconds}s` : `Waiting for idle · ${restart.busy} busy · ${restart.terminals} open terminals`}</strong> : machineName ? <><strong>{machineName}</strong> · Restart this machine’s pi-web agent to apply changes ({name}{more}).</> : <>Server code changed ({name}{more}). Restart the pi-web server to apply it.</>}
      {restart?.enabled && <button type="button" className="restart-action" disabled={busy} onClick={() => void toggle()}>{waiting ? "Cancel restart" : "Restart when idle"}</button>}
      {error && <div role="alert">{error}</div>}
      </div>
      {!waiting && <button type="button" aria-label="Dismiss restart notice" onClick={dismiss} style={{ width: 26, height: 26, display: "grid", placeItems: "center", padding: 0, border: 0, borderRadius: 5, background: "transparent", color: "var(--text-dim)", cursor: "pointer" }}><X size={13} /></button>}
    </div>
  );
  return host ? createPortal(<details className="hub-restart">
    <summary className="hub-indicator" data-warning="true" title="Agent restart needed" aria-label={waiting ? "Restart scheduled" : "Agent restart needed"}><RotateCw size={13}/>{waiting && (restart?.seconds == null ? "…" : restart.seconds + "s")}</summary>
    {notice}
  </details>, host) : notice;
}

async function control(request: typeof fetch, boot: string, action: string, token?: string) {
  const response = await request("/api/agent-restart", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ boot, action, token }), signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw Error("Restart state changed");
}

const resumePrompt = "上次运行因服务中断。请根据原会话、当前文件和已有执行结果核对进度，只继续未完成的工作。不要重放已执行的命令。对结果不明的写入、提交、发布或外部操作，先向我确认。";

export function InterruptedTurn({ kind, id, disabled, send }: {
  kind: string; id?: string | null; disabled: boolean; send: (text: string, images?: undefined, resumeToken?: string) => Promise<boolean | void>;
}) {
  const scope = useWorkspaceScope();
  const restart = useWorkspaceStatusSelector(snapshot => snapshot.restart);
  const row = restart?.interrupted.find(item => item.kind === kind && item.id === id);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!row || !restart) return null;
  const act = async (resume: boolean) => {
    setBusy(true);
    setError("");
    try {
      if (resume) {
        if (await send(resumePrompt, undefined, row.token) === false) setError("Message not sent. Check the conversation before retrying.");
      }
      else await control(scope.fetch, restart.boot, "dismiss", row.token);
    } catch { setError("Check the conversation before retrying. No automatic retry."); }
    finally { setBusy(false); }
  };
  return <div className="interrupted-turn" role="status">
    <span>Interrupted · {new Date(row.at).toLocaleString()} · {row.activity}</span>
    <button type="button" className="restart-action" disabled={busy || disabled} title="Send a message to check existing results and continue unfinished work" onClick={() => void act(true)}>Review &amp; continue</button>
    <button type="button" className="restart-action" disabled={busy} onClick={() => void act(false)}>Dismiss</button>
    {error && <span role="alert">{error}</span>}
  </div>;
}
