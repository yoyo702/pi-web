"use client";

import { fetchJsonFor } from "@/lib/fetch-json";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useCallback, useEffect, useRef, useState, type CSSProperties, type FormEvent } from "react";
import { createPortal } from "react-dom";

import { subscribePageResume } from "@/lib/page-resume";
import { useWorkspaceStatusSelector } from "@/hooks/useWorkspaceStatus";
import { scheduleLabel, scheduleTime, type TaskSchedule, type TaskSchedulesSnapshot } from "@/lib/task-schedules";
import type { TerminalSession } from "@/lib/agents/terminal";
import { permissionLabel, type TaskTemplate } from "./TaskTemplateDialog";
import { useDialogEscape } from "./use-dialog-escape";
import { dialogButtonStyle, dialogOverlayStyle, dialogStyle } from "./ConfirmDialog";

const selectRevision = (state: import("@/lib/workspace-status-store").WorkspaceStatusSnapshot) => state.taskSchedulesRevision;
const fieldStyle: CSSProperties = { display: "grid", gap: 6, color: "var(--text-muted)", fontSize: 12 };
const inputStyle: CSSProperties = { width: "100%", minWidth: 0, padding: "8px 9px", background: "var(--bg)", color: "var(--text)", border: "1px solid var(--border)", borderRadius: 6, font: "inherit" };
const noteStyle: CSSProperties = { color: "var(--text-muted)", fontSize: 11, lineHeight: 1.6, margin: "7px 0" };
const actionsStyle: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 7, alignItems: "center" };
const activeRun = (status: string) => status === "starting" || status === "running";
function localInput(at: string) {
  const date = new Date(at);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}T${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function ScheduleEditor({ templates, job, initialTemplate, busy, onSave, onCancel }: { templates: TaskTemplate[]; job?: TaskSchedule; initialTemplate?: TaskTemplate; busy: boolean; onSave: (body: object) => void; onCancel: () => void }) {
  const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const [name, setName] = useState(job?.name ?? initialTemplate?.name ?? "");
  const [templateId, setTemplateId] = useState(job?.templateId ?? initialTemplate?.id ?? templates.find((template) => template.initialPrompt)?.id ?? "");
  const [kind, setKind] = useState(job?.timing.kind ?? "daily");
  const [timeZone, setTimeZone] = useState(job?.timing.timeZone ?? browserZone);
  const [at, setAt] = useState(localInput(job?.timing.kind === "once" && Date.parse(job.timing.at) > Date.now() ? job.timing.at : new Date(Date.now() + 3600000).toISOString()));
  const [time, setTime] = useState(job && "time" in job.timing ? job.timing.time : "09:00");
  const [minutes, setMinutes] = useState(job?.timing.kind === "interval" ? job.timing.minutes : 60);
  const [weekday, setWeekday] = useState(job?.timing.kind === "weekly" ? job.timing.weekday ?? 1 : 1);
  const [file, setFile] = useState(job?.file ?? "");
  const [timeoutMinutes, setTimeoutMinutes] = useState(job?.timeoutMinutes ?? 60);
  const [enabled, setEnabled] = useState(job?.enabled ?? true);
  const [validationError, setValidationError] = useState<string | null>(null);
  const selected = templates.find((template) => template.id === templateId);
  const needsFile = /\{\{\s*file\s*\}\}/.test(`${selected?.name}\n${selected?.initialPrompt}`);
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (kind === "once" && !Number.isFinite(Date.parse(at))) { setValidationError("Choose a valid date and time"); return; }
    setValidationError(null);
    const timing = kind === "once" ? { kind, at: new Date(at).toISOString(), timeZone: browserZone } : kind === "interval" ? { kind, minutes, timeZone } : { kind, time, timeZone, ...(kind === "weekly" ? { weekday } : {}) };
    onSave({ name, templateId, timing, file: file || null, timeoutMinutes, enabled, ...(job ? { version: job.version } : {}) });
  };
  return <form onSubmit={save} aria-label={job ? "Edit schedule" : "New schedule"} style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 180px), 1fr))", gap: 13, border: "1px solid var(--border)", borderRadius: 8, padding: 14, background: "var(--bg)" }}>
    <strong style={{ gridColumn: "1 / -1" }}>{job ? "Edit schedule" : "New schedule"}</strong>
    <label style={fieldStyle}>Name<input required maxLength={80} value={name} onChange={(event) => setName(event.target.value)} style={inputStyle} /></label>
    <label style={fieldStyle}>Task template<select required value={templateId} onChange={(event) => { const next = templates.find((template) => template.id === event.target.value); setTemplateId(event.target.value); if (!name) setName(next?.name ?? ""); }} style={inputStyle}>
      <option value="">Choose a template</option>{job && !selected && <option value={job.templateId} disabled>Template no longer available</option>}{templates.map((template) => <option key={template.id} value={template.id} disabled={!template.initialPrompt}>{template.name}{!template.initialPrompt ? " (needs an initial prompt)" : ""}</option>)}
    </select></label>
    {selected && <div style={{ ...noteStyle, gridColumn: "1 / -1", padding: 9, background: "var(--bg-panel)", borderRadius: 6 }}><strong>{selected.provider === "codex" ? "Codex" : "Claude"} · {permissionLabel(selected.provider, selected.permissionMode)}</strong>{selected.model ? ` · ${selected.model}` : ""}<p style={{ margin: "5px 0 0", whiteSpace: "pre-wrap", maxHeight: 100, overflow: "auto", overflowWrap: "anywhere" }}>{selected.initialPrompt}</p></div>}
    <label style={fieldStyle}>Repeat<select value={kind} onChange={(event) => setKind(event.target.value as typeof kind)} style={inputStyle}><option value="once">One time</option><option value="interval">Fixed interval</option><option value="daily">Daily</option><option value="weekly">Weekly</option></select></label>
    {kind === "once" ? <label style={fieldStyle}>Run at ({browserZone})<input type="datetime-local" required value={at} onChange={(event) => setAt(event.target.value)} style={inputStyle} /></label> : <>
      {kind === "interval" ? <label style={fieldStyle}>Interval in minutes<input type="number" min={5} max={43200} required value={minutes} onChange={(event) => setMinutes(Number(event.target.value))} style={inputStyle} /></label> : <label style={fieldStyle}>Time<input type="time" required value={time} onChange={(event) => setTime(event.target.value)} style={inputStyle} /></label>}
      {kind === "weekly" && <label style={fieldStyle}>Weekday<select value={weekday} onChange={(event) => setWeekday(Number(event.target.value))} style={inputStyle}>{["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"].map((day, index) => <option key={day} value={index}>{day}</option>)}</select></label>}
      <label style={fieldStyle}>Time zone<input required value={timeZone} onChange={(event) => setTimeZone(event.target.value)} placeholder="Asia/Shanghai" style={inputStyle} /></label>
    </>}
    {needsFile && <label style={{ ...fieldStyle, gridColumn: "1 / -1" }}>Fixed file for {"{{file}}"}<input required value={file} onChange={(event) => setFile(event.target.value)} placeholder="src/example.ts" style={inputStyle} /><small>Relative to this workspace. This stays fixed between runs.</small></label>}
    <label style={fieldStyle}>Stop after (minutes)<input required type="number" min={1} max={360} value={timeoutMinutes} onChange={(event) => setTimeoutMinutes(Number(event.target.value))} style={inputStyle} /></label>
    <label style={{ ...fieldStyle, display: "flex", alignItems: "center", gap: 8 }}><input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />Enable schedule</label>
    <p style={{ ...noteStyle, gridColumn: "1 / -1" }}>Saves a copy of this template&apos;s prompt, model and permissions. Later template edits apply only when you edit and save this schedule.</p>
    {validationError && <p role="alert" style={{ ...noteStyle, gridColumn: "1 / -1", color: "var(--status-failed)" }}>{validationError}</p>}
    <div style={{ ...actionsStyle, gridColumn: "1 / -1", justifyContent: "flex-end" }}><button type="button" disabled={busy} onClick={onCancel} style={dialogButtonStyle}>Cancel</button><button type="submit" disabled={busy || !selected?.initialPrompt} style={{ ...dialogButtonStyle, color: "white", background: "var(--accent)" }}>{busy ? "Saving…" : "Save schedule"}</button></div>
  </form>;
}

