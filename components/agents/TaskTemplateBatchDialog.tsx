"use client";

import { taskTemplateRunFor } from "@/components/agents/task-template-run";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { workspaceService } from "@/lib/workspace-scope";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { TerminalSession } from "@/lib/agents/terminal";
import { GIT_OVERVIEW_MAX_PROJECTS } from "@/lib/git-overview-summary";
import { dangerousPermissionWarning } from "@/lib/chat-permissions";
import { parseProjectWorkspaceSnapshot, PROJECT_WORKSPACES_STORAGE_KEY, projectLabel } from "@/lib/project-workspaces";
import { usedTemplateVariables } from "@/lib/task-template-variables";
import { permissionLabel, type TaskTemplate } from "./TaskTemplateDialog";
import { type TemplateRunResult } from "./task-template-run";
import { useDialogEscape } from "./use-dialog-escape";

/** Starts one terminal from a template in each chosen project of the rail. */
export function TaskTemplateBatchDialog({ cwd, template, onClose, onStarted }: {
  cwd: string;
  template: TaskTemplate;
  onClose: () => void;
  onStarted?: (terminal: TerminalSession, title: string, cwd: string) => void;
}) {
  const scope = useWorkspaceScope();
  const { railFolders } = taskTemplateBatchDialogFor(scope);
  const { runTaskTemplate } = taskTemplateRunFor(scope);

  const [folders] = useState(() => railFolders(cwd));
  const [chosen, setChosen] = useState<Set<string>>(() => new Set([cwd]));
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<TemplateRunResult[] | null>(null);
  const variables = usedTemplateVariables(template.name, template.initialPrompt);
  const bypass = template.permissionMode === "bypass";

  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useDialogEscape(onClose, busy);

  async function run() {
    setBusy(true);
    try {
      const next = await runTaskTemplate(template, folders.filter((folder) => chosen.has(folder)));
      for (const result of next) if ("terminal" in result) onStarted?.(result.terminal, result.title, result.cwd);
      if (mounted.current) setResults(next);
    } finally { if (mounted.current) setBusy(false); }
  }

  const toggle = (folder: string) => setChosen((current) => {
    const next = new Set(current);
    if (!next.delete(folder)) next.add(folder);
    return next;
  });

  return createPortal(
    <div role="dialog" aria-modal="true" aria-label="Run template in projects" style={overlayStyle} onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
      <div style={dialogStyle}>
        <h2 style={{ margin: 0, fontSize: 16 }}>Run “{template.name}” in projects</h2>
        <p style={mutedStyle}>
          Starts one {template.provider === "codex" ? "Codex" : "Claude"} terminal ({permissionLabel(template.provider, template.permissionMode)}) in each project; it shows in that project&apos;s Agents list.
          {variables.length > 0 && <> Filled in per project: {variables.map((name) => `{{${name}}}`).join(", ")}.</>}
        </p>
        {results ? <ul aria-label="Results" style={listStyle}>
          {results.map((result) => <li key={result.cwd} title={result.cwd} style={rowStyle}>
            <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{projectLabel(result.cwd)}</span>
            {"terminal" in result
              ? <small style={{ color: "var(--status-running, #34d399)" }}>Started</small>
              : <small role="alert" style={{ color: "#f87171", textAlign: "right" }}>{result.error}</small>}
          </li>)}
        </ul> : <fieldset disabled={busy} style={{ ...listStyle, margin: 0 }}>
          <legend style={{ color: "var(--text-muted)", fontSize: 12 }}>Projects</legend>
          {folders.map((folder) => <label key={folder} title={folder} style={rowStyle}>
            <input type="checkbox" checked={chosen.has(folder)} onChange={() => toggle(folder)} />
            <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{projectLabel(folder)}{folder === cwd && <small style={{ color: "var(--text-dim)" }}> · current</small>}</span>
          </label>)}
        </fieldset>}
        {bypass && !results && <p style={{ color: "#fca5a5", fontSize: 12, margin: "10px 0 0" }}>{dangerousPermissionWarning(template.provider, "terminal")}</p>}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 16 }}>
          {results ? <button type="button" onClick={onClose} style={buttonStyle}>Close</button> : <>
            <button type="button" onClick={onClose} disabled={busy} style={buttonStyle}>Cancel</button>
            <button type="button" onClick={() => void run()} disabled={busy || chosen.size === 0}
              style={{ ...buttonStyle, background: bypass ? "#b91c1c" : "var(--accent)", color: "white", borderColor: bypass ? "#b91c1c" : "var(--accent)", opacity: busy || chosen.size === 0 ? .6 : 1 }}>
              {busy ? "Starting…" : `${bypass ? "Run anyway" : "Run"} in ${chosen.size} ${chosen.size === 1 ? "project" : "projects"}`}
            </button>
          </>}
        </div>
      </div>
    </div>,
    document.body,
  );
}

const overlayStyle: React.CSSProperties = { position: "fixed", inset: 0, zIndex: 1010, display: "grid", placeItems: "center", background: "rgba(0,0,0,.55)", padding: 20 };
const dialogStyle: React.CSSProperties = { width: "min(100%, 460px)", maxHeight: "min(760px, 92vh)", overflowY: "auto", boxSizing: "border-box", border: "1px solid var(--border)", borderRadius: 10, padding: 20, background: "var(--bg-panel)", color: "var(--text)", boxShadow: "0 20px 60px rgba(0,0,0,.45)" };
const mutedStyle: React.CSSProperties = { color: "var(--text-muted)", fontSize: 12, lineHeight: 1.45, margin: "7px 0 14px" };
const listStyle: React.CSSProperties = { display: "grid", gap: 2, border: "1px solid var(--border)", borderRadius: 7, padding: 8, listStyle: "none" };
const rowStyle: React.CSSProperties = { display: "flex", alignItems: "center", gap: 8, minHeight: 28, fontSize: 13 };
const buttonStyle: React.CSSProperties = { border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg-hover)", color: "var(--text)", padding: "7px 11px", cursor: "pointer", font: "inherit", fontSize: 12 };

const taskTemplateBatchDialogFor = workspaceService(scope => {
  const { workspaceStorage } = scope;
  /** Project folders in the rail, the current one first. */
  function railFolders(cwd: string): string[] {
    let stored: string | null = null;
    try { stored = workspaceStorage.getItem(PROJECT_WORKSPACES_STORAGE_KEY); } catch { /* storage can be unavailable */ }
    const folders = parseProjectWorkspaceSnapshot(stored).workspaces.map((workspace) => workspace.cwd);
    return [...new Set([cwd, ...folders])].slice(0, GIT_OVERVIEW_MAX_PROJECTS);
  }

  return { railFolders };
});
