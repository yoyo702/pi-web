"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CheckSquare, FileText, MessagesSquare, RefreshCw, X } from "lucide-react";
import { useDialogEscape } from "@/components/agents/use-dialog-escape";
import { MarkdownBody } from "@/components/MarkdownBody";
import { useWorkspaceActions } from "@/components/workspace/WorkspaceActions";
import { useWorkspaceStatusSelector } from "@/hooks/useWorkspaceStatus";
import { fetchJsonWithTimeout } from "@/lib/fetch-json";
import { DEVELOPMENT_TASK_DOCUMENTS, DEVELOPMENT_TASK_DOCUMENT_LABELS, DEVELOPMENT_TASK_LABELS, DEVELOPMENT_TASK_STATUSES, developmentTaskPlanningPrompt, developmentTaskProgress, developmentTaskPrompt, type DevelopmentTaskDocument, type DevelopmentTaskEngine, type DevelopmentTaskFile, type DevelopmentTaskList, type DevelopmentTaskRecord, type DevelopmentTaskSession, type DevelopmentTaskStatus } from "@/lib/development-tasks";
import styles from "./DevelopmentTasks.module.css";

async function request<T>(cwd: string, body?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const { response, body: data } = await fetchJsonWithTimeout<T & { error?: string }>(`/api/development-tasks?cwd=${encodeURIComponent(cwd)}`, body ? {
    method: body.action === "create" ? "POST" : "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, cwd }), signal,
  } : { cache: "no-store", signal });
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}
const message = (cause: unknown) => cause instanceof Error ? cause.message : "无法读取开发任务";
interface MutationResult { task?: DevelopmentTaskRecord; file?: DevelopmentTaskFile; workflow?: { skillPath: string } }

