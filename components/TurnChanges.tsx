"use client";

import { useState } from "react";
import { FileDiff } from "lucide-react";
import { getRelativeFilePath } from "@/lib/file-paths";
import type { TurnFileChange, TurnChangesProvider } from "@/lib/turn-changes";
import { useWorkspaceActions } from "./workspace/WorkspaceActions";

/** A reply owns its change summary; opening a file never substitutes today's working-tree diff. */
export function TurnChanges({ files, sessionId, replyEntryId, cwd, provider = "pi" }: { files: TurnFileChange[]; sessionId: string; replyEntryId: string; cwd: string; provider?: TurnChangesProvider }) {
  const [expanded, setExpanded] = useState(false);
  const actions = useWorkspaceActions();
  if (!files.length) return null;
  const complete = files.every((file) => file.additions !== null && file.deletions !== null);
  const additions = files.reduce((sum, file) => sum + (file.additions ?? 0), 0);
  const deletions = files.reduce((sum, file) => sum + (file.deletions ?? 0), 0);
  const edits = files.reduce((sum, file) => sum + file.edits.length, 0);
  return <section className="turn-changes change-summary" aria-label="Changes in this turn" style={{ width: "100%", ...(provider !== "pi" ? { margin: "12px 0 0" } : {}) }}>
    <header><FileDiff size={14} aria-hidden="true" /><strong>This turn</strong><span>{files.length} {files.length === 1 ? "file" : "files"} · {edits} {edits === 1 ? "edit" : "edits"}</span>{complete && <span className="turn-changes-counts" title="Line totals across recorded edits"><span>+{additions}</span><span>−{deletions}</span></span>}</header>
    <ul>{(expanded ? files : files.slice(0, 2)).map((file) => <li key={file.path}><button type="button" data-output-path={file.path} data-output-entry={replyEntryId} aria-label={`View recorded changes: ${file.path}`} title={`View recorded changes: ${file.path}`} onClick={() => actions.openTurnChanges({ sessionId, replyEntryId, filePath: file.path, ...(provider !== "pi" ? { provider, cwd } : {}) })}>
      <span className="turn-changes-kind" aria-label={file.kind}>{{ added: "A", written: "W", modified: "M", deleted: "D", renamed: "R" }[file.kind]}</span><span className="turn-changes-path">{file.oldPath ? `${getRelativeFilePath(file.oldPath, cwd)} → ` : ""}{getRelativeFilePath(file.path, cwd)}</span>
      {file.additions !== null && file.deletions !== null ? <span className="turn-changes-counts" title="Line totals across recorded edits"><span>+{file.additions}</span><span>−{file.deletions}</span></span> : <small>View details</small>}
    </button></li>)}</ul>
    {files.length > 2 && <button type="button" className="change-list-toggle" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>{expanded ? "Show fewer" : "View all " + files.length + " files"}</button>}
  </section>;
}
