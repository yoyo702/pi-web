"use client";

import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useEffect, useState } from "react";
import { Check, FileText, RotateCw, Save } from "lucide-react";
import { INSTRUCTION_ENGINES, type InstructionEngine, type InstructionScope, type InstructionsSnapshot } from "@/lib/instruction-types";
import styles from "./CustomInstructions.module.css";
import { confirmAction } from "@/lib/confirm-action";

const LABELS = { pi: "Pi", claude: "Claude", codex: "Codex" };
const DISCARD = "You have unsaved custom instructions. Discard them?";

export function CustomInstructions({ cwd, sessionId, onDirtyChange, onSavingChange }: {
  cwd: string | null;
  sessionId: string | null;
  onDirtyChange: (dirty: boolean) => void;
  onSavingChange: (saving: boolean) => void;
}) {
  const nodeScope = useWorkspaceScope();
  const { fetch } = nodeScope;

  // Keep the editor attached to its displayed project if another tab changes
  // the active workspace while an instruction draft is open.
  const [projectCwd] = useState(cwd);
  const [targetSessionId] = useState(sessionId);
  const [engine, setEngine] = useState<InstructionEngine>("pi");
  const [scope, setScope] = useState<InstructionScope>("global");
  const [snapshot, setSnapshot] = useState<InstructionsSnapshot | null>(null);
  const [drafts, setDrafts] = useState({ global: "", project: "" });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const dirty = snapshot !== null && (drafts.global !== snapshot.documents.global.content
    || (snapshot.documents.project !== null && drafts.project !== snapshot.documents.project.content));
  const document = snapshot?.documents[scope] ?? null;
  const scopeDirty = !!document && drafts[scope] !== document.content;

  useEffect(() => { onDirtyChange(dirty); return () => onDirtyChange(false); }, [dirty, onDirtyChange]);
  useEffect(() => { onSavingChange(saving); return () => onSavingChange(false); }, [saving, onSavingChange]);
  useEffect(() => {
    if (!dirty) return;
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [dirty]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setSnapshot(null);
    setDrafts({ global: "", project: "" });
    setError(null);
    setSaved(null);
    const params = new URLSearchParams({ engine });
    if (projectCwd) params.set("cwd", projectCwd);
    if (targetSessionId) params.set("sessionId", targetSessionId);
    void (async () => {
      try {
        const response = await fetch(`/api/instructions?${params}`, { cache: "no-store", signal: controller.signal });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Could not load instructions");
        if (controller.signal.aborted) return;
        const next = data as InstructionsSnapshot;
        if (!next.documents?.global || !next.documents.global.version || typeof next.documents.global.content !== "string") throw new Error("Invalid instruction response; reload before editing");
        setSnapshot(next);
        setDrafts({ global: next.documents.global.content, project: next.documents.project?.content ?? "" });
      } catch (error) {
        if (!controller.signal.aborted) setError(error instanceof Error ? error.message : "Could not load instructions");
      } finally { if (!controller.signal.aborted) setLoading(false); }
    })();
    return () => controller.abort();
  }, [engine, projectCwd, targetSessionId, reloadKey, fetch]);

  const reload = async () => { if (!dirty || await confirmAction(DISCARD)) setReloadKey((key) => key + 1); };
  const save = async () => {
    if (!document || saving || !scopeDirty) return;
    const content = drafts[scope];
    setSaving(true);
    setError(null);
    setSaved(null);
    try {
      const response = await fetch("/api/instructions", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ engine, scope, cwd: projectCwd, sessionId: targetSessionId, content, version: document.version }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not save instructions");
      // Saving one scope must not overwrite an unsaved draft in the other.
      setSnapshot((current) => current ? {
        ...data.snapshot,
        documents: { ...current.documents, [scope]: data.snapshot.documents[scope] },
      } : data.snapshot);
      // Codex skips empty overrides. Clearing one can select AGENTS.md as
      // the active file, so adopt that file's text along with its version.
      setDrafts((current) => ({ ...current, [scope]: data.snapshot.documents[scope].content }));
      setSaved(data.backupPath ? `Saved. Backup: ${data.backupPath}` : "Saved.");
    } catch (error) { setError(error instanceof Error ? error.message : "Could not save instructions"); }
    finally { setSaving(false); }
  };

  return <div className={styles.root}>
    <div className={styles.scrollArea}>
      <header className={styles.heading}>
        <h2>Custom instructions</h2>
        <p>Set the preferences your coding agents follow.</p>
      </header>

      <section className={styles.preferences} aria-label="Instruction settings">
        <div className={styles.controls}>
          <label className={styles.agent}>Agent
            <select aria-label="Instruction agent" value={engine} disabled={saving} onChange={async (event) => {
              // Read before the dialog: the controlled select resets its DOM value after this handler returns.
              const next = event.target.value as InstructionEngine;
              if (!dirty || await confirmAction(DISCARD)) setEngine(next);
            }}>{INSTRUCTION_ENGINES.map((id) => <option key={id} value={id}>{LABELS[id]}</option>)}</select>
          </label>
          <div className={styles.scopeField}>
            <span>Apply to</span>
            <div role="group" aria-label="Instruction scope" className={styles.scopes}>
              <button type="button" aria-pressed={scope === "global"} disabled={saving} onClick={() => setScope("global")}>Global</button>
              <button type="button" aria-pressed={scope === "project"} disabled={!projectCwd || saving} onClick={() => setScope("project")}>Current project</button>
            </div>
          </div>
        </div>
        <p className={styles.scopeHint}>{scope === "global" ? `All ${LABELS[engine]} projects on this server.` : "Only this project, including tools that share its instruction file."}</p>
      </section>

      {error && <div role="alert" className={styles.error}>{error}</div>}

      <section className={styles.editor} aria-label="Instruction editor">
        <div className={styles.file} aria-live="polite">
          <FileText size={16} aria-hidden="true" />
          <div className={styles.fileInfo}>
            <strong>{scope === "global" ? "Global instructions" : "Project instructions"}</strong>
            <code>{loading ? "Loading instructions…" : document?.path ?? "Open a project to edit its instructions."}</code>
          </div>
          {document && !loading && <span className={styles.badge}>{document.exists ? "Existing file" : "New file"}</span>}
        </div>
        <textarea aria-label={`${scope === "global" ? "Global" : "Project"} custom instructions`} value={drafts[scope]} readOnly={!document || loading || saving} spellCheck={false} placeholder={scope === "global" ? "For example: Reply in Simplified Chinese. Explain important tradeoffs briefly." : "Project architecture, coding conventions, build commands and testing expectations…"} onChange={(event) => { setDrafts((current) => ({ ...current, [scope]: event.target.value })); setSaved(null); }} />
        <p className={styles.editorHint}>Edit the full file. Add new rules below existing ones to keep them.</p>
      </section>

      {snapshot && <details className={styles.details}>
        <summary>Instruction sources ({snapshot.sources.length}) &amp; loading details</summary>
        <div className={styles.detailsBody}>
          <p>{scope === "global" ? "Global rules apply to the selected agent on this server. Other agents and servers have their own settings." : `Project directory: ${projectCwd}`}</p>
          {engine === "pi" ? <p>Pi picks up saved changes on the next message sent while idle. Running turns and queued messages keep their current instructions. Instructions are empty when all tools are disabled.</p>
            : <p>Save, then start a new {LABELS[engine]} session or restart its runtime to load the updated instructions. Existing work is left running.</p>}
          {engine === "codex" && <p>The configured Codex instruction size limit still applies (32 KiB by default).</p>}
          {engine === "pi" && snapshot.runtime && <p aria-live="polite">{({
            "not-loaded": "No live Pi runtime for this conversation. Instructions load when a session starts.",
            "other-project": "The selected Pi conversation belongs to another project. Its runtime is not changed here.",
            "tools-disabled": "Current Pi session: system instructions are disabled because all tools are disabled.",
            "pending": "Current Pi session: saved resource changes are waiting for the next idle message.",
            "loaded": "Current Pi session: instruction resources are up to date.",
            "restart-required": "Start a new session to load these instructions.",
          })[snapshot.runtime.state]}</p>}
          {engine !== "claude" && scope === "project" && <p>Pi and Codex can share the same project AGENTS.md. Changes affect every agent that reads this file.</p>}
          {document && document.path !== document.targetPath && <p>Resolved file: <code>{document.targetPath}</code></p>}
          <p>Main files discovered on this server. Agent settings, imports and directory rules may add more; this list is not a live conversation snapshot.</p>
          {snapshot.sources.length === 0 ? <p>No instruction files found yet.</p> : <ul>{snapshot.sources.map((source) => <li key={source.path}><code>{source.path}</code><small>{source.scope === "global" ? "Global" : "Project / inherited"}{source.kind === "system" ? " · Replaces the default system prompt" : source.kind === "append" ? " · Appended system instructions" : ""}</small></li>)}</ul>}
          {engine === "pi" && snapshot.runtime && snapshot.runtime.sources.length > 0 && <><p>Loaded in the current Pi session{snapshot.runtime.state === "pending" ? " (before pending changes)" : ""}:</p><ul>{snapshot.runtime.sources.map((path) => <li key={path}><code>{path}</code></li>)}</ul></>}
        </div>
      </details>}
    </div>

    <footer className={styles.footer}>
      <div className={styles.saveStatus}>
        <span role="status" className={saved ? styles.saved : undefined}>{saved ? <><Check size={14} aria-hidden="true" />{saved}</> : dirty ? "Unsaved changes" : "No unsaved changes"}</span>
        <small>{engine === "pi" ? "Applies on the next idle message." : `Start a new ${LABELS[engine]} session after saving.`}</small>
      </div>
      <div className={styles.actions}>
        <button type="button" disabled={saving || loading} onClick={reload}><RotateCw size={14} aria-hidden="true" />Reload files</button>
        <button type="button" className={styles.save} disabled={!document || !scopeDirty || loading || saving} onClick={() => void save()}><Save size={14} aria-hidden="true" />{saving ? "Saving…" : "Save instructions"}</button>
      </div>
    </footer>
  </div>;
}