export function DevelopmentTasks({ initialTaskId = null, cwd, currentSession, currentEngine, onClose, onContinue, onDiscuss, onOpenSession }: {
  cwd: string;
  initialTaskId?: string | null;
  currentSession: DevelopmentTaskSession | null;
  currentEngine: DevelopmentTaskEngine;
  onClose: () => void;
  onContinue: (task: DevelopmentTaskRecord, engine: DevelopmentTaskEngine, prompt: string) => boolean;
  onDiscuss: (prompt: string) => boolean;
  onOpenSession: (session: DevelopmentTaskSession) => void;
}) {
  const actions = useWorkspaceActions();
  const dialog = useRef<HTMLDialogElement>(null);
  const [nativeDialog, setNativeDialog] = useState(true);
  const [snapshot, setSnapshot] = useState<DevelopmentTaskList | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(initialTaskId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [nextDraft, setNextDraft] = useState<{ id: string; value: string; original: string; version: string } | null>(null);
  const [document, setDocument] = useState<DevelopmentTaskDocument>("requirements");
  const [file, setFile] = useState<DevelopmentTaskFile | null>(null);
  const [fileDraft, setFileDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [engine, setEngine] = useState<DevelopmentTaskEngine>(currentEngine);
  const [refreshKey, setRefreshKey] = useState(0);
  const listController = useRef<AbortController | null>(null);
  const documentController = useRef<AbortController | null>(null);
  const latestFileController = useRef<AbortController | null>(null);
  const requestSeq = useRef(0);
  const alive = useRef(true);
  const mutation = useRef(false);
  const task = snapshot?.tasks.find((item) => item.id === selectedId) ?? null;
  const nextDirty = Boolean(nextDraft && nextDraft.id === selectedId && nextDraft.value !== nextDraft.original);
  const fileDirty = editing && file !== null && fileDraft !== file.content;
  const dirty = nextDirty || fileDirty;
  const askDiscard = useCallback(() => !dirty || window.confirm("有尚未保存的内容，放弃这些修改？"), [dirty]);
  const close = useCallback(() => { if (!mutation.current && askDiscard()) onClose(); }, [askDiscard, onClose]);
  useDialogEscape(close, false);

  useEffect(() => {
    alive.current = true;
    const element = dialog.current;
    const previous = window.document.activeElement;
    const native = typeof element?.showModal === "function";
    setNativeDialog(native);
    if (native) element?.showModal();
    else { element?.setAttribute("open", ""); element?.querySelector("button")?.focus(); }
    const trapFocus = (event: KeyboardEvent) => {
      if (native || event.key !== "Tab" || !element) return;
      const controls = Array.from(element.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], summary")).filter((control) => control.getClientRects().length > 0);
      const first = controls[0], last = controls[controls.length - 1];
      if (!first || !last) return;
      const active = window.document.activeElement;
      if (!element.contains(active) || (!event.shiftKey && active === last) || (event.shiftKey && active === first)) { event.preventDefault(); (event.shiftKey ? last : first).focus(); }
    };
    window.document.addEventListener("keydown", trapFocus);
    return () => { alive.current = false; listController.current?.abort(); window.document.removeEventListener("keydown", trapFocus); if (native) element?.close(); else element?.removeAttribute("open"); if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, []);
  useEffect(() => {
    if (!dirty) return;
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [dirty]);
  useEffect(() => () => latestFileController.current?.abort(), [selectedId, document, editing]);

  const refresh = useCallback(async () => {
    if (mutation.current || (listController.current && !listController.current.signal.aborted)) return;
    const controller = new AbortController();
    listController.current = controller;
    const seq = ++requestSeq.current;
    try {
      const data = await request<DevelopmentTaskList>(cwd, undefined, controller.signal);
      if (controller.signal.aborted || seq !== requestSeq.current || !alive.current) return;
      setSnapshot(data);
      setSelectedId((id) => id ?? data.tasks[0]?.id ?? null);
      setReadError(null);
      setRefreshKey((key) => key + 1);
    } catch (cause) { if (!controller.signal.aborted && seq === requestSeq.current && alive.current) setReadError(message(cause)); }
    finally {
      if (listController.current === controller) listController.current = null;
      if (!controller.signal.aborted && seq === requestSeq.current && alive.current) setLoading(false);
    }
  }, [cwd]);
  useEffect(() => {
    void refresh();
    const visibleRefresh = () => { if (!window.document.hidden && !mutation.current) void refresh(); };
    // Only the open panel reconciles files edited by an Agent or a local editor.
    const timer = setInterval(visibleRefresh, 5000);
    window.addEventListener("focus", visibleRefresh);
    window.addEventListener("online", visibleRefresh);
    window.document.addEventListener("visibilitychange", visibleRefresh);
    return () => { clearInterval(timer); window.removeEventListener("focus", visibleRefresh); window.removeEventListener("online", visibleRefresh); window.document.removeEventListener("visibilitychange", visibleRefresh); };
  }, [refresh]);

  const loadDocument = useCallback(async () => {
    if (!selectedId || editing || (documentController.current && !documentController.current.signal.aborted)) return;
    const controller = new AbortController();
    documentController.current = controller;
    setFileError(null);
    try {
      const { response, body } = await fetchJsonWithTimeout<{ file: DevelopmentTaskFile; error?: string }>(`/api/development-tasks?cwd=${encodeURIComponent(cwd)}&id=${encodeURIComponent(selectedId)}&document=${document}`, { cache: "no-store", signal: controller.signal });
      if (controller.signal.aborted || !alive.current) return;
      if (!response.ok) throw new Error(body.error || "无法读取开发文档");
      setFile(body.file); setFileDraft(body.file.content);
    } catch (cause) { if (!controller.signal.aborted && alive.current) { setFile(null); setFileError(message(cause)); } }
    finally { if (documentController.current === controller) documentController.current = null; }
  }, [cwd, selectedId, document, editing]);
  useEffect(() => {
    void loadDocument();
    return () => { documentController.current?.abort(); documentController.current = null; };
  }, [loadDocument]);
  useEffect(() => { if (refreshKey) void loadDocument(); }, [refreshKey, loadDocument]);

  const runMutation = async (body: Record<string, unknown>, success?: (result: MutationResult) => void, optimistic?: DevelopmentTaskRecord) => {
    if (mutation.current) return;
    mutation.current = true; setBusy(true); setError(null);
    listController.current?.abort(); requestSeq.current++;
    const original = optimistic ? snapshot?.tasks.find((item) => item.id === optimistic.id) : undefined;
    if (optimistic) setSnapshot((old) => old ? { ...old, tasks: old.tasks.map((item) => item.id === optimistic.id ? optimistic : item) } : old);
    try {
      const data = await request<MutationResult>(cwd, body);
      if (!alive.current) return;
      if (data.task) setSnapshot((old) => old ? { ...old, initialized: true, tasks: [data.task!, ...old.tasks.filter((item) => item.id !== data.task!.id)] } : old);
      success?.(data);
    } catch (cause) { if (alive.current) { if (original) setSnapshot((old) => old ? { ...old, tasks: old.tasks.map((item) => item.id === original.id ? original : item) } : old); setError(message(cause)); } }
    finally { mutation.current = false; if (alive.current) { setBusy(false); void refresh(); } }
  };
  const changeTask = (id: string) => {
    if (busy || !askDiscard()) return;
    setSelectedId(id); setNextDraft(null); setEditing(false); setFile(null); setFileError(null); setError(null);
  };
  const readLatestDocument = async () => {
    if (!task) return;
    latestFileController.current?.abort();
    const controller = new AbortController();
    latestFileController.current = controller;
    try {
      const { response, body } = await fetchJsonWithTimeout<{ file: DevelopmentTaskFile; error?: string }>(`/api/development-tasks?cwd=${encodeURIComponent(cwd)}&id=${encodeURIComponent(task.id)}&document=${document}`, { cache: "no-store", signal: controller.signal });
      if (controller.signal.aborted || !alive.current) return;
      if (!response.ok) throw new Error(body.error || "无法读取最新版本");
      setFile(body.file); setError(null);
    } catch (cause) { if (!controller.signal.aborted && alive.current) setError(message(cause)); }
  };
  const discuss = () => {
    if (busy || !askDiscard()) return;
    void runMutation({ action: "setup" }, (result) => {
      const prompt = developmentTaskPlanningPrompt() + (currentSession ? `\n当前聊天的实际会话引用：${JSON.stringify(currentSession)}。确认后生成任务时把此引用放入 sessions，便于在当前聊天显示任务卡片。` : "");
      if (result.workflow && onDiscuss(prompt)) { actions.refreshFiles(); onClose(); }
    });
  };
  const patch = (values: Partial<DevelopmentTaskRecord>, version = task?.version) => task && runMutation({ id: task.id, version, patch: values }, undefined, { ...task, ...values });
  const handoff = (summarize: boolean) => {
    if (!task || busy || !askDiscard()) return;
    void runMutation({ action: "prepare", id: task.id }, (result) => {
      if (result.task && onContinue(result.task, engine, developmentTaskPrompt(result.task, summarize))) onClose();
    });
  };

  const running = useWorkspaceStatusSelector((state) => {
    if (!task?.sessions.length) return "未关联会话";
    let unknown = false, working = false;
    for (const session of task.sessions) {
      if (session.engine === "pi") {
        if (state.runningSessionIds === null) unknown = true;
        else if (state.runningSessionIds.includes(session.id)) working = true;
      } else {
        const runtimes = session.engine === "codex" ? state.codexRuntimes : state.claudeRuntimes;
        if (runtimes === null) { unknown = true; continue; }
        const runtime = runtimes.find((item) => ("threadId" in item ? item.threadId : item.sessionId) === session.id && item.cwd === cwd);
        if (runtime?.state === "approval") return "等待操作";
        if (runtime?.state === "running") working = true;
      }
    }
    return working ? "Agent 运行中" : unknown ? "运行状态未知" : "关联会话未运行";
  });
  const progress = task ? developmentTaskProgress(task) : null;
  const selectedNext = nextDraft && nextDraft.id === task?.id ? nextDraft.value : task?.nextAction ?? "";

  return <>{!nativeDialog && <div className={styles.fallbackBackdrop} onClick={close} aria-hidden="true" />}<dialog ref={dialog} className={styles.dialog} aria-label="开发任务" aria-modal="true" onCancel={(event) => { event.preventDefault(); close(); }}>
    <header className={styles.header}>
      <CheckSquare size={19} aria-hidden="true" /><div className={styles.heading}><strong>开发任务</strong><span title={cwd}>{cwd}</span></div>
      <button type="button" onClick={() => void refresh()} disabled={busy} aria-label="刷新开发任务" title="刷新开发任务"><RefreshCw size={16} /></button>
      <button type="button" onClick={close} disabled={busy} aria-label="关闭开发任务"><X size={18} /></button>
    </header>
    {(error || readError) && <div className={styles.error} role="alert">{error || readError}</div>}
    <div className={styles.layout}>
      <aside className={styles.sidebar} aria-label="任务列表">
        <button type="button" onClick={discuss} disabled={busy} className={styles.planTask}><MessagesSquare size={15} />在聊天中规划</button>
        {loading && <p role="status">正在读取任务…</p>}
        {!loading && !snapshot?.tasks.length && <p>在聊天里讨论并确认后，任务会出现在这里。</p>}
        {snapshot?.tasks.map((item) => { const count = developmentTaskProgress(item); return <button type="button" className={styles.task} key={item.id} aria-pressed={selectedId === item.id} onClick={() => changeTask(item.id)} disabled={busy}>
          <strong>{item.title}</strong><span>{DEVELOPMENT_TASK_LABELS[item.status]} · {count.total ? `${count.done}/${count.total} 项通过` : "待 AI 梳理"}</span>
        </button>; })}
        {snapshot?.warnings.map((warning) => <p key={warning} className={styles.warning}>{warning}</p>)}
      </aside>
      <main className={styles.main}>
        {task && progress ? <>
          <div className={styles.taskHeader}><h2>{task.title}</h2><label className={styles.statusLabel}>任务状态<select aria-label="任务状态" value={task.status} disabled={busy} onChange={(event) => void patch({ status: event.target.value as DevelopmentTaskStatus })}>{DEVELOPMENT_TASK_STATUSES.map((status) => <option key={status} value={status}>{DEVELOPMENT_TASK_LABELS[status]}</option>)}</select></label></div>
          {!!task.steps?.length && <section aria-label="开发步骤详情"><strong>开发步骤 · {task.steps.filter((step) => step.status === "completed").length}/{task.steps.length}</strong><div className={styles.checklist}>{task.steps.map((step) => <label key={step.id}><select aria-label={`步骤：${step.text}`} value={step.status} disabled={busy} onChange={(event) => void patch({ steps: task.steps!.map((item) => item.id === step.id ? { ...item, status: event.target.value as "pending" | "in_progress" | "completed" } : item) })}><option value="pending">待进行</option><option value="in_progress">进行中</option><option value="completed">已完成</option></select><span>{step.text}</span></label>)}</div></section>}
          <div className={styles.progressLabel}><strong>{progress.total ? `验收进度 · ${progress.done}/${progress.total} 项通过` : "验收条件待 AI 整理"}</strong><span>{running}</span></div>
          {progress.total > 0 && <progress className={styles.progress} max={progress.total} value={progress.done} aria-label="验收进度" />}
          <div className={styles.checklist}>{task.checklist.map((item) => <label key={item.id}><input type="checkbox" checked={item.done} disabled={busy} onChange={(event) => void patch({ checklist: task.checklist.map((entry) => entry.id === item.id ? { ...entry, done: event.target.checked } : entry) })} /><span>{item.text}</span></label>)}</div>
          <p className={styles.hint}>勾选表示已有验证证据；Agent 结束不会自动通过验收。</p>
          <div className={styles.nextAction}><label>下一步<textarea rows={2} maxLength={2000} value={selectedNext} disabled={busy} onChange={(event) => setNextDraft((old) => old?.id === task.id ? { ...old, value: event.target.value } : { id: task.id, value: event.target.value, original: task.nextAction, version: task.version })} /></label><div className={styles.actions}><button type="button" disabled={busy || !nextDirty} onClick={() => void runMutation({ id: task.id, version: nextDraft?.version, patch: { nextAction: selectedNext } }, () => setNextDraft(null))}>保存下一步</button>{nextDirty && nextDraft?.version !== task.version && <button type="button" disabled={busy} onClick={() => { if (window.confirm(`当前记录的下一步：\n${task.nextAction}\n\n是否用你编辑的内容替换？`)) void runMutation({ id: task.id, version: task.version, patch: { nextAction: selectedNext } }, () => setNextDraft(null)); }}>核对最新记录后重试</button>}</div></div>
          <div className={styles.actions}>
            <label className={styles.engineLabel}>接续工具<select aria-label="接续工具" value={engine} onChange={(event) => setEngine(event.target.value as DevelopmentTaskEngine)}><option value="pi">Pi</option><option value="claude">Claude</option><option value="codex">Codex</option></select></label>
            <button type="button" disabled={busy} className={styles.primary} onClick={() => handoff(false)}>继续处理</button>
            <button type="button" disabled={busy} onClick={() => handoff(true)}>整理总结</button>
          </div>
          <p className={styles.hint}>在当前聊天中接续；选择其他工具时才打开新会话，由你发送。</p>
          <details className={styles.sessions}><summary>关联会话（{task.sessions.length}）</summary>
            {currentSession && !task.sessions.some((session) => session.engine === currentSession.engine && session.id === currentSession.id) && <button type="button" disabled={busy} onClick={() => void runMutation({ id: task.id, action: "link", session: currentSession })}>关联当前会话</button>}
            {task.sessions.map((session) => <button type="button" key={`${session.engine}:${session.id}`} disabled={busy || dirty} onClick={() => { onOpenSession(session); onClose(); }}>{session.engine} · {session.id}</button>)}
            {!currentSession && !task.sessions.length && <p className={styles.hint}>从任务打开的新会话在首次发送后自动关联。</p>}
          </details>
          <section className={styles.documents} aria-label="开发记录">
            <div className={styles.documentTabs} role="tablist" aria-label="开发文档">{DEVELOPMENT_TASK_DOCUMENTS.map((name) => <button type="button" role="tab" id={`development-tab-${name}`} aria-controls="development-document" aria-selected={document === name} key={name} disabled={busy} onClick={() => { if (name !== document && (!fileDirty || window.confirm("放弃当前文档的未保存修改？"))) { setDocument(name); setEditing(false); setFile(null); } }}>{DEVELOPMENT_TASK_DOCUMENT_LABELS[name]}</button>)}</div>
            <div id="development-document" role="tabpanel" aria-labelledby={`development-tab-${document}`}>
              {fileError && <p role="alert" className={styles.error}>{fileError}</p>}
              {!file && !fileError && <p role="status">正在读取文档…</p>}
              {file && <><div className={styles.fileHeader}><code>{`dev-notes/${task.id}/${document}.md`}</code><div className={styles.actions}>
                <button type="button" disabled={busy || editing} onClick={() => { if (askDiscard()) { actions.openFile(file.path); onClose(); } }}><FileText size={13} />打开文件</button>
                {!editing && <button type="button" disabled={busy} onClick={() => setEditing(true)}>编辑文档</button>}
              </div></div>
                {editing ? <><textarea className={styles.editor} aria-label={`${DEVELOPMENT_TASK_DOCUMENT_LABELS[document]}正文`} value={fileDraft} onChange={(event) => setFileDraft(event.target.value)} disabled={busy} spellCheck={false} /><div className={styles.actions}><button type="button" className={styles.primary} disabled={busy || !fileDirty} onClick={() => void runMutation({ id: task.id, document, content: fileDraft, version: file.version }, (result) => { if (result.file) { setFile(result.file); setFileDraft(result.file.content); setEditing(false); actions.refreshFiles(); } })}>保存文档</button><button type="button" disabled={busy} onClick={() => void readLatestDocument()}>读取最新版本（保留草稿）</button><button type="button" disabled={busy} onClick={() => { if (!fileDirty || window.confirm("放弃文档修改？")) { setEditing(false); setFileDraft(file.content); } }}>取消编辑</button></div><details className={styles.diskVersion}><summary>核对已读取的磁盘版本</summary><pre>{file.content}</pre></details></> : <div className={styles.markdown}><MarkdownBody cwd={cwd}>{file.content || "*文档为空*"}</MarkdownBody></div>}
              </>}
            </div>
          </section>
        </> : !loading && <div className={styles.empty}><MessagesSquare size={32} /><h2>{selectedId ? "任务已被移动或删除" : "先聊天，确认后生成任务"}</h2><p>在聊天中使用 development-tasks Skill 讨论需求、目标与验收标准，确认后由 AI 生成任务；这里展示进度和资料。</p><button type="button" className={styles.primary} onClick={discuss} disabled={busy}>在聊天中规划</button></div>}
      </main>
    </div>
    <footer className={styles.footer}><code>{snapshot?.directory ?? `${cwd}/dev-notes`}</code><span>{snapshot?.initialized ? "本地开发记录 · 不通过 Git 同步" : "首次创建时初始化"}</span></footer>
  </dialog></>;
}
