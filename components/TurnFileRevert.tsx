"use client";

import { fetchJsonFor } from "@/lib/fetch-json";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { RevertPreview } from "@/lib/turn-change-revert";
import type { TurnChangesTab } from "@/lib/workspace/tabs";
import { ConfirmDialog } from "./agents/ConfirmDialog";
import { CopyTextButton } from "./CopyTextButton";
import { useWorkspaceActions } from "./workspace/WorkspaceActions";

export function TurnFileRevert({ tab, hasCheckpoints }: { tab: TurnChangesTab; hasCheckpoints: boolean }) {
  const scope = useWorkspaceScope();
  const { fetchJsonWithTimeout } = fetchJsonFor(scope);

  const eligible = hasCheckpoints && (!tab.provider || tab.provider === "pi");
  const [preview, setPreview] = useState<RevertPreview | null>(eligible ? null : { status: "unavailable", reason: "Complete version checkpoints are unavailable. These saved changes remain read-only." });
  const [checking, setChecking] = useState(eligible);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [backup, setBackup] = useState("");
  const controllers = useRef(new Set<AbortController>());
  const actions = useWorkspaceActions();
  const endpoint = `/api/sessions/${encodeURIComponent(tab.sessionId)}/changes/revert`;
  const query = new URLSearchParams({ entryId: tab.replyEntryId, path: tab.filePath });

  useEffect(() => {
    const pending = controllers.current;
    if (eligible) {
      const controller = new AbortController(); pending.add(controller);
      const query = new URLSearchParams({ entryId: tab.replyEntryId, path: tab.filePath });
      void fetchJsonWithTimeout<RevertPreview & { error?: string }>(`${endpoint}?${query}`, { signal: controller.signal, cache: "no-store" }).then(({ response, body }) => {
        if (!response.ok) throw new Error(body.error || "Could not check the file version");
        if (!controller.signal.aborted) setPreview(body);
      }).catch((error) => { if (!controller.signal.aborted) setPreview({ status: "conflict", reason: error instanceof Error ? error.message : "Could not check the file version" }); })
        .finally(() => { pending.delete(controller); if (!controller.signal.aborted) setChecking(false); });
    }
    return () => { for (const controller of pending) controller.abort(); pending.clear(); };
  }, [eligible, endpoint, tab.replyEntryId, tab.filePath, fetchJsonWithTimeout]);

  const recheck = async () => {
    const controller = new AbortController(); controllers.current.add(controller); setChecking(true);
    try {
      const { response, body } = await fetchJsonWithTimeout<RevertPreview & { error?: string }>(`${endpoint}?${query}`, { signal: controller.signal, cache: "no-store" });
      if (!response.ok) throw new Error(body.error || "Could not check the file version");
      if (!controller.signal.aborted) setPreview(body);
    } catch (error) { if (!controller.signal.aborted) setPreview({ status: "conflict", reason: error instanceof Error ? error.message : "Could not check the file version" }); }
    finally { controllers.current.delete(controller); if (!controller.signal.aborted) setChecking(false); }
  };
  const revert = async () => {
    if (!preview?.expectedHash) return;
    if (actions.isFileDirty(tab.filePath)) { setConfirm(false); setPreview({ status: "conflict", reason: "Save or discard the unsaved editor changes before reverting this file." }); return; }
    const controller = new AbortController(); controllers.current.add(controller); setBusy(true);
    try {
      const { response, body } = await fetchJsonWithTimeout<{ backupPath?: string; error?: string }>(endpoint, { method: "POST", signal: controller.signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ entryId: tab.replyEntryId, path: tab.filePath, expectedHash: preview.expectedHash }) });
      if (!response.ok) throw new Error(body.error || "Could not revert the file");
      if (!controller.signal.aborted) { setBackup(body.backupPath ?? ""); setPreview({ status: "reverted", reason: "File reverted. The recorded diff remains available below." }); actions.refreshFiles(); }
    } catch (error) { if (!controller.signal.aborted) setPreview({ status: "conflict", reason: error instanceof Error ? error.message : "Could not confirm the revert; check the file status again" }); }
    finally { controllers.current.delete(controller); if (!controller.signal.aborted) { setBusy(false); setConfirm(false); } }
  };
  return <div className="turn-revert-controls" aria-label="Revert recorded file changes">
    <button type="button" disabled={!eligible || checking || busy || preview?.status === "unavailable" || preview?.status === "reverted"} onClick={() => preview?.status === "ready" ? setConfirm(true) : void recheck()}>{checking ? "Checking version…" : preview?.status === "conflict" ? "Check again" : "Revert file"}</button>
    <span role="status">{preview?.reason ?? "Restore this file to its version before this turn. A backup is saved first."}</span>
    {backup && <div className="turn-revert-backup"><span>Backup: <code>{backup}</code></span><CopyTextButton text={backup} label="Copy backup path" /></div>}
    {confirm && createPortal(<ConfirmDialog title="Revert this file?" description={preview?.removesFile ? "This turn created the file. Reverting removes it after saving a backup. The file version will be checked again before removal." : "Restore the version saved before this turn, including any work that was already present then. The current version is backed up and checked again before applying."} confirmLabel="Revert file" destructive busy={busy} onCancel={() => setConfirm(false)} onConfirm={() => void revert()}><p style={{ fontSize: 12, overflowWrap: "anywhere" }}>{tab.filePath}</p></ConfirmDialog>, document.body)}
  </div>;
}