export function TaskSchedulesDialog({ cwd, templates, initialTemplate, onClose, onOpenTerminal }: { cwd: string; templates: TaskTemplate[]; initialTemplate?: TaskTemplate; onClose: () => void; onOpenTerminal?: (terminal: TerminalSession, title?: string) => void }) {
  const scope = useWorkspaceScope();
  const { fetchJsonWithTimeout } = fetchJsonFor(scope);

  const [snapshot, setSnapshot] = useState<TaskSchedulesSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState<{ job?: TaskSchedule; initial?: TaskTemplate } | null>(initialTemplate ? { initial: initialTemplate } : null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const revision = useWorkspaceStatusSelector(selectRevision);
  const controllers = useRef(new Set<AbortController>());
  const loadRef = useRef<AbortController | null>(null);
  const endpoint = useCallback((suffix = "") => `/api/task-schedules${suffix}?${new URLSearchParams({ cwd })}`, [cwd]);
  const load = useCallback(async () => {
    loadRef.current?.abort();
    const controller = new AbortController(); loadRef.current = controller;
    try {
      const { response, body } = await fetchJsonWithTimeout<TaskSchedulesSnapshot & { error?: string }>(endpoint(), { signal: controller.signal, cache: "no-store" });
      if (!controller.signal.aborted) { if (!response.ok || !Array.isArray(body.jobs)) throw new Error(body.error || "Could not load schedules"); setSnapshot(body); }
    } catch (cause) { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not load schedules"); }
  }, [endpoint, fetchJsonWithTimeout]);
  useEffect(() => { void load(); }, [load, revision]);
  useEffect(() => subscribePageResume(() => void load()), [load]);
  useEffect(() => () => { loadRef.current?.abort(); for (const controller of controllers.current) controller.abort(); }, []);
  useDialogEscape(onClose, busy);
  const mutate = async (suffix: string, method: string, body: object, success?: () => void) => {
    const controller = new AbortController(); controllers.current.add(controller); setBusy(true); setError(null);
    try {
      const result = await fetchJsonWithTimeout<{ error?: string }>(endpoint(suffix), { method, signal: controller.signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (!result.response.ok) throw new Error(result.body.error || "Could not update schedule");
      if (!controller.signal.aborted) { success?.(); await load(); }
    } catch (cause) { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not update schedule"); }
    finally { controllers.current.delete(controller); if (!controller.signal.aborted) setBusy(false); }
  };
  const openOutput = async (terminalId: string, title: string) => {
    const controller = new AbortController(); controllers.current.add(controller); setBusy(true);
    try {
      const { response, body } = await fetchJsonWithTimeout<{ terminal?: TerminalSession; error?: string }>(`/api/terminals/${encodeURIComponent(terminalId)}`, { signal: controller.signal });
      if (!response.ok || !body.terminal) throw new Error(body.error || "This terminal output is no longer available");
      if (!controller.signal.aborted) { onOpenTerminal?.(body.terminal, title); onClose(); }
    } catch (cause) { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not open output"); }
    finally { controllers.current.delete(controller); if (!controller.signal.aborted) setBusy(false); }
  };
  return createPortal(<div role="dialog" aria-modal="true" aria-label="Scheduled tasks" style={{ ...dialogOverlayStyle, padding: 12 }} onMouseDown={(event) => { if (!busy && event.target === event.currentTarget) onClose(); }}><section style={{ ...dialogStyle, width: editor && !snapshot?.jobs.length ? "min(100%, 600px)" : "min(100%, 960px)", maxHeight: "min(900px, 92vh)", padding: 16, display: "flex", flexDirection: "column", overflow: "hidden" }}>
    <header style={{ ...actionsStyle, justifyContent: "space-between", marginBottom: 12, flexShrink: 0 }}><div style={{ minWidth: 0 }}><strong>Scheduled tasks</strong><div style={{ ...noteStyle, overflowWrap: "anywhere" }}>{cwd}</div></div><div style={actionsStyle}><button type="button" disabled={busy || !templates.some((template) => template.initialPrompt)} onClick={() => setEditor({})} style={dialogButtonStyle}>New schedule</button><button type="button" aria-label="Close scheduled tasks" disabled={busy} onClick={onClose} style={dialogButtonStyle}>Close</button></div></header>
    <div style={{ overflowY: "auto", minHeight: 0, paddingRight: 2 }}>
    <p style={noteStyle}>Runs while the pi-web server is on, even with the browser closed. Missed times are skipped. A schedule never overlaps its previous run. Up to two scheduled tasks run at once.</p>
    {snapshot && !snapshot.scheduler.available && <p role="status" style={noteStyle}>Scheduler is not running. Restart the pi-web server to enable it.</p>}
    {error && <div role="alert" style={{ ...noteStyle, color: "var(--status-failed)", whiteSpace: "pre-wrap" }}>{error} <button type="button" onClick={() => { setError(null); void load(); }} style={dialogButtonStyle}>Reload</button></div>}
    <div style={{ display: "grid", gridTemplateColumns: editor && !!snapshot?.jobs.length ? "repeat(auto-fit, minmax(min(100%, 320px), 1fr))" : "1fr", gap: 16, alignItems: "start" }}>
      {editor && <ScheduleEditor key={editor.job ? `${editor.job.id}:${editor.job.version}:${editor.job.enabled}` : "new"} templates={templates} job={editor.job} initialTemplate={editor.initial} busy={busy} onCancel={() => setEditor(null)} onSave={(body) => void mutate(editor.job ? `/${editor.job.id}` : "", editor.job ? "PUT" : "POST", body, () => setEditor(null))} />}
      <div style={{ display: "grid", gap: 12 }}>
        {!snapshot ? <p role="status" style={noteStyle}>Loading schedules…</p> : !snapshot.jobs.length ? !editor && <p style={noteStyle}>No schedules in this workspace. Create one from a task template with an initial prompt.</p> : snapshot.jobs.map((job) => {
          const runs = snapshot.runs.filter((run) => run.jobId === job.id);
          const current = runs.find((run) => activeRun(run.status));
          const expiredOnce = job.timing.kind === "once" && Date.parse(job.timing.at) <= Date.now();
          return <article key={job.id} aria-label={`Schedule: ${job.name}`} style={{ padding: 13, border: "1px solid var(--border)", borderRadius: 8, background: "var(--bg)" }}>
            <header style={{ ...actionsStyle, justifyContent: "space-between" }}><strong style={{ fontSize: 13, overflowWrap: "anywhere" }}>{job.name}</strong><span style={{ fontSize: 11, color: current ? "var(--accent)" : "var(--text-muted)" }}>{job.manualRun ? "Queued" : current ? current.status === "starting" ? "Starting" : "Running" : job.enabled ? "Enabled" : expiredOnce && !job.nextRunAt && runs.length ? "Finished" : "Paused"}</span></header>
            <p style={noteStyle}>{scheduleLabel(job.timing)}<br />{job.task.provider === "codex" ? "Codex" : "Claude"} · {permissionLabel(job.task.provider, job.task.permissionMode)}{job.task.model ? ` · ${job.task.model}` : ""}<br />{job.nextRunAt ? `Next: ${scheduleTime(job.nextRunAt, job.timing.timeZone)}` : "No upcoming run"}</p>
            <div style={actionsStyle}>{expiredOnce && !job.enabled ? <button type="button" disabled={busy} style={dialogButtonStyle} onClick={() => setEditor({ job: { ...job, enabled: true } })}>Reschedule</button> : <button type="button" disabled={busy} style={dialogButtonStyle} onClick={() => void mutate(`/${job.id}`, "PUT", { action: job.enabled ? "pause" : "resume", version: job.version })}>{job.enabled ? "Pause" : "Resume"}</button>}<button type="button" disabled={busy || !!current || !!job.manualRun || !snapshot.scheduler.available} style={dialogButtonStyle} onClick={() => void mutate(`/${job.id}/run`, "POST", { version: job.version })}>Run now</button><button type="button" disabled={busy} style={dialogButtonStyle} onClick={() => setEditor({ job })}>Edit</button><button type="button" disabled={busy || !!current} style={dialogButtonStyle} onClick={() => setDeleting(job.id)}>Delete</button>{current && <button type="button" disabled={busy} style={dialogButtonStyle} onClick={() => void mutate(`/${current.id}/stop`, "POST", {})}>Stop run</button>}</div>
            {deleting === job.id && <div style={{ ...actionsStyle, marginTop: 10 }}><span style={noteStyle}>Delete this schedule and its run records?</span><button type="button" disabled={busy} style={dialogButtonStyle} onClick={() => void mutate(`/${job.id}`, "DELETE", { version: job.version }, () => setDeleting(null))}>Confirm delete</button><button type="button" style={dialogButtonStyle} onClick={() => setDeleting(null)}>Keep schedule</button></div>}
            {runs.length > 0 && <details style={{ marginTop: 11 }}><summary style={{ cursor: "pointer", fontSize: 12, color: "var(--text-muted)" }}>Run history ({runs.length})</summary><ol style={{ margin: "8px 0 0", padding: 0, listStyle: "none", display: "grid", gap: 9 }}>{runs.slice(0, 10).map((run) => <li key={run.id} style={{ fontSize: 11, borderTop: "1px solid var(--border)", paddingTop: 8 }}><div style={{ ...actionsStyle, justifyContent: "space-between" }}><strong style={{ color: run.status === "failed" || run.status === "timed_out" ? "var(--status-failed)" : "var(--text)" }}>{run.status.replace(/_/g, " ")}</strong><span style={{ color: "var(--text-dim)" }}>{scheduleTime(run.createdAt, job.timing.timeZone)}</span></div>{run.error && <p style={{ ...noteStyle, overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>{run.error}</p>}{run.terminalId && run.terminalAvailable && onOpenTerminal && <button type="button" disabled={busy} onClick={() => void openOutput(run.terminalId!, job.name)} style={{ ...dialogButtonStyle, marginTop: 6 }}>Open output</button>}</li>)}</ol></details>}
          </article>;
        })}
      </div>
    </div>
    <details style={{ ...noteStyle, marginTop: 14 }}><summary style={{ cursor: "pointer" }}>About schedules</summary><p>Pausing affects future starts; use Stop run for active work. Saved permissions are preserved, so tasks that need approval may stop or wait for input. The latest 20 scheduled terminal outputs and 200 finished run records are retained.</p></details>
    </div>
  </section></div>, document.body);
}
