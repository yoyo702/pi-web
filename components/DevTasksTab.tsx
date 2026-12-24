"use client";

import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { clearTaskResult, recordTaskResult, subscribeTaskResults, taskResult } from "@/lib/dev-tasks-last-result";
import { ArrowLeft, FileText, MessagesSquare, RefreshCw } from "lucide-react";
import { MarkdownBody } from "@/components/MarkdownBody";
import { DevTaskTitleEdit } from "@/components/DevTaskTitleEdit";
import { useWorkspaceActions } from "@/components/workspace/WorkspaceActions";
import { ProductStatusDot } from "@/components/ProductStatus";
import { fetchJsonWithTimeout } from "@/lib/fetch-json";
import {
  DEV_TASK_ACCEPT_REASON_LIMIT, devTaskAcceptMode, devTaskAcceptReasonError, devTaskCompleteErrorHint, devTaskCompleteState, devTaskDecisionLabel, devTaskFinalCycle, devTaskFinalReviewStatus, devTaskFinalVerdictLabel,
  devTaskRoleLines, devTaskRulingsWarningText, devTaskSpecDependencyText, devTaskSpecKindBadge, devTaskSummaryText, type TaskFinalReviewRound,
  DEV_TASK_ENDED, DEV_TASK_ROLE_LABELS, DEV_TASK_SPEC_STATUS_LABELS, DEV_TASK_STAGE_LABELS, DEV_TASK_STATUS_LABELS as STATUS_LABELS, DEV_TASK_USAGE_ROLES,
  devTaskBudgetExceeded, devTaskBudgetRaise, devTaskCancelText, devTaskConfirmFor, devTaskPendingConfirm, type DevTaskConfirmKind, type DevTaskPendingConfirm,
  devTaskAfterConfirm, devTaskBudgetText, devTaskContinuePrompt, devTaskControls, devTaskFormatCost, devTaskParseBudget, devTaskPauseMarker, devTaskPlanningPrompt, devTaskReviewAxes,
  devTaskRevisionDiff, devTaskRevisionPrompt, devTaskSpecProductStatus, devTaskSpecPrompt, devTaskSpecStatusLabel, devTaskStatusProductStatus, devTaskUnreverted, devTaskWaitItems, devTaskWakeStatusText, stageOf, devTaskFlowNodes,
  type DevTaskDoor, type DevTaskList, type DevTaskRecord, type DevTaskRoles, type DevTaskStatus, type DevelopmentTaskRecord,
  type Dispute, type DraftDetail, type DraftRecord, type DraftState, type PlanChecks, type PlanSpec, type Review, type TaskSpec, type TaskSpecJob,
  type TaskSpecIssueRecord, type TaskSpecJobPhase, type TaskSpecReviewIssue, type TaskV2Record, devTaskIssueCount,
} from "@/lib/dev-tasks-types";
import DoorHelp from "@/components/DoorHelp";
import DevTaskRunState from "@/components/DevTaskRunState";
import { specWaves } from "@/lib/dev-tasks-parallel";
import { targetNotice, type ImplementationTarget } from "@/lib/dev-tasks-implementation-notice";
import { EMPTY_CHOICES, acceptanceKey, confirmBlockers, confirmConflictKind, confirmPayload, finalDoor, offersWorkspaceChoice, isApproved, mergeChoicesAfterReload, rulingOf, rulingOptions, withLiveDoors, type ConfirmChoices } from "@/lib/dev-tasks-confirm";
import type { DevTasksSection, DevTasksTab as DevTasksTabState, DevTasksTarget } from "@/lib/workspace/tabs";
import styles from "./DevTasksTab.module.css";
import { confirmAction } from "@/lib/confirm-action";

type Target = DevTasksTarget;
interface DocumentFile { path: string; content: string; version: string }

class RequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
const listUrl = (cwd: string) => `/api/development-tasks?cwd=${encodeURIComponent(cwd)}`;
async function readJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const { response, body } = await fetchJsonWithTimeout<T & { error?: string }>(url, { cache: "no-store", signal });
  if (!response.ok) throw new RequestError(body?.error || `读取失败（${response.status}）`, response.status);
  return body;
}
async function patchJson<T>(cwd: string, body: Record<string, unknown>): Promise<T> {
  const { response, body: data } = await fetchJsonWithTimeout<T & { error?: string }>("/api/development-tasks", {
    method: "PATCH", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, cwd }),
  });
  if (!response.ok) throw new RequestError(data?.error || `保存失败（${response.status}）`, response.status);
  return data;
}
const messageOf = (cause: unknown, fallback = "请求失败，请检查网络后重试") => cause instanceof Error && cause.message ? cause.message : fallback;

const DRAFT_STATE_LABELS: Record<DraftState, string> = {
  aligning: "对齐中", planning: "编写方案", reviewing: "方案评审中", awaiting_confirmation: "待你确认", confirmed: "已确认", abandoned: "已放弃",
};
// v2 tasks may also be cancelled or reverted; the v1 status picker offers only the v1 statuses.
const STATUSES: DevTaskStatus[] = ["planned", "in_progress", "blocked", "review", "completed"];
const DOOR_LABELS: Record<DevTaskDoor, string> = { "one-way": "单向门", "two-way": "双向门" };
const SIZE_LABELS = { small: "小型", full: "完整" } as const;
const SEVERITY_LABELS = { critical: "严重", important: "重要", minor: "次要" } as const;
const FILE_ACTION_LABELS = { create: "新建", modify: "修改", test: "测试" } as const;
const DOCUMENTS = ["requirements", "plan-review", "research", "progress", "summary"] as const;
type DocumentName = typeof DOCUMENTS[number];
const DOCUMENT_LABELS: Record<DocumentName, string> = { requirements: "需求与验收", "plan-review": "方案评审", research: "调查与方案", progress: "进度与验证", summary: "完结总结" };
const OPEN_DRAFT_STATES: ReadonlySet<DraftState> = new Set(["aligning", "planning", "reviewing", "awaiting_confirmation"]);

const roleText = (roles: DevTaskRoles | undefined) => devTaskRoleLines(roles);

/** Shared mutation lifecycle: list reads pause while a write is in flight, then resume with a fresh read. */
interface Runner { busy: boolean; run(action: () => Promise<void>): Promise<void> }

interface Props {
  tab: DevTasksTabState;
  cwd: string | null;
  /** The right panel is open; reads pause while it is hidden. */
  visible: boolean;
  /** Retarget this tab after the tab's own unsaved-change check. */
  onNavigate(target: Target): void;
  /**
   * Prepend text to a Pi composer without sending: the current chat, or only the chat `sessionId`
   * (opening it first). Resolves to null on success, else a message saying why nothing was inserted.
   */
  onInsertPiDraft(prompt: string, sessionId?: string): Promise<string | null>;
  onDirtyChange(dirty: boolean): void;
}

export function DevTasksTab(props: Props) {
  if (!props.cwd) return <div className={styles.root}><p className={styles.empty}>先选择一个项目。</p></div>;
  return <DevTasks key={props.cwd} {...props} cwd={props.cwd} />;
}

function DevTasks({ tab, cwd, visible, onNavigate, onInsertPiDraft, onDirtyChange }: Props & { cwd: string }) {
  const actions = useWorkspaceActions();
  const [list, setList] = useState<DevTaskList | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);
  const [dirty, setDirty] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const mutating = useRef(false);
  const alive = useRef(true);
  const seq = useRef(0);
  // The task the shown list was requested for. A list read before navigating to a task (e.g. the
  // one just confirmed) cannot prove that task is gone, so it shows "loading" until a newer read.
  const [listFor, setListFor] = useState<string | null>(null);
  const target = useRef<string | null>(tab.taskId ?? null);
  target.current = tab.taskId ?? null;

  // Clear the aborted read too: a remount (React Strict Mode in development) must not see it as in flight.
  useEffect(() => { alive.current = true; return () => { alive.current = false; controller.current?.abort(); controller.current = null; }; }, []);
  useEffect(() => { onDirtyChange(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  useEffect(() => {
    if (!dirty) return;
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [dirty]);

  const refresh = useCallback(async () => {
    if (mutating.current || controller.current) return;
    const request = new AbortController();
    controller.current = request;
    const current = ++seq.current;
    const requestedFor = target.current;
    try {
      const data = await readJson<DevTaskList>(listUrl(cwd), request.signal);
      if (!alive.current || request.signal.aborted || current !== seq.current) return;
      setList(data); setListFor(requestedFor); setReadError(null); setTick((value) => value + 1);
    } catch (cause) { if (alive.current && !request.signal.aborted && current === seq.current) setReadError(messageOf(cause, "无法读取任务")); }
    finally { if (controller.current === request) controller.current = null; }
  }, [cwd]);

  useEffect(() => {
    if (!visible) return;
    const visibleRefresh = () => { if (!document.hidden) void refresh(); };
    visibleRefresh();
    // Only the shown tab reconciles records edited by an agent, the CLI or another device.
    const timer = setInterval(visibleRefresh, 5000);
    window.addEventListener("focus", visibleRefresh);
    window.addEventListener("online", visibleRefresh);
    document.addEventListener("visibilitychange", visibleRefresh);
    return () => { clearInterval(timer); window.removeEventListener("focus", visibleRefresh); window.removeEventListener("online", visibleRefresh); document.removeEventListener("visibilitychange", visibleRefresh); };
  }, [refresh, visible]);

  const run = useCallback(async (action: () => Promise<void>) => {
    if (mutating.current) return;
    mutating.current = true; setBusy(true); setError(null);
    controller.current?.abort(); controller.current = null; seq.current++;
    try { await action(); }
    catch (cause) { if (alive.current) setError(messageOf(cause)); }
    finally { mutating.current = false; try { if (alive.current) await refresh(); } finally { if (alive.current) setBusy(false); } }
  }, [refresh]);
  const runner: Runner = { busy, run };

  /** Navigation after a finished mutation: the user already decided, so no busy/unsaved checks. */
  const go = (next: Target) => {
    setDirty(false); setError(null); setNotice(null);
    target.current = next.taskId ?? null;
    onNavigate(next);
  };
  const navigate = async (target: Target) => {
    if (busy || (dirty && !await confirmAction("有尚未保存的内容，放弃这些修改？"))) return;
    // A write may have started while the dialog was open.
    if (mutating.current) return;
    go(target);
  };
  const insertPi = async (prompt: string, success: string, sessionId?: string) => {
    const failure = await onInsertPiDraft(prompt, sessionId);
    if (alive.current) setNotice(failure ?? success);
  };
  const plan = async () => {
    if (busy || (dirty && !await confirmAction("有尚未保存的内容，放弃这些修改？"))) return;
    void run(async () => {
      await patchJson(cwd, { action: "setup" });
      actions.refreshFiles();
      await insertPi(devTaskPlanningPrompt(), "已把规划提示放入 Pi 输入框，确认后由你发送。");
    });
  };

  const task = tab.taskId ? list?.tasks.find((item) => item.id === tab.taskId) ?? null : null;
  const listDraft = tab.draftId ? list?.drafts.find((item) => item.id === tab.draftId) ?? null : null;
  const selected = Boolean(tab.taskId || tab.draftId);
  // Only a list requested while this task was open can say it is missing; otherwise read again.
  const listCurrent = Boolean(list) && listFor === (tab.taskId ?? null);
  useEffect(() => {
    if (visible && tab.taskId && list && !task && !listCurrent && !busy) void refresh();
  }, [visible, tab.taskId, list, task, listCurrent, busy, refresh]);

  return <div className={styles.root}>
    <header className={styles.header}>
      {selected && <button type="button" className={styles.iconButton} onClick={() => navigate({})} disabled={busy} aria-label="返回任务列表" title="返回任务列表"><ArrowLeft size={15} /></button>}
      <strong className={styles.headerTitle}>任务</strong>
      <button type="button" className={styles.iconButton} onClick={() => void refresh()} disabled={busy} aria-label="刷新任务" title="刷新任务"><RefreshCw size={14} /></button>
      <button type="button" onClick={plan} disabled={busy}><MessagesSquare size={14} />在聊天中规划</button>
    </header>
    {(error || readError) && <div className={styles.error} role="alert">{error || readError}</div>}
    {notice && <div className={styles.notice} role="status"><span>{notice}</span><button type="button" className={styles.link} onClick={() => setNotice(null)}>关闭</button></div>}
    <div className={styles.body}>
      {!selected && <TaskList cwd={cwd} list={list} loading={!list && !readError} onOpen={navigate} onChanged={refresh} />}
      {tab.draftId && <DraftView key={tab.draftId} cwd={cwd} draftId={tab.draftId} listDraft={listDraft} listLoaded={Boolean(list)} tick={tick} runner={runner}
        tasks={list?.tasks ?? null}
        setDirty={setDirty} onNavigate={navigate} onLeave={go} onConfirmed={(created, revision) => {
          actions.refreshFiles();
          go({ taskId: created.id });
          // With auto-advance on, the server already woke the main chat (unless the task stays paused): nothing to send.
          const woken = devTaskAfterConfirm(created) === "woken";
          if (!revision) {
            // The chat opens so the work can be watched; nothing is typed into it.
            if (woken) void insertPi("", "方案已确认，任务已生成。主聊天会自动开始实施，不用再发送任何消息。", created.mainSession.id);
            else void insertPi(devTaskContinuePrompt(created), "方案已确认，任务已生成；自动推进已关闭或任务已暂停，接续提示已放入该任务主聊天的 Pi 输入框，由你发送。", created.mainSession.id);
            return;
          }
          const summary = revisionText(revision);
          if (woken) setNotice(`需求修订已确认：${summary}。主聊天会自动继续。`);
          else void insertPi(devTaskContinuePrompt(created), `需求修订已确认：${summary}。接续提示已放入该任务主聊天的 Pi 输入框，由你发送。`, created.mainSession.id);
        }} />}
      {tab.taskId && (task
        ? <TaskView key={task.id} cwd={cwd} task={task} drafts={list?.drafts} focusSpec={tab.specId} focusSection={tab.section} tick={tick} runner={runner} setDirty={setDirty}
          onOpenDraft={(draftId) => navigate({ draftId })}
          onRevised={(record, draftId) => {
            go({ draftId });
            void insertPi(devTaskRevisionPrompt(record, draftId), "已创建修订草稿，任务暂停；修订提示已放入该任务主聊天的 Pi 输入框，写下要改的需求后由你发送。", record.mainSession.id);
          }}
          onContinue={(record) => void insertPi(devTaskContinuePrompt(record), "接续提示已放入该任务主聊天的 Pi 输入框，由你发送。", record.mainSession.id)}
          onContinueSpec={(record, spec) => void insertPi(devTaskSpecPrompt(record, spec), `子 Spec ${spec.id} 的接续提示已放入该任务主聊天的 Pi 输入框，由你发送。`, record.mainSession.id)} />
        : listCurrent ? <div className={styles.empty}><p>任务已被移动或删除。</p><button type="button" onClick={() => navigate({})}>返回任务列表</button></div>
        : !readError && <p className={styles.dim} role="status">正在读取任务…</p>)}
    </div>
    <footer className={styles.footer}><code>{list?.directory ?? `${cwd}/dev-tasks`}</code><span>本地记录 · 不通过 Git 同步</span></footer>
  </div>;
}

type RevisionResult = { kept: string[]; changed: string[]; added: string[]; dropped: string[]; droppedMerged: string[] };
const revisionText = (revision: RevisionResult) => [
  revision.kept.length ? `保留 ${revision.kept.join("、")}` : null, revision.changed.length ? `重新开始 ${revision.changed.join("、")}` : null,
  revision.added.length ? `新增 ${revision.added.join("、")}` : null, revision.dropped.length ? `删除 ${revision.dropped.join("、")}` : null,
  revision.droppedMerged.length ? `已合并的删除项 ${revision.droppedMerged.join("、")}（可在任务中整体撤回）` : null,
].filter(Boolean).join("；") || "没有子 Spec 变化";
/** The task a revision draft revises, when it is in the list. */
function revisionTaskOf(tasks: DevTaskRecord[] | null, draft: DraftRecord): TaskV2Record | null {
  if (!tasks || !draft.revisionOf) return null;
  const task = tasks.find((item) => item.id === draft.revisionOf);
  return task?.schemaVersion === 2 ? task : null;
}

function TaskList({ cwd, list, loading, onOpen, onChanged }: { cwd: string; list: DevTaskList | null; loading: boolean; onOpen(target: Target): void; onChanged(): Promise<void> | void }) {
  const [message, setMessage] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  if (loading) return <p className={styles.dim} role="status">正在读取任务…</p>;
  if (!list) return null;
  // One list: a piece of work is one row from the first alignment to the finished task. Drafts (still being
  // planned) come first, newest first; their stage strip shows where they are in the same flow as the card.
  const drafts = list.drafts.filter((draft) => OPEN_DRAFT_STATES.has(draft.state)).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  const archivable = (task: DevTaskRecord): task is TaskV2Record => task.schemaVersion === 2 && DEV_TASK_ENDED.has(task.status);
  const archivedOf = (task: DevTaskRecord) => task.schemaVersion === 2 && Boolean(task.archivedAt);
  const visible = list.tasks.filter((task) => !archivedOf(task));
  const archived = list.tasks.filter(archivedOf) as TaskV2Record[];
  const finished = visible.filter(archivable);
  // Finished tasks are cleaned up from the list: archive hides (reversible), delete removes the records for good.
  const run = async (work: () => Promise<void>) => {
    if (working) return;
    setWorking(true); setMessage(null);
    try { await work(); } catch (cause) { setMessage(messageOf(cause, "操作失败")); }
    finally { setWorking(false); await onChanged(); }
  };
  const archive = (tasks: TaskV2Record[], value: boolean) => run(async () => {
    for (const task of tasks) await patchJson(cwd, { action: "archive-task", id: task.id, version: task.version, archived: value });
  });
  const remove = async (task: TaskV2Record) => {
    if (!await confirmAction(`永久删除任务“${task.title}”？它的记录目录（方案、评审、总结等）会被删除，无法恢复。`)) return;
    void run(async () => { await patchJson(cwd, { action: "delete-task", id: task.id, version: task.version }); });
  };
  return <>
    <section className={styles.section} aria-label="任务列表">
      <h3>任务</h3>
      {!drafts.length && !list.tasks.length && <p className={styles.dim}>在 Pi 聊天中和主聊天对齐需求、规划并确认方案后，任务会出现在这里。</p>}
      {drafts.map((draft) => <button type="button" key={draft.id} className={styles.row} onClick={() => onOpen({ draftId: draft.id })}>
        <strong>{draft.title}</strong>
        <span data-attention={draft.state === "awaiting_confirmation" ? "true" : undefined}>{draft.revisionOf ? "修订 · " : ""}规划中 · {DRAFT_STATE_LABELS[draft.state]}</span>
        <DevTaskStageStrip record={draft} />
      </button>)}
      {visible.map((task) => <div key={task.id} className={styles.rowWrap}>
        <button type="button" className={styles.row} onClick={() => onOpen({ taskId: task.id })}>
          <strong>{task.title}</strong><span>{taskSummary(task)}</span>
          {task.schemaVersion === 2 && <DevTaskStageStrip record={task} />}
        </button>
        {archivable(task) && <button type="button" className={styles.rowAction} disabled={working} aria-label={`归档任务 ${task.title}`} title="从列表中隐藏（可在“已归档”中恢复）" onClick={() => void archive([task], true)}>归档</button>}
      </div>)}
      {finished.length > 1 && <button type="button" className={styles.linkAction} disabled={working} onClick={() => void archive(finished, true)}>归档全部已结束的任务（{finished.length}）</button>}
      {message && <p className={styles.warning} role="alert">{message}</p>}
    </section>
    {archived.length > 0 && <details className={styles.section} aria-label="已归档的任务">
      <summary>已归档（{archived.length}）</summary>
      {archived.map((task) => <div key={task.id} className={styles.rowWrap}>
        <button type="button" className={styles.row} onClick={() => onOpen({ taskId: task.id })}>
          <strong>{task.title}</strong><span>{taskSummary(task)}</span>
        </button>
        <span className={styles.rowActions}>
          <button type="button" className={styles.rowAction} disabled={working} aria-label={`恢复任务 ${task.title}`} onClick={() => void archive([task], false)}>恢复</button>
          <button type="button" className={styles.rowAction} data-danger="true" disabled={working} aria-label={`删除任务 ${task.title}`} onClick={() => remove(task)}>删除</button>
        </span>
      </div>)}
    </details>}
    {list.warnings.map((warning) => <p key={warning} className={styles.warning}>{warning}</p>)}
  </>;
}

/** The flow steps of a draft or task with the current one marked, as small inline labels. */
function DevTaskStageStrip({ record }: { record: DraftRecord | TaskV2Record }) {
  return <span className={styles.stageStrip} role="list" aria-label="流程">
    {devTaskFlowNodes(record).map((node) => <span key={node.id} role="listitem" data-state={node.state} aria-current={node.state === "now" ? "step" : undefined}>{node.label}</span>)}
  </span>;
}

function taskSummary(task: DevTaskRecord): string {
  if (task.schemaVersion === 2) {
    const stage = stageOf(task);
    const done = task.specs.filter((spec) => spec.status === "completed" || spec.status === "merged").length;
    const waiting = task.specs.filter((spec) => spec.status === "awaiting_approval").length;
    const final = DEV_TASK_ENDED.has(task.status) ? null : devTaskFinalReviewStatus(task);
    return [STATUS_LABELS[task.status], stage ? DEV_TASK_STAGE_LABELS[stage] : null, devTaskPauseMarker(task), `子 Spec ${done}/${task.specs.length}`, waiting ? `等你审 ${waiting}` : null,
      final ? `整体审查${final.label}` : null].filter(Boolean).join(" · ");
  }
  const done = task.checklist.filter((item) => item.done).length;
  return `${STATUS_LABELS[task.status]} · ${task.checklist.length ? `${done}/${task.checklist.length} 项通过` : "待 AI 梳理"} · 旧版任务${task.legacy ? " · 只读" : ""}`;
}

// ---- Drafts ----

function DraftView({ cwd, draftId, listDraft, listLoaded, tasks, tick, runner, setDirty, onNavigate, onLeave, onConfirmed }: {
  cwd: string; draftId: string; listDraft: DraftRecord | null; listLoaded: boolean; tasks: DevTaskRecord[] | null; tick: number; runner: Runner;
  setDirty(dirty: boolean): void; onNavigate(target: Target): void; onLeave(target: Target): void; onConfirmed(task: TaskV2Record, revision?: RevisionResult): void;
}) {
  const [detail, setDetail] = useState<DraftDetail | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; controller.current?.abort(); }; }, []);

  const load = useCallback(async (): Promise<DraftDetail | null> => {
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    try {
      const data = await readJson<DraftDetail>(`${listUrl(cwd)}&draftId=${encodeURIComponent(draftId)}`, request.signal);
      if (!alive.current || request.signal.aborted) return null;
      setDetail(data); setReadError(null); setMissing(false);
      return data;
    } catch (cause) {
      if (alive.current && !request.signal.aborted) {
        const gone = cause instanceof RequestError && cause.status === 404;
        setMissing(gone);
        setReadError(gone ? "草稿已不存在（可能已在其他地方确认或放弃）。" : messageOf(cause, "无法读取草稿"));
      }
      return null;
    } finally { if (controller.current === request) controller.current = null; }
  }, [cwd, draftId]);

  useEffect(() => {
    void load();
    return () => { controller.current?.abort(); controller.current = null; };
  }, [load]);
  // Each list read (`tick`) may reload the detail. A waiting confirmation is never replaced under the
  // user's choices (they reload explicitly); planning/reviewing drafts follow the agents every tick,
  // since plan.json/review.json change without touching the draft record.
  const state = detail?.draft.state;
  const listVersion = listDraft?.version;
  const shownVersion = detail?.draft.version;
  const handledTick = useRef(tick);
  useEffect(() => {
    if (handledTick.current === tick) return;
    handledTick.current = tick;
    if (controller.current || state === "awaiting_confirmation") return;
    if (!state || state === "planning" || state === "reviewing" || (listVersion && listVersion !== shownVersion)) void load();
  }, [tick, load, state, listVersion, shownVersion]);

  if (!detail) return readError
    ? <div className={styles.empty}><p role="alert">{readError}</p><button type="button" onClick={() => onNavigate({})}>返回任务列表</button></div>
    : <p className={styles.dim} role="status">正在读取草稿…</p>;

  const draft = detail.draft;
  const stale = Boolean(listDraft && listDraft.version !== draft.version) || (listLoaded && !listDraft);
  const revisionTask = revisionTaskOf(tasks, draft);
  const rename = async (title: string): Promise<string | null> => {
    try {
      await patchJson(cwd, { action: "draft-title", draftId: draft.id, version: draft.version, title });
      await load();
      return null;
    } catch (cause) { return messageOf(cause, "改名失败"); }
  };
  const abandon = async () => {
    const text = draft.revisionOf
      ? `放弃修订草稿“${draft.title}”？草稿目录会被删除，任务按原需求继续（修订前的暂停会恢复）。`
      : `放弃草稿“${draft.title}”？草稿目录会被删除，无法恢复。`;
    if (!await confirmAction(text)) return;
    void runner.run(async () => {
      await patchJson(cwd, { action: "abandon", draftId: draft.id, version: draft.version });
      onLeave(draft.revisionOf ? { taskId: draft.revisionOf } : {});
    });
  };
  const revision = draft.revisionOf ? <RevisionSummary taskId={draft.revisionOf} task={revisionTask} plan={detail.plan?.specs ?? null} tasksLoaded={tasks !== null} onOpenTask={() => onNavigate({ taskId: draft.revisionOf })} /> : null;

  if (draft.state === "awaiting_confirmation") {
    return <ConfirmView key={draft.id} cwd={cwd} detail={detail} stale={stale} readError={readError} missing={missing} runner={runner} setDirty={setDirty} reload={load} onAbandon={abandon} onLeave={onLeave} onConfirmed={onConfirmed} revision={revision} revisionTask={revisionTask} />;
  }
  return <div className={styles.stack}>
    <div className={styles.titleRow}>{OPEN_DRAFT_STATES.has(draft.state)
      ? <DevTaskTitleEdit key={draft.id} title={draft.title} onSave={rename} render={(title) => <h2>{title}</h2>} />
      : <h2>{draft.title}</h2>}
      {draft.revisionOf && <span className={styles.badge} data-revision="true">修订</span>}<span className={styles.badge}>{DRAFT_STATE_LABELS[draft.state]}</span></div>
    {readError && <p className={styles.error} role="alert">{readError}</p>}
    {(() => {
      const nodes = devTaskFlowNodes(draft);
      const now = nodes.find((node) => node.state === "now");
      const next = nodes[nodes.indexOf(now!) + 1];
      return now ? <p className={styles.stageLine} data-testid="draft-stage">当前阶段：<strong>{now.label}</strong>{next ? ` · 下一步：${next.label}` : ""}</p> : null;
    })()}
    {revision}
    <ul className={styles.plainList}>{roleText(draft.roles).map((line) => <li key={line}>{line}</li>)}</ul>
    {OPEN_DRAFT_STATES.has(draft.state) && !draft.revisionOf && <label className={styles.handsOff}>
      <input type="checkbox" role="switch" checked={draft.autonomy === "hands-off"} disabled={runner.busy} aria-label="无人介入"
        onChange={(event) => void runner.run(async () => { await patchJson(cwd, { action: "draft-autonomy", draftId: draft.id, version: draft.version, autonomy: event.target.checked ? "hands-off" : "manual" }); await load(); })} />
      <span><strong>无人介入</strong>：需求对齐清楚后可以选。打开后方案评审完自动确认、单向门通过审查后自动通过、做完自动完成，你不用再点任何东西；预算用完、受阻、冲突、审查未通过仍会停下等你，永远不会 push。单向门是不可逆的改动（数据迁移、删除、对外接口等），打开前请确认。</span>
    </label>}
    {draft.state === "aligning" && <p className={styles.dim}>正在聊天中对齐需求；方案写好并评审后会在这里等你确认。</p>}
    {draft.state === "planning" && <p className={styles.dim}>方案编写正在编写子 Spec；下面是写到一半的方案，还没有评审。</p>}
    {draft.state === "reviewing" && <p className={styles.dim}>评审角色正在审阅方案…</p>}
    <details className={styles.alignment} open={draft.state === "aligning"}>
      <summary>对齐记录（draft.md）</summary>
      {detail.alignment ? <pre>{detail.alignment}</pre> : <p className={styles.dim}>还没有记录：聊天会在每轮对齐后把已定的决策写进这里。</p>}
    </details>
    {draft.state === "confirmed" && draft.taskId && <button type="button" onClick={() => onNavigate({ taskId: draft.taskId })}>查看生成的任务</button>}
    {detail.plan && <details className={styles.alignment} open>
      <summary>方案与子 Spec（{detail.plan.specs.length}）</summary>
      <PlanSummary detail={detail} />
      {detail.plan.specs.map((spec, index) => <SpecPreview key={spec.id} spec={spec} index={index} />)}
    </details>}
    <ReviewRounds review={detail.review} />
    {OPEN_DRAFT_STATES.has(draft.state) && <div className={styles.actions}><button type="button" className={styles.danger} disabled={runner.busy} onClick={abandon}>放弃草稿</button></div>}
  </div>;
}

/**
 * A revision draft: which of the task's specs the plan keeps, restarts, adds or removes (compared in
 * the browser by spec id; the server makes the final comparison when you confirm).
 */
function RevisionSummary({ taskId, task, plan, tasksLoaded, onOpenTask }: { taskId: string; task: TaskV2Record | null; plan: PlanSpec[] | null; tasksLoaded: boolean; onOpenTask(): void }) {
  const diff = task && plan ? devTaskRevisionDiff(plan, task.specs) : null;
  const row = (label: string, ids: string[]) => ids.length ? <li key={label}>{label}：{ids.join("、")}</li> : null;
  return <section className={styles.conflict} aria-label="需求修订">
    <span>
      修订任务 <button type="button" className={styles.link} onClick={onOpenTask}>{task?.title ?? taskId}</button>
      的需求：确认后按子 Spec id 更新原任务，未变的保持进度，变化和新增的重新开始，删除的停止推进；确认或放弃前任务暂停。
      {!task && tasksLoaded && <span className={styles.dim}> 原任务不在列表中。</span>}
    </span>
    {diff && <div className={styles.revisionDiff}>
      <strong>子 Spec 变化（按 id 对比）</strong>
      {diff.kept.length + diff.changed.length + diff.added.length + diff.removed.length === 0 ? <p className={styles.dim}>方案没有子 Spec。</p>
        : <ul className={styles.plainList}>
          {row("看起来未变", diff.kept)}{row("变化（重新开始）", diff.changed)}{row("新增", diff.added)}{row("删除", diff.removed)}
          {row("已合并但被删除（确认后可整体撤回）", diff.removedMerged)}
        </ul>}
      {diff.mergedChanged.length > 0 && <p className={styles.warning}>已合并的子 Spec 不能修改：{diff.mergedChanged.join("、")}。请在方案中删除它并用新的 id 新增，否则确认会被拒绝。</p>}
      <p className={styles.dim}>这里只比较标题、门类、依赖、步骤、验收和测试用例；目标、范围和文件清单的变化在确认时由服务器判断。</p>
    </div>}
  </section>;
}

/** How confirming will carry the task out: sub-agents in worktrees (with the order and what can run together), or the main agent alone. */
function ImplementationNote({ target, specs }: { target: NonNullable<DraftDetail["target"]>; specs: PlanSpec[] }) {
  if (target.mode === "pipeline") {
    const waves = specWaves(specs);
    const parallel = waves.some((wave) => wave.length > 1);
    const title = (id: string) => specs.find((spec) => spec.id === id)?.title ?? id;
    return <div className={styles.note} role="note" aria-label="实施方式">
      <strong>实施方式：子 Agent 流水线</strong>（目标分支 <code>{target.branch}</code>）：每个子 Spec 由实施子 Agent 在独立 worktree 里先写测试再实现，经代码审查后压缩合并。
      {specs.length > 1 && <ol className={styles.plainList} aria-label="执行批次">{waves.map((wave, index) => <li key={wave.join(",")}>第 {index + 1} 批{wave.length > 1 ? "（可同时进行）" : ""}：{wave.map(title).join("、")}</li>)}</ol>}
      {specs.length > 1 && !parallel && <span> 子 Spec 之间有依赖，只能一个接一个，没有可并行的。</span>}
    </div>;
  }
  const text = targetNotice(target as ImplementationTarget);
  return <div className={styles.note} data-warning="true" role="note" aria-label="实施方式">
    <strong>实施方式：主 Agent 在主工作区完成（没有子 Agent、不能并行）</strong>
    <span>{text}</span>
  </div>;
}

/** Where the sub-specs of a full plan run: their own worktrees (parallel, isolated, a dependency install each) or the project's workspace (one after another). */
function WorkspaceChoice({ value, chain, disabled, onChange }: { value: "worktree" | "main"; chain: boolean; disabled: boolean; onChange(value: "worktree" | "main"): void }) {
  return <fieldset className={styles.workspace} disabled={disabled}>
    <legend>实施环境</legend>
    <label className={styles.check}><input type="radio" name="workspace" checked={value === "worktree"} onChange={() => onChange("worktree")} />
      <span><strong>独立 worktree</strong>（默认）：每个子 Spec 在自己的 worktree 里做，互不干扰，没有依赖关系的可以同时做；每个 worktree 要单独装依赖（按检查命令里的 install），环境特殊时可能装不上。</span></label>
    <label className={styles.check}><input type="radio" name="workspace" checked={value === "main"} onChange={() => onChange("main")} />
      <span><strong>主工作区</strong>{chain ? <span className={styles.recommended}>推荐</span> : null}：子 Spec 一个接一个，直接在你的项目目录里改并提交，不建 worktree，用你现有的环境和依赖。{chain ? "这个方案是一条依赖链，本来就没有可并行的。" : "这个方案里有可以并行的子 Spec，选它会变成逐个做。"}任务进行时目标分支要保持干净：不要同时在这个仓库里改别的。</span></label>
  </fieldset>;
}

function PlanSummary({ detail }: { detail: DraftDetail }) {
  const plan = detail.plan!;
  return <section className={styles.section} aria-label="方案概要">
    <h3>方案概要</h3>
    <p>规模：{SIZE_LABELS[plan.size] ?? plan.size} · {plan.specs.length} 个子 Spec</p>
    <DoorHelp />
    {detail.target && <ImplementationNote target={detail.target} specs={plan.specs} />}
    {detail.errors.length > 0 && <div className={styles.error} role="alert"><strong>方案校验未通过</strong><ul>{detail.errors.map((item) => <li key={item}>{item}</li>)}</ul></div>}
    {plan.conflicts.length > 0 && <>
      <h4>文件冲突</h4>
      <table className={styles.table}>
        <thead><tr><th scope="col">文件</th><th scope="col">子 Spec</th><th scope="col">说明</th></tr></thead>
        <tbody>{plan.conflicts.map((item, index) => <tr key={`${item.path}:${index}`}><td><code>{item.path}</code></td><td>{item.specIds.join("、")}</td><td>{item.note}</td></tr>)}</tbody>
      </table>
    </>}
    {plan.docs.length > 0 && <>
      <h4>文档变更</h4>
      <ul className={styles.plainList}>{plan.docs.map((item, index) => <li key={`${item.path}:${index}`}><code>{item.path}</code>：{item.change}</li>)}</ul>
    </>}
    <PlanChecksView checks={plan.checks} />
  </section>;
}

/** The plan's check commands, read-only: they are copied into the task when you confirm. */
function PlanChecksView({ checks }: { checks: PlanChecks | undefined }) {
  if (!checks) return <><h4>检查命令</h4><p className={styles.dim}>方案没有提供检查命令；准备子 Spec 前需要补充。</p></>;
  const commands = (items: string[]) => items.length ? <ul className={styles.plainList}>{items.map((item, index) => <li key={index}><code>{item}</code></li>)}</ul> : <span className={styles.dim}>无</span>;
  return <>
    <h4>检查命令</h4>
    <table className={styles.table} aria-label="检查命令">
      <tbody>
        <tr><th scope="row">基线</th><td>{commands(checks.baseline)}</td></tr>
        <tr><th scope="row">测试</th><td><code>{checks.test}</code></td></tr>
        <tr><th scope="row">合并后</th><td>{commands(checks.postMerge)}</td></tr>
        <tr><th scope="row">安装依赖</th><td>{checks.install ? <code>{checks.install}</code> : <span className={styles.dim}>无</span>}</td></tr>
        <tr><th scope="row">超时</th><td>{checks.timeoutSeconds ? `${checks.timeoutSeconds} 秒` : "默认 15 分钟"}</td></tr>
        <tr><th scope="row">依赖</th><td>{checks.linkDependencies === false ? "不链接主目录的 node_modules，在 worktree 中安装" : "lockfile 相同时链接主目录的 node_modules（Next.js 项目改为安装）"}</td></tr>
      </tbody>
    </table>
  </>;
}

/**
 * What a person decides on: the goal, what it depends on and the acceptance criteria, in plain view. How the
 * agents will get there (scope, files, interfaces, test cases) is folded away: it is for them, and can be read
 * when something looks off.
 */
function SpecBody({ spec }: { spec: PlanSpec }) {
  return <>
    <dl className={styles.fields}>
      <dt>目标</dt><dd>{spec.goal}</dd>
      {spec.dependsOn.length > 0 && <><dt>依赖</dt><dd>{spec.dependsOn.join("、")}</dd></>}
    </dl>
    {spec.acceptance.length > 0 && <div className={styles.acceptance}>
      <strong>完成后应该做到（{spec.acceptance.length}）</strong>
      <ul className={styles.plainList}>{spec.acceptance.map((item) => <li key={item}>{item}</li>)}</ul>
    </div>}
    <details className={styles.details}>
      <summary>技术细节（给 Agent 用，一般不用看）</summary>
      <dl className={styles.fields}>
        <dt>范围</dt><dd>{spec.scope}</dd>
        <dt>Files</dt><dd><ul className={styles.plainList}>{spec.files.map((file, index) => <li key={`${file.path}:${index}`}><span className={styles.tag}>{FILE_ACTION_LABELS[file.action] ?? file.action}</span><code>{file.path}</code></li>)}</ul></dd>
        <dt>Interfaces</dt><dd>
          {spec.interfaces.consumes.length > 0 && <p>使用：{spec.interfaces.consumes.join("；")}</p>}
          {spec.interfaces.produces.length > 0 && <p>提供：{spec.interfaces.produces.join("；")}</p>}
          {!spec.interfaces.consumes.length && !spec.interfaces.produces.length && <p className={styles.dim}>无</p>}
        </dd>
      </dl>
      {spec.testCases.length > 0 && <><strong>测试用例（{spec.testCases.length}）</strong><ul className={styles.plainList}>{spec.testCases.map((item) => <li key={item.id}><TestCaseText testCase={item} /></li>)}</ul></>}
    </details>
  </>;
}

function SpecPreview({ spec, index }: { spec: PlanSpec; index: number }) {
  return <section className={styles.card} aria-label={`子 Spec ${spec.title}`}>
    <div className={styles.titleRow}><h4>{index + 1}. {spec.title}</h4><span className={styles.door} data-door={spec.door}>{DOOR_LABELS[spec.door]}</span></div>
    <SpecBody spec={spec} />
  </section>;
}

function TestCaseText({ testCase }: { testCase: PlanSpec["testCases"][number] }) {
  return <span className={styles.testCase}>
    <span><b>假设</b> {testCase.given}</span><span><b>当</b> {testCase.when}</span><span><b>则</b> {testCase.then}</span>
    <small>{testCase.kind} · <code>{testCase.file}</code> · 验收 {testCase.acceptance}</small>
  </span>;
}

function ReviewRounds({ review }: { review: Review }) {
  if (!review.rounds.length) return null;
  return <section className={styles.section} aria-label="评审记录">
    <h3>评审记录</h3>
    {review.rounds.map((round) => <details key={round.round} className={styles.details} open={round.round === review.rounds.length}>
      <summary>第 {round.round} 轮 · {round.issues.length} 个问题{round.at ? ` · ${new Date(round.at).toLocaleString()}` : ""}</summary>
      {round.verdicts.length > 0 && <p className={styles.dim}>上轮问题：{round.verdicts.map((item) => `${item.issueId} ${item.resolved ? "已解决" : "未解决"}`).join("；")}</p>}
      <ul className={styles.plainList}>{round.issues.map((issue) => {
        const reply = round.replies.find((item) => item.issueId === issue.id);
        return <li key={issue.id}>
          <span className={styles.tag} data-severity={issue.severity}>{SEVERITY_LABELS[issue.severity]}</span>
          <code>{issue.id}</code>{issue.specId ? ` · ${issue.specId}` : ""} · {issue.target === "tests" ? "测试" : "方案"}：{issue.text}
          {reply && <p className={styles.reply}>作者{reply.action === "changed" ? "已修改" : "反驳"}：{reply.note}</p>}
        </li>;
      })}</ul>
    </details>)}
  </section>;
}

function ConfirmView({ cwd, detail: rawDetail, stale, readError, missing, runner, setDirty, reload, onAbandon, onLeave, onConfirmed, revision, revisionTask }: {
  cwd: string; detail: DraftDetail; stale: boolean; readError: string | null; missing: boolean; runner: Runner; setDirty(dirty: boolean): void;
  reload(): Promise<DraftDetail | null>; onAbandon(): void; onLeave(target: Target): void; onConfirmed(task: TaskV2Record, revision?: RevisionResult): void;
  /** A revision draft's summary (RevisionSummary); null for a new task. */
  revision: ReactNode;
  /** The task a revision draft revises (its live one-way doors stay one-way); null otherwise or while unloaded. */
  revisionTask: TaskV2Record | null;
}) {
  const detail = withLiveDoors(rawDetail, revisionTask);
  const plan = detail.plan;
  const [choices, setChoices] = useState<ConfirmChoices>(EMPTY_CHOICES);
  /** Server message of the last 409, kept until a successful reload. */
  const [conflict, setConflict] = useState<string | null>(null);
  const changed = Object.keys(choices.doors).length > 0 || Object.keys(choices.approved).length > 0 || choices.workspace === "main" || Object.values(choices.rulings).some((text) => text.trim());
  useEffect(() => { setDirty(changed); }, [changed, setDirty]);
  useEffect(() => () => setDirty(false), [setDirty]);

  const specs = plan?.specs ?? [];
  const blockers = confirmBlockers(detail, choices);
  const conflictKind = conflict ? confirmConflictKind(conflict) : null;

  const approve = (spec: PlanSpec, on: boolean) => setChoices((current) => {
    const approved = { ...current.approved };
    if (on) approved[spec.id] = acceptanceKey(spec); else delete approved[spec.id];
    return { ...current, approved };
  });
  const setDoor = (spec: PlanSpec, value: DevTaskDoor) => setChoices((current) => {
    const doors = { ...current.doors };
    if (value === spec.door) delete doors[spec.id]; else doors[spec.id] = value;
    return { ...current, doors };
  });
  const reloadPlan = async () => {
    // A failed reload keeps the current plan and choices; DraftView reports the error in the banner below.
    const next = await reload();
    if (!next) return;
    setChoices((current) => mergeChoicesAfterReload(current, withLiveDoors(next, revisionTask)));
    setConflict(null);
  };
  const confirm = () => {
    if (blockers.length || !plan) return;
    void runner.run(async () => {
      try {
        const result = await patchJson<{ task: TaskV2Record; revision?: RevisionResult }>(cwd, { action: "confirm", draftId: detail.draft.id, version: detail.draft.version, ...confirmPayload(detail, choices) });
        setDirty(false);
        onConfirmed(result.task, result.revision);
      } catch (cause) {
        if (cause instanceof RequestError && cause.status === 409) { setConflict(cause.message); return; }
        throw cause;
      }
    });
  };
  const sendBack = async () => {
    if (!await confirmAction("把方案打回重新评审？作者和评审会再处理一轮，你在这里的勾选和裁决不会保存。")) return;
    void runner.run(async () => {
      try { await patchJson(cwd, { action: "draft-state", draftId: detail.draft.id, version: detail.draft.version, state: "reviewing" }); }
      catch (cause) { if (cause instanceof RequestError && cause.status === 409) { setConflict(cause.message); return; } throw cause; }
      setDirty(false);
      await reload();
    });
  };

  const reloadButton = <button type="button" disabled={runner.busy} onClick={() => void runner.run(reloadPlan)}>重新载入</button>;
  return <div className={styles.stack}>
    <div className={styles.titleRow}><h2>{detail.draft.title}</h2>{detail.draft.revisionOf && <span className={styles.badge} data-revision="true">修订</span>}<span className={styles.badge} data-attention="true">待你确认</span></div>
    {revision}
    {missing ? <div className={styles.conflict} role="alert">
      <span>{readError ?? "草稿已不存在。"}你的勾选和裁决未提交。</span>
      <button type="button" disabled={runner.busy} onClick={() => onLeave({})}>返回任务列表</button>
    </div> : readError ? <div className={styles.conflict} role="alert">
      <span>重新载入失败：{readError}已保留当前方案和你的选择。</span>{reloadButton}
    </div> : conflictKind === "plan-modified" ? <div className={styles.conflict} role="alert">
      <span>方案在提交后被修改，需要打回重新评审：请使用下方“打回重新评审”。你的选择会保留到重新评审开始。</span>
    </div> : conflictKind === "task-limit" ? <div className={styles.conflict} role="alert">
      <span>本项目已达到 200 个任务的上限，无法生成新任务。请先清理不再需要的任务目录，再重新载入后确认；你的选择会保留。</span>{reloadButton}
    </div> : (conflict || stale) && <div className={styles.conflict} role="alert">
      <span>方案已被更新，重新载入后核对。{conflict ? `（${conflict}）` : ""}</span>{reloadButton}
    </div>}
    {plan && <PlanSummary detail={detail} />}
    {plan && offersWorkspaceChoice(detail) && <WorkspaceChoice
      value={choices.workspace === "main" ? "main" : "worktree"} chain={!specWaves(plan.specs).some((wave) => wave.length > 1)} disabled={runner.busy}
      onChange={(value) => setChoices((current) => ({ ...current, workspace: value === "main" ? "main" : undefined }))} />}
    {specs.map((spec, index) => {
      const door = finalDoor(spec, choices);
      return <section key={spec.id} className={styles.card} aria-label={`子 Spec ${spec.title}`}>
        <div className={styles.titleRow}><h4>{index + 1}. {spec.title}</h4>
          <label className={styles.inline}>门类<select aria-label={`${spec.title} 门类`} value={door} disabled={runner.busy} onChange={(event) => setDoor(spec, event.target.value as DevTaskDoor)}><option value="one-way">单向门</option><option value="two-way">双向门</option></select></label>
        </div>
        {spec.doorReason && <p className={styles.dim}>AI 判断：{DOOR_LABELS[spec.door]}，{spec.doorReason}</p>}
        <SpecBody spec={spec} />
        {door === "one-way" && <label className={styles.check}>
          <input type="checkbox" checked={isApproved(spec, choices)} disabled={runner.busy} onChange={(event) => approve(spec, event.target.checked)} aria-label={`确认验收标准 ${spec.title}`} />
          <span>我确认这个单向门子 Spec 要做到的就是上面“完成后应该做到”的内容（不可逆的改动，合并前还会再让你审一次）</span>
        </label>}
      </section>;
    })}
    <ReviewRounds review={detail.review} />
    {detail.disputes.length > 0 && <section className={styles.section} aria-label="分歧">
      <h3>分歧（{detail.disputes.length}）</h3>
      <p className={styles.dim}>评审和作者没谈拢的地方。不用逐条写：不动就按推荐处理，想换的点一下选项，也可以直接改下面的文字。</p>
      {detail.disputes.map((item: Dispute) => {
        const value = rulingOf(item, choices);
        const options = rulingOptions(item);
        const setRuling = (text: string) => setChoices((current) => ({ ...current, rulings: { ...current.rulings, [item.id]: text } }));
        return <div key={item.id} className={styles.card}>
          <p><span className={styles.tag} data-severity={item.severity}>{SEVERITY_LABELS[item.severity]}</span><code>{item.id}</code>：{item.text}</p>
          {item.lastReply && <p className={styles.reply}>作者{item.lastReply.action === "changed" ? "已修改" : "反驳"}：{item.lastReply.note}</p>}
          <div role="radiogroup" aria-label={`分歧 ${item.id} 的处理`} className={styles.rulingOptions}>
            {options.map((option) => <label key={option.key} className={styles.check}>
              <input type="radio" name={`ruling-${item.id}`} checked={value === option.text} disabled={runner.busy} onChange={() => setRuling(option.text)} />
              <span>{option.label}{option.recommended && <span className={styles.recommended}>推荐</span>}</span>
            </label>)}
          </div>
          <label className={styles.field}>你的裁决（已按所选处理填好，可修改）<textarea rows={2} maxLength={2000} value={value} disabled={runner.busy} onChange={(event) => setRuling(event.target.value)} /></label>
        </div>;
      })}
    </section>}
    <div className={styles.confirmBar}>
      {blockers.length > 0 && <ul className={styles.blockers} aria-label="尚未满足的条件">{blockers.map((item) => <li key={item}>{item}</li>)}</ul>}
      <div className={styles.actions}>
        <button type="button" className={styles.primary} disabled={runner.busy || missing || blockers.length > 0 || Boolean(conflict)} onClick={confirm}>{detail.draft.revisionOf ? "确认修订" : "确认方案"}</button>
        <button type="button" disabled={runner.busy || missing} onClick={sendBack}>打回重新评审</button>
        <button type="button" className={styles.danger} disabled={runner.busy || missing} onClick={onAbandon}>{detail.draft.revisionOf ? "放弃修订" : "放弃草稿"}</button>
      </div>
      <p className={styles.dim}>{detail.draft.revisionOf
        ? "确认后更新原任务：变化或删除的子 Spec 正在运行的子 Agent 会被停止，任务解除修订暂停。"
        : "确认后生成正式任务，并把接续提示放入该任务主聊天的 Pi 输入框；不会自动发送。"}</p>
    </div>
  </div>;
}

// ---- Tasks ----

function TaskView({ cwd, task, drafts, focusSpec, focusSection, tick, runner, setDirty, onContinue, onContinueSpec, onOpenDraft, onRevised }: {
  cwd: string; task: DevTaskRecord; drafts: DraftRecord[] | undefined; focusSpec?: string; focusSection?: DevTasksSection; tick: number; runner: Runner; setDirty(dirty: boolean): void;
  onContinue(task: TaskV2Record): void; onContinueSpec(task: TaskV2Record, spec: TaskSpec): void;
  onOpenDraft(draftId: string): void; onRevised(task: TaskV2Record, draftId: string): void;
}) {
  const [conflict, setConflict] = useState<string | null>(null);
  // Documents and the checks form edit independently; either one keeps the tab dirty.
  const [documentDirty, setDocumentDirty] = useState(false);
  const [checksDirty, setChecksDirty] = useState(false);
  useEffect(() => { setDirty(documentDirty || checksDirty); }, [documentDirty, checksDirty, setDirty]);
  // The two report their own end only to this view, which is too late when it goes with them.
  useEffect(() => () => setDirty(false), [setDirty]);
  const write: Write = (body, after) => void runner.run(async () => {
    setConflict(null);
    try { await patchJson(cwd, body); }
    catch (cause) { if (cause instanceof RequestError && cause.status === 409) { setConflict("任务刚被其他地方修改，已重新读取，请核对后再改。"); return; } throw cause; }
    after?.();
  });
  /** Task controls: the server's refusal (409 and others) is shown as it is. */
  const control: Control = (body, after) => void runner.run(async () => {
    setConflict(null);
    let data: unknown;
    try { data = await patchJson(cwd, body); }
    catch (cause) { if (cause instanceof RequestError) { setConflict(cause.message); return; } throw cause; }
    after?.(data);
  });
  const readOnly = task.schemaVersion === 1 && task.legacy === true;
  // 完结总结 opened from the final review section (a request the documents section follows once).
  const [documentRequest, setDocumentRequest] = useState<{ name: DocumentName; seq: number } | null>(null);
  const completeHint = conflict ? devTaskCompleteErrorHint(conflict) : null;
  return <div className={styles.stack}>
    <div className={styles.titleRow}><h2>{task.title}</h2>
      <span className={styles.badge}>{task.schemaVersion === 2 && <ProductStatusDot status={devTaskStatusProductStatus(task.status)} size={6} title={STATUS_LABELS[task.status]} />} {STATUS_LABELS[task.status]}</span>
    </div>
    {conflict && <div className={styles.conflict} role="alert"><span>{conflict}</span>{completeHint && <span className={styles.warning} data-testid="dev-task-complete-hint">{completeHint}</span>}</div>}
    {readOnly && <p className={styles.warning} role="note">这个任务位于未能迁移的旧 dev-notes 目录中，只读显示；迁移或合并到 dev-tasks 后才能修改。</p>}
    {task.schemaVersion === 2 && <ControlSection key={task.id} task={task} drafts={drafts} busy={runner.busy} control={control} onOpenDraft={onOpenDraft}
      onRevise={async () => {
        if ((documentDirty || checksDirty) && !await confirmAction("有尚未保存的内容，放弃这些修改？")) return;
        control({ action: "revise", id: task.id, version: task.version }, (data) => {
          const draftId = (data as { draft?: { id?: string } })?.draft?.id;
          if (draftId) onRevised(task, draftId);
        });
      }} />}
    {task.schemaVersion === 2
      ? <TaskV2Details cwd={cwd} task={task} drafts={drafts} focusSpec={focusSpec} focusSection={focusSection} busy={runner.busy} write={write} control={control} setChecksDirty={setChecksDirty}
        // Completion refusals (the final review gate, a target that moved) are shown verbatim.
        onComplete={() => control({ action: "complete", id: task.id, version: task.version }, () => recordTaskResult(task.id, "任务已确认完成。"))}
        onOpenSummary={() => setDocumentRequest((current) => ({ name: "summary", seq: (current?.seq ?? 0) + 1 }))}
        onContinue={() => onContinue(task)} onContinueSpec={(spec) => onContinueSpec(task, spec)} />
      : <TaskV1Details task={task} busy={runner.busy || readOnly} onPatch={(patch) => write({ id: task.id, version: task.version, patch })} />}
    <Documents cwd={cwd} task={task} tick={tick} runner={runner} setDirty={setDocumentDirty} readOnly={readOnly} request={documentRequest} />
  </div>;
}

/** A same-origin task mutation; `after` runs only when it succeeded. */
type Write = (body: Record<string, unknown>, after?: () => void) => void;
/** A task control; `after` receives the response body. Refusals are shown verbatim. */
type Control = (body: Record<string, unknown>, after?: (data: unknown) => void) => void;

const PAUSE_TEXT = {
  user: "已暂停：不再派发新工作，也不唤醒主聊天；运行中的子 Agent 会跑完。",
  budget: "预算已用完：不再派发新工作，也不唤醒主聊天；加预算后自动继续。",
  revision: "需求修订中：修订草稿确认或放弃前任务暂停。",
} as const;
const USAGE_ROLE_LABELS = { main: "主聊天", ...DEV_TASK_ROLE_LABELS } as const;
type RevertResponse = { reverted: { specId: string; sha: string; revertSha: string }[]; stopped?: { specId: string; sha: string; files: string[]; message: string } };
type CancelResponse = { jobs?: { cancelled: string[]; left: string[] } };
const WAIT_KINDS: ReadonlySet<string> = new Set(["budget", "revision", "revision-gone", "dropped-merged", "partial-revert"]);

/** Task controls: pause/resume, auto-advance, budget, cancel, 改需求 and whole-task revert, with the revert record. */
function ControlSection({ task, drafts, busy, control, onOpenDraft, onRevise }: {
  task: TaskV2Record; drafts: DraftRecord[] | undefined; busy: boolean; control: Control; onOpenDraft(draftId: string): void; onRevise(): void;
}) {
  const controls = devTaskControls(task);
  // Keyed by task id (the section is keyed by it too): a confirmation never carries over to another task.
  const [pending, setPending] = useState<DevTaskPendingConfirm | null>(null);
  const confirming = devTaskConfirmFor(pending, task.id);
  const setConfirming = (kind: DevTaskConfirmKind | null) => setPending(kind ? devTaskPendingConfirm(kind, task.id) : null);
  const confirmId = useId();
  const [form, setForm] = useState<{ calls: string; cost: string } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [extra, setExtra] = useState("");
  // The latest cancel/revert outcome of this task in this browser tab (also recorded by the composer card).
  const outcome = useSyncExternalStore(subscribeTaskResults, () => taskResult(task.id), () => null);
  const [stopped, setStopped] = useState<RevertResponse["stopped"] | null>(null);
  const base = { id: task.id, version: task.version };
  const unreverted = devTaskUnreverted(task);
  const items = devTaskWaitItems(task, drafts).filter((item) => WAIT_KINDS.has(item.kind));
  const over = devTaskBudgetExceeded(task);
  const openForm = () => { setFormError(null); setForm({ calls: task.budget.maxCalls === null ? "" : String(task.budget.maxCalls), cost: task.budget.maxCost === null ? "" : String(task.budget.maxCost) }); };
  const saveBudget = () => {
    if (!form) return;
    const parsed = devTaskParseBudget(form.calls, form.cost);
    if (parsed.error !== undefined) { setFormError(parsed.error); return; }
    setFormError(null);
    control({ action: "budget", ...base, budget: parsed.budget }, () => setForm(null));
  };
  /** The card's "加预算": used + extra calls, keeping the cost limit. */
  const addBudget = () => {
    const budget = devTaskBudgetRaise(task, extra);
    if (!budget) { setFormError("请输入要增加的调用次数（正整数）"); return; }
    setFormError(null);
    control({ action: "budget", ...base, budget }, () => setExtra(""));
  };
  const cancel = () => control({ action: "cancel", ...base }, (data) => {
    setConfirming(null);
    recordTaskResult(task.id, devTaskCancelText((data as CancelResponse).jobs));
  });
  const revert = () => control({ action: "revert", ...base, confirm: true }, (data) => {
    setConfirming(null);
    const result = data as RevertResponse;
    setStopped(result.stopped ?? null);
    recordTaskResult(task.id, result.stopped ? `撤回在 ${result.stopped.specId || shortSha(result.stopped.sha)} 停下：${result.stopped.message}` : `已撤回 ${result.reverted.length} 个子 Spec 的提交，未推送。`);
  });
  const resumeTitle = task.paused?.reason === "budget" ? "加预算后任务自动继续" : task.paused?.reason === "revision" ? "确认或放弃修订草稿后任务继续" : undefined;

  return <section className={styles.section} aria-label="任务控制">
    <h3>任务控制</h3>
    {task.paused && <p className={styles.warning}>{PAUSE_TEXT[task.paused.reason]}</p>}
    {devTaskWakeStatusText(task) && <p className={styles.dim} role="status" data-wake={task.wakeStatus?.state}>{devTaskWakeStatusText(task)}</p>}
    {!controls.open && <p className={styles.dim}>{task.status === "cancelled" ? "任务已取消，只读；worktree 和分支保留。" : task.status === "reverted" ? "任务已整体撤回，只读。" : "任务已完成。"}</p>}
    {items.map((item) => <div key={item.key} className={styles.conflict} role="status">
      <span>⚠ 等你处理：{item.text}</span>
      {item.kind === "revision" && item.draftId && <button type="button" className={styles.primary} disabled={busy} onClick={() => onOpenDraft(item.draftId!)}>打开修订草稿</button>}
      {item.kind === "revision-gone" && <button type="button" className={styles.primary} disabled={busy} onClick={() => control({ action: "resume", ...base })}>继续</button>}
      {item.kind === "budget" && <div className={styles.actions}>
        {over.calls && <>
          <input className={styles.numberInput} type="number" inputMode="numeric" min={1} step={1} placeholder="次数" aria-label="增加的调用次数" value={extra} disabled={busy}
            onChange={(event) => setExtra(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") addBudget(); }} />
          <button type="button" className={styles.primary} disabled={busy || !extra.trim()} onClick={addBudget}>加预算</button>
        </>}
      </div>}
      {(item.kind === "dropped-merged" || item.kind === "partial-revert") && <button type="button" className={styles.primary} disabled={busy || !controls.canRevert} onClick={() => setConfirming("revert")}>{item.kind === "partial-revert" ? "继续撤回" : "整体撤回"}</button>}
    </div>)}
    <div className={styles.actions}>
      <label className={styles.inline} title="打开后：方案评审完自动确认、单向门通过审查后自动通过、做完自动完成，你不用再点任何东西。预算用完、受阻、冲突、审查未通过仍会停下等你，永远不会 push。单向门是不可逆的改动，打开前请确认。">
        <input type="checkbox" role="switch" checked={task.autonomy === "hands-off"} disabled={busy || DEV_TASK_ENDED.has(task.status)} aria-label="无人介入" onChange={(event) => control({ action: "task-autonomy", ...base, autonomy: event.target.checked ? "hands-off" : "manual" })} />无人介入
      </label>
      <label className={styles.inline} title="开启时，子 Agent 结束或你在卡片上操作后会自动唤醒主聊天继续推进">
        <input type="checkbox" role="switch" checked={task.autoAdvance} disabled={busy || !controls.canToggleAdvance} onChange={(event) => control({ action: "auto-advance", ...base, value: event.target.checked })} />自动推进
      </label>
      {task.paused
        ? <button type="button" disabled={busy || !controls.canResume} title={resumeTitle} onClick={() => control({ action: "resume", ...base })}>继续</button>
        : <button type="button" disabled={busy || !controls.canPause} onClick={() => control({ action: "pause", ...base })}>暂停</button>}
      <button type="button" disabled={busy || !controls.canRevise} title={controls.canRevise ? "新建修订草稿；修订确认或放弃前任务暂停" : undefined} onClick={onRevise}>改需求</button>
      <button type="button" className={styles.danger} disabled={busy || !controls.canCancel} onClick={() => setConfirming("cancel")}>取消任务</button>
      <button type="button" className={styles.danger} disabled={busy || !controls.canRevert} title={controls.canRevert ? undefined : "没有可撤回的合并提交、没有锁定的目标分支，或有子 Spec 正在准备或合并"} onClick={() => setConfirming("revert")}>整体撤回</button>
    </div>
    {items.some((item) => item.kind === "budget") && formError && !form && <p className={styles.error} role="alert">{formError}</p>}
    {confirming === "cancel" && <div className={styles.conflict} role="group" aria-labelledby={`${confirmId}-cancel`} data-testid="dev-task-tab-confirm-cancel" data-task-id={task.id}>
      <span id={`${confirmId}-cancel`}>取消任务？运行中的子 Agent 会被停止，任务变为只读，不能恢复；worktree 和分支保留。</span>
      <div className={styles.actions}>
        <button type="button" className={styles.danger} disabled={busy || !controls.canCancel} onClick={cancel}>确认取消</button>
        <button type="button" disabled={busy} onClick={() => setConfirming(null)}>不取消</button>
      </div>
    </div>}
    {confirming === "revert" && <div className={styles.conflict} role="group" aria-labelledby={`${confirmId}-revert`} data-testid="dev-task-tab-confirm-revert" data-task-id={task.id}>
      <span id={`${confirmId}-revert`}>整体撤回是单向操作，不能撤销：按合并逆序，对每个已合并子 Spec 的提交执行 <code>git revert --no-edit</code>（{unreverted.map((spec) => `${spec.id} ${shortSha(spec.merge!.commitSha)}`).join("、") || "无"}）。
        目标分支 {task.targetBranch ? <code>{task.targetBranch}</code> : "（未锁定）"} 需要已检出且干净；遇到冲突会中止并停下，报告已撤回和未撤回的提交。不会推送。</span>
      <div className={styles.actions}>
        <button type="button" className={styles.danger} disabled={busy || !controls.canRevert} onClick={revert}>确认整体撤回</button>
        <button type="button" disabled={busy} onClick={() => setConfirming(null)}>不撤回</button>
      </div>
    </div>}
    {outcome && <div className={styles.notice} role="status"><span>{outcome}</span><button type="button" className={styles.link} onClick={() => { clearTaskResult(task.id); setStopped(null); }}>关闭</button></div>}

    <h4>预算</h4>
    <p>{devTaskBudgetText(task)}</p>
    {task.usageWarning && <p className={styles.warning}>{task.usageWarning}</p>}
    <details className={styles.details}><summary>按角色</summary>
      <ul className={styles.plainList}>{DEV_TASK_USAGE_ROLES.map((role) => {
        const used = task.usage.byRole?.[role] ?? { calls: 0, cost: 0 };
        return <li key={role}>{USAGE_ROLE_LABELS[role]}：{used.calls} 次{used.cost > 0 ? ` · ${devTaskFormatCost(used.cost)}` : ""}</li>;
      })}</ul>
    </details>
    {!form ? controls.open && <div className={styles.actions}><button type="button" disabled={busy} onClick={openForm}>调整预算</button></div>
      : <div className={styles.card}>
        <label className={styles.field}>调用次数上限（已用 {task.usage.calls} 次；留空为不限）<input className={styles.input} inputMode="numeric" value={form.calls} disabled={busy} onChange={(event) => { const calls = event.target.value; setForm((current) => current && { ...current, calls }); }} /></label>
        <label className={styles.field}>费用上限（美元，已用 {devTaskFormatCost(task.usage.cost)}；留空为不限）<input className={styles.input} inputMode="decimal" value={form.cost} disabled={busy} onChange={(event) => { const cost = event.target.value; setForm((current) => current && { ...current, cost }); }} /></label>
        {formError && <p className={styles.error} role="alert">{formError}</p>}
        <div className={styles.actions}>
          <button type="button" className={styles.primary} disabled={busy} onClick={saveBudget}>保存预算</button>
          <button type="button" disabled={busy} onClick={() => { setForm(null); setFormError(null); }}>取消</button>
        </div>
      </div>}

    {(task.revert || stopped) && <>
      <h4>撤回结果</h4>
      {task.revert && <ul className={styles.plainList} aria-label="撤回记录">{task.revert.commits.map((item) => <li key={item.specId}>
        {item.specId} · <code>{shortSha(item.sha)}</code>：{item.revertSha ? <>已撤回（<code>{shortSha(item.revertSha)}</code>）</> : item.empty ? "合并没有提交，无需撤回" : "未撤回"}
      </li>)}</ul>}
      {task.revert && <p className={styles.dim}>{task.revert.partial ? "部分撤回：还有已合并的提交没有撤回。" : "全部已撤回。"} · {time(task.revert.at)} · 未推送</p>}
      {stopped && <div className={styles.conflict} role="status">
        <span>停在 {stopped.specId || shortSha(stopped.sha)}（<code>{shortSha(stopped.sha)}</code>）：{stopped.message}{stopped.files.length ? "；冲突文件：" : ""}</span>
        {stopped.files.length > 0 && <ul className={styles.plainList}>{stopped.files.map((file) => <li key={file}><code>{file}</code></li>)}</ul>}
      </div>}
    </>}
  </section>;
}

function TaskV2Details({ cwd, task, drafts, focusSpec, focusSection, busy, write, control, setChecksDirty, onComplete, onOpenSummary, onContinue, onContinueSpec }: {
  cwd: string; task: TaskV2Record; drafts?: DraftRecord[]; focusSpec?: string; focusSection?: DevTasksSection; busy: boolean; write: Write; control: Control; setChecksDirty(dirty: boolean): void;
  onComplete(): void; onOpenSummary(): void; onContinue(): void; onContinueSpec(spec: TaskSpec): void;
}) {
  const stage = stageOf(task);
  const complete = devTaskCompleteState(task);
  return <>
    <DevTaskRunState task={task} drafts={drafts} busy={busy} onNudge={() => control({ action: "wake", id: task.id, version: task.version })} />
    <p className={styles.dim}>{[stage ? `阶段：${DEV_TASK_STAGE_LABELS[stage]}` : null, `规模：${SIZE_LABELS[task.size] ?? task.size}`, task.targetBranch ? `目标分支：${task.targetBranch}` : "实施：主 Agent 在主工作区完成（没有子 Agent）"].filter(Boolean).join(" · ")}</p>
    <ul className={styles.plainList} aria-label="角色">{roleText(task.roles).map((line) => <li key={line}>{line}</li>)}</ul>
    {complete.enabled && <p className={styles.dim}>{task.finalReview
      ? "所有子 Spec 已合并，整体审查已通过（或已由你接受），等你确认完成；服务器会核对目标分支仍停在审查时的提交。"
      : "所有子 Spec 已完成、验收项全部通过，等你确认完成。"}</p>}
    {!DEV_TASK_ENDED.has(task.status) && <div className={styles.actions} data-testid="dev-task-tab-complete" data-task-id={task.id}>
      {complete.show && <button type="button" className={styles.primary} disabled={busy || !complete.enabled} onClick={onComplete}>确认完成</button>}
      <button type="button" className={complete.enabled ? undefined : styles.primary} disabled={busy} onClick={onContinue}>在 Pi 中继续</button>
    </div>}
    {complete.show && complete.reason && <p className={styles.warning} data-testid="dev-task-tab-complete-reason">{complete.reason}</p>}
    {task.targetBranch && <ChecksSection key={`checks:${task.id}`} task={task} busy={busy} write={write} setDirty={setChecksDirty} />}
    <DoorHelp />
    {task.specs.map((spec, index) => <SpecCard key={spec.id} cwd={cwd} task={task} spec={spec} index={index} focused={focusSpec === spec.id} busy={busy} write={write} onContinue={onContinueSpec} />)}
    {task.finalReview && <FinalReviewSection key={`final-review:${task.id}`} cwd={cwd} task={task} focused={focusSection === "final-review"} busy={busy} control={control} />}
    <RulingsSection task={task} busy={busy} onOpenSummary={onOpenSummary} />
    {task.decisions.length > 0 && <details className={styles.details}><summary>决策记录（{task.decisions.length}）</summary><ul className={styles.plainList}>{task.decisions.map((item, index) => <li key={`${item.at}:${index}`}>{new Date(item.at).toLocaleString()} · {devTaskDecisionLabel(item)}{item.specId ? ` · ${item.specId}` : ""}：{item.detail}</li>)}</ul></details>}
  </>;
}

/**
 * The whole-task final review: every recorded round (issues read on click through ?finalReview=<n>),
 * the running job, and the user's 按现状接受 escape while the review blocks the task.
 */
function FinalReviewSection({ cwd, task, focused, busy, control }: { cwd: string; task: TaskV2Record; focused: boolean; busy: boolean; control: Control }) {
  const review = task.finalReview!;
  const status = devTaskFinalReviewStatus(task);
  const acceptMode = devTaskAcceptMode(task);
  const cycle = new Set(devTaskFinalCycle(task).map((item) => item.round));
  const ref = useRef<HTMLElement>(null);
  const formId = useId();
  useEffect(() => { if (focused) ref.current?.scrollIntoView?.({ block: "start" }); }, [focused]);
  const base = `${listUrl(cwd)}&id=${encodeURIComponent(task.id)}`;
  const rounds = [...review.rounds].reverse();
  const roundTitle = (item: TaskFinalReviewRound) => `第 ${item.round} 轮 · ${devTaskFinalVerdictLabel(item.verdict)} · 审查提交 ${shortSha(item.reviewedHead)} · ${time(item.at)}${cycle.has(item.round) ? "" : " · 之前的周期"}`;
  return <section ref={ref} className={styles.section} aria-label="整体审查" data-testid="dev-task-final-review" data-task-id={task.id} data-focused={focused ? "true" : undefined}>
    <h3>整体审查</h3>
    <p className={styles.specStatus}>
      {status ? <><ProductStatusDot status={status.status} size={7} title={status.label} /><strong>{status.label}</strong>{status.round && <span className={styles.dim}>{status.round}</span>}</>
        : <span className={styles.dim}>所有子 Spec 合并后由主 Agent 发起整体审查。</span>}
    </p>
    {review.job?.status === "running" && <p className={styles.dim} role="status">整体审查子 Agent {review.job.jobId} 正在审查目标分支提交 {review.job.headSha ? shortSha(review.job.headSha) : ""}（{time(review.job.startedAt)} 开始）。</p>}
    {review.fixSpecId && <p className={styles.dim}>本周期的修复子 Spec：{review.fixSpecId}</p>}
    {review.acceptedBy === "user" && review.acceptedHead && <p className={styles.dim}>你已按现状接受整体审查结果（目标提交 <code>{shortSha(review.acceptedHead)}</code>）；之后不再整体审查。目标分支有了新提交时，需要重新接受才能确认完成。</p>}
    {acceptMode && <AcceptFinalReview key={`${task.id}:${acceptMode}:${review.blockedReason ?? review.acceptedHead}`} task={task} mode={acceptMode} formId={formId} busy={busy} control={control} />}
    {rounds.length ? rounds.map((item) => <IssueList key={item.round} title={roundTitle(item)} record={item} query={`finalReview=${item.round}`} base={base} />)
      : <p className={styles.dim}>还没有整体审查记录。</p>}
  </section>;
}

/**
 * 按现状接受 (blocked) or 重新接受 (an earlier acceptance, invalidated by a later target commit): a reason
 * (1–500) and an explicit second confirmation, recorded as the user's decision. Same PATCH either way.
 */
function AcceptFinalReview({ task, mode, formId, busy, control }: { task: TaskV2Record; mode: "accept" | "reaccept"; formId: string; busy: boolean; control: Control }) {
  const action = mode === "accept" ? "按现状接受" : "重新接受";
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reasonError = devTaskAcceptReasonError(reason);
  const submit = () => {
    if (reasonError) { setError(reasonError); return; }
    if (!confirmed) { setError("请先勾选确认"); return; }
    setError(null);
    control({ action: "accept-final-review", id: task.id, version: task.version, reason, confirm: true }, () => {
      setOpen(false); setReason(""); setConfirmed(false);
      recordTaskResult(task.id, `已${action}整体审查结果（绑定目标分支当前的提交），作为你的决定记录在任务中；现在可以确认完成。`);
    });
  };
  return <div className={styles.conflict} role="group" aria-labelledby={`${formId}-accept`} data-testid="dev-task-accept-final-review" data-task-id={task.id} data-mode={mode}>
    <span id={`${formId}-accept`}>{mode === "accept"
      ? <>整体审查未通过，任务受阻：{task.finalReview?.blockedReason}。可以修订需求，或按现状接受审查结果。</>
      : <>如果确认完成被拒绝（目标分支在你接受之后有了新提交），可以按目标分支当前的提交重新接受。</>}</span>
    {!open ? <div className={styles.actions}><button type="button" disabled={busy} onClick={() => setOpen(true)}>{action}…</button></div>
      : <div className={styles.rejectForm}>
        <label className={styles.field}>接受原因（必填，最多 {DEV_TASK_ACCEPT_REASON_LIMIT} 字）
          <textarea rows={3} maxLength={DEV_TASK_ACCEPT_REASON_LIMIT} value={reason} data-unsaved={reason !== "" || undefined} disabled={busy} onChange={(event) => setReason(event.target.value)} />
        </label>
        <label className={styles.check}>
          <input type="checkbox" checked={confirmed} disabled={busy} onChange={(event) => setConfirmed(event.target.checked)} />
          <span>我确认：{action}后，即使整体审查者反对，任务也可以确认完成；这会作为我的决定记录在任务中，并绑定目标分支当前的提交（之后有新提交需要重新接受）。</span>
        </label>
        {error && <p className={styles.error} role="alert">{error}</p>}
        <div className={styles.actions}>
          <button type="button" className={styles.danger} disabled={busy || Boolean(reasonError) || !confirmed} onClick={submit}>{action}</button>
          <button type="button" disabled={busy} onClick={() => { setOpen(false); setReason(""); setConfirmed(false); setError(null); }}>取消</button>
        </div>
      </div>}
  </div>;
}

/** The main agent's rulings (read-only plain text) and whether summary.md was written. */
function RulingsSection({ task, busy, onOpenSummary }: { task: TaskV2Record; busy: boolean; onOpenSummary(): void }) {
  const rulings = task.rulings ?? [];
  const warning = devTaskRulingsWarningText(task);
  if (!rulings.length && !warning && !task.finalReview) return null;
  return <section className={styles.section} aria-label="主 Agent 裁定清单" data-testid="dev-task-rulings" data-task-id={task.id}>
    <h3>主 Agent 裁定清单（{rulings.length}）</h3>
    <p className={styles.dim}>主 Agent 在实施中自行做出的取舍，只能阅读；你在确认方案时的裁决见决策记录中的“你的裁决”。</p>
    {warning && <p className={styles.warning} role="note">{warning}</p>}
    {rulings.length ? <ol className={styles.plainList}>{rulings.map((item) => <li key={item.id} className={styles.ruling}>
      <strong>{item.decision}</strong>
      <span>理由：{item.reason}</span>
      <span>代价：{item.cost}</span>
      <small className={styles.dim}>{time(item.at)}{item.specId ? ` · ${item.specId}` : ""}</small>
    </li>)}</ol> : !warning && <p className={styles.dim}>主 Agent 还没有记录裁定。</p>}
    <div className={styles.actions}>
      <span data-summary-written={task.summaryWritten ? "true" : "false"}>{devTaskSummaryText(task)}</span>
      <button type="button" className={styles.link} disabled={busy} onClick={onOpenSummary}>查看 summary.md</button>
    </div>
  </section>;
}

// Specs the user handles from the tab: "继续" puts a spec-specific prompt in the task's main chat.
const HANDLE_STATUSES: ReadonlySet<TaskSpec["status"]> = new Set(["blocked", "conflict", "interrupted", "review_failed", "rejected"]);
const PHASE_LABELS: Record<TaskSpecJobPhase, string> = { tests: "写测试", implement: "实施", fix: "修复", merge_target: "合入目标分支", test_review: "测试审查", code_review: "代码审查", final_review: "整体审查" };
const JOB_STATUS_LABELS: Record<TaskSpecJob["status"], string> = { running: "运行中", completed: "已完成", failed: "失败", cancelled: "已取消", timed_out: "超时", interrupted: "已中断" };
const REJECT_LIMIT = 500;
const time = (value: string | undefined) => value ? new Date(value).toLocaleString() : "";
const shortSha = (sha: string) => sha.slice(0, 10);
const baseName = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path;
/** Where an interrupted spec stopped: its status label, or the merge_target phase (not a status). */
const interruptedLabel = (from: NonNullable<TaskSpec["interruptedFrom"]>) => from === "merge_target" ? PHASE_LABELS.merge_target : DEV_TASK_SPEC_STATUS_LABELS[from] ?? from;

function SpecCard({ cwd, task, spec, index, focused, busy, write, onContinue }: {
  cwd: string; task: TaskV2Record; spec: TaskSpec; index: number; focused: boolean; busy: boolean; write: Write; onContinue(spec: TaskSpec): void;
}) {
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [approved, setApproved] = useState(false);
  const [open, setOpen] = useState(focused);
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!focused) return;
    setOpen(true);
    ref.current?.scrollIntoView?.({ block: "nearest" });
  }, [focused]);
  const steps = spec.steps.filter((item) => item.status === "completed").length;
  const checks = spec.checklist.filter((item) => item.done).length;
  const axes = devTaskReviewAxes(spec);
  const label = devTaskSpecStatusLabel(spec);
  const kindBadge = devTaskSpecKindBadge(spec);
  const dependency = devTaskSpecDependencyText(spec);
  const pipelineRecords = Boolean(task.targetBranch) || Boolean(spec.jobs?.length);
  // Stopped after unusable review outputs: only the user's rejection lets the pipeline go on.
  const unusableBlock = spec.status === "blocked" && spec.blockedBy === "unusable_reviews";
  const reject = () => {
    const text = reason.trim();
    if (!text) return;
    write({ action: "spec-reject", id: task.id, version: task.version, specId: spec.id, reason: text }, () => { setRejecting(false); setReason(""); });
  };
  return <section ref={ref} className={styles.card} aria-label={`子 Spec ${spec.title}`} data-focused={focused ? "true" : undefined}>
    <div className={styles.titleRow}><h4>{index + 1}. {spec.title}</h4>
      {kindBadge && <span className={styles.badge} data-kind={spec.kind} data-testid="dev-task-spec-kind" data-spec-id={spec.id}>{kindBadge}</span>}
      <label className={styles.inline}>门类<select aria-label={`${spec.title} 门类`} value={spec.door} disabled={busy || DEV_TASK_ENDED.has(task.status)} onChange={(event) => write({ action: "spec-door", id: task.id, version: task.version, specId: spec.id, door: event.target.value as DevTaskDoor })}><option value="one-way">单向门</option><option value="two-way">双向门</option></select></label>
    </div>
    <p className={styles.specStatus}>
      <ProductStatusDot status={devTaskSpecProductStatus(spec.status)} size={7} title={label} />
      <strong>{label}</strong>
      {spec.status === "interrupted" && spec.interruptedFrom && <span className={styles.dim}>中断于{interruptedLabel(spec.interruptedFrom)}</span>}
      <span className={styles.dim}>审查 {axes ?? "—"}</span>
      {spec.worktree && <code title={spec.worktree.path}>{baseName(spec.worktree.path)}</code>}
    </p>
    <p className={styles.dim}>步骤 {steps}/{spec.steps.length} · 验收 {checks}/{spec.checklist.length} · 门类由{spec.doorSetBy === "user" ? "你" : " AI "}设定{dependency ? ` · ${dependency}` : ""}</p>
    {spec.kind === "docs" && <p className={styles.dim}>文档子 Spec：只修改列出的文档{spec.files?.length ? `（${spec.files.map((file) => file.path).join("、")}）` : ""}，依据已合并的代码核对；没有测试关卡。</p>}
    {spec.blockedReason && <p className={styles.warning}>{spec.blockedReason}</p>}
    {(spec.status === "awaiting_approval" || unusableBlock) && <div className={styles.conflict} role="group" aria-label={unusableBlock ? `${spec.title} 审查受阻` : `${spec.title} 单向门审批`}>
      <span>{unusableBlock ? "审查子 Agent 多次没有给出可解析的结论，这个子 Spec 停下等你处理。如果审查本身没问题、只是没交结论：点“重新审查”，测试和代码保持不变。要改动的话再驳回：代码审查之后按你的理由修复，测试审查之后重写测试。" : "单向门：测试关卡与代码审查都已通过，等你审。通过后主聊天才能合并；驳回会让实施 Agent 按你的理由修复。"}</span>
      {!rejecting ? <div className={styles.actions}>
        {!unusableBlock && <button type="button" className={styles.primary} disabled={busy} onClick={() => write({ action: "spec-approve", id: task.id, version: task.version, specId: spec.id }, () => setApproved(true))}>通过</button>}
        {unusableBlock && <button type="button" className={styles.primary} disabled={busy} title="测试和代码保持不变，只让审查再来一次（审查子 Agent 现在通过工具提交结论）" onClick={() => write({ action: "spec-retry-review", id: task.id, version: task.version, specId: spec.id })}>重新审查</button>}
        <button type="button" className={styles.danger} disabled={busy} onClick={() => setRejecting(true)}>驳回</button>
      </div> : <div className={styles.rejectForm}>
        <label className={styles.field}>驳回原因（必填，最多 {REJECT_LIMIT} 字）<textarea rows={3} maxLength={REJECT_LIMIT} value={reason} data-unsaved={reason !== "" || undefined} disabled={busy} onChange={(event) => setReason(event.target.value)} /></label>
        <div className={styles.actions}>
          <button type="button" className={styles.danger} disabled={busy || !reason.trim()} onClick={reject}>确认驳回</button>
          <button type="button" disabled={busy} onClick={() => { setRejecting(false); setReason(""); }}>取消</button>
        </div>
      </div>}
    </div>}
    {approved && spec.status === "ready_to_merge" && <div className={styles.conflict} role="status">
      <span>已通过。接下来由主聊天合并这个子 Spec。</span>
      <button type="button" className={styles.primary} disabled={busy} onClick={() => onContinue(spec)}>继续</button>
    </div>}
    {HANDLE_STATUSES.has(spec.status) && <div className={styles.actions}>
      <button type="button" className={styles.primary} disabled={busy} onClick={() => onContinue(spec)}>继续</button>
      <span className={styles.dim}>把针对这个子 Spec 的接续提示放入主聊天输入框，不会自动发送。</span>
    </div>}
    {spec.steps.length > 0 && <details className={styles.details}><summary>步骤</summary><ul className={styles.plainList}>{spec.steps.map((item) => <li key={item.id}>{item.status === "completed" ? "✓" : item.status === "in_progress" ? "…" : "○"} {item.text}</li>)}</ul></details>}
    {spec.checklist.length > 0 && <details className={styles.details}><summary>验收</summary><ul className={styles.plainList}>{spec.checklist.map((item) => <li key={item.id}>{item.done ? "✓" : "○"} {item.text}</li>)}</ul></details>}
    {spec.testCases.length > 0 && <details className={styles.details}><summary>测试用例（{spec.testCases.length}）</summary><ul className={styles.plainList}>{spec.testCases.map((item) => <li key={item.id}><TestCaseText testCase={item} /></li>)}</ul></details>}
    {pipelineRecords && <details className={styles.details} open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>流水线详情</summary>
      {open && <PipelineDetail cwd={cwd} task={task} spec={spec} />}
    </details>}
  </section>;
}

type Artifact = { title: string; content: string; truncated: boolean };

/** Jobs, test gate, code reviews, check logs, diff packages and merge result of one spec. Logs and diffs load on click only. */
function PipelineDetail({ cwd, task, spec }: { cwd: string; task: TaskV2Record; spec: TaskSpec }) {
  const [artifact, setArtifact] = useState<Artifact | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [diffs, setDiffs] = useState<number[] | null>(null);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const base = `${listUrl(cwd)}&id=${encodeURIComponent(task.id)}&specId=${encodeURIComponent(spec.id)}`;
  const load = async <T,>(key: string, query: string, apply: (data: T) => void) => {
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    setLoading(key); setError(null);
    try {
      const data = await readJson<T>(`${base}&${query}`, request.signal);
      if (!request.signal.aborted) apply(data);
    } catch (cause) { if (!request.signal.aborted) setError(messageOf(cause, "无法读取")); }
    finally { if (controller.current === request) { controller.current = null; setLoading(null); } }
  };
  const show = (title: string, query: string) => {
    if (artifact?.title === title) { setArtifact(null); return; }
    void load<{ content: string; truncated: boolean }>(title, query, (data) => setArtifact({ title, content: data.content, truncated: data.truncated }));
  };
  // Only files directly in this spec's checks/ folder get a link (the API refuses anything else).
  const checksPrefix = `specs/${spec.id}/checks/`;
  const logLink = (file: string, label: string) => file.startsWith(checksPrefix) && !file.slice(checksPrefix.length).includes("/")
    ? <button type="button" className={styles.link} disabled={loading !== null} aria-pressed={artifact?.title === baseName(file)} onClick={() => show(baseName(file), `log=${encodeURIComponent(baseName(file))}`)}>{label}</button>
    : <code>{file}</code>;
  const jobs = spec.jobs ?? [];
  const reviews = spec.reviews ?? [];
  const checksLog = spec.checksLog ?? [];
  return <div className={styles.pipeline}>
    <h5>状态时间线</h5>
    {jobs.length ? <ol className={styles.plainList}>{jobs.map((job) => <li key={job.jobId}>
      {PHASE_LABELS[job.phase] ?? job.phase} · {job.role === "codeReviewer" ? "代码审查者" : "实施者"} · {JOB_STATUS_LABELS[job.status] ?? job.status}
      <small className={styles.dim}> {time(job.startedAt)}{job.endedAt ? ` – ${time(job.endedAt)}` : ""}</small>
    </li>)}</ol> : <p className={styles.dim}>还没有派发子 Agent。</p>}

    <h5>测试关卡</h5>
    {spec.testGate ? <p>
      红灯提交 <code>{shortSha(spec.testGate.redSha)}</code>（退出码 {spec.testGate.redExit}）· {logLink(spec.testGate.redLog, "红灯日志")} · 测试审查{spec.testGate.reviewPassed ? "已通过" : "未通过"}
    </p> : <p className={styles.dim}>还没有红灯验证。</p>}
    {spec.testReview && <IssueList title={`最近一次测试审查：${spec.testReview.passed ? "通过" : "未通过"} · ${time(spec.testReview.at)}`} record={spec.testReview} query="review=tests" base={base} />}
    {spec.green ? <p>绿灯提交 <code>{shortSha(spec.green.sha)}</code> · {logLink(spec.green.log, "绿灯日志")} · {time(spec.green.at)}</p>
      : spec.testGate?.reviewPassed ? <p className={styles.dim}>实现还没有通过绿灯验证（代码审查只审查通过绿灯的提交）。</p> : null}

    <h5>代码审查（{reviews.length} 轮{spec.fixRounds ? ` · 已修复 ${spec.fixRounds}/5 轮` : ""}）</h5>
    {reviews.length ? reviews.map((review) => <IssueList key={review.round} title={`第 ${review.round} 轮 · ${devTaskReviewAxes({ reviews: [review] })}${review.reviewedSha ? ` · 审查提交 ${shortSha(review.reviewedSha)}` : ""} · ${time(review.at)}`}
      record={review} query={`review=${review.round}`} base={base} />)
      : <p className={styles.dim}>还没有代码审查。</p>}

    <h5>检查日志</h5>
    {checksLog.length ? <ul className={styles.plainList}>{checksLog.map((entry, index) => <li key={`${entry.file}:${index}`}>
      {entry.kind} · {entry.exit === null ? "未正常结束" : `退出码 ${entry.exit}`} · {time(entry.at)} · {logLink(entry.file, baseName(entry.file))}
      {entry.restored?.length ? <small className={styles.dim}> · 已恢复检查改动的文件：{entry.restored.join("、")}</small> : null}
      {entry.modified?.length ? <small className={styles.dim}> · 检查改动了已跟踪文件（未恢复）：{entry.modified.join("、")}</small> : null}
    </li>)}</ul> : <p className={styles.dim}>还没有运行检查。</p>}

    <h5>Diff 包</h5>
    {diffs === null
      ? <div className={styles.actions}><button type="button" className={styles.link} disabled={loading !== null} onClick={() => void load<{ diffs: number[] }>("diffs", "artifacts=1", (data) => setDiffs(data.diffs))}>列出 diff 包</button></div>
      : diffs.length ? <div className={styles.actions}>{diffs.map((number) => {
        const title = `review-${number}.diff`;
        return <button type="button" key={number} className={styles.link} disabled={loading !== null} aria-pressed={artifact?.title === title} onClick={() => show(title, `diff=${number}`)}>{title}</button>;
      })}</div> : <p className={styles.dim}>还没有 diff 包。</p>}

    <h5>合并结果</h5>
    {spec.merge ? <p>已合并：<code>{shortSha(spec.merge.commitSha)}</code> · 保留引用 <code>{spec.merge.hiddenRef}</code> · {time(spec.merge.mergedAt)}{spec.merge.note ? ` · ${spec.merge.note}` : ""}</p>
      : <p className={styles.dim}>{spec.status === "conflict" ? "合并冲突：目标分支已回退，worktree 保留。" : "尚未合并。"}</p>}

    {loading && <p className={styles.dim} role="status">正在读取…</p>}
    {error && <p className={styles.error} role="alert">{error}</p>}
    {artifact && <div className={styles.artifact} aria-label={artifact.title}>
      <div className={styles.fileHeader}><code>{artifact.title}</code>{artifact.truncated && <span className={styles.dim}>只显示最后 64 KiB</span>}
        <button type="button" className={styles.link} onClick={() => setArtifact(null)}>关闭</button></div>
      <pre className={styles.log}>{artifact.content || "（空）"}</pre>
    </div>}
  </div>;
}

/**
 * One review's issues: inline on older records; otherwise only the per-severity counts are in the
 * task, and the full list is read from the review's file when the user asks for it.
 */
function IssueList({ title, record, query, base }: { title: string; record: TaskSpecIssueRecord; query: string; base: string }) {
  const [loaded, setLoaded] = useState<{ issues: TaskSpecReviewIssue[]; issuesTruncated?: number } | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const count = devTaskIssueCount(record);
  const issues = record.issues ?? loaded?.issues ?? null;
  const truncated = record.issues ? record.issuesTruncated : loaded?.issuesTruncated ?? record.issuesTruncated;
  const load = async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setState("loading"); setError(null);
    try {
      const data = await readJson<{ issues: TaskSpecReviewIssue[]; issuesTruncated?: number }>(`${base}&${query}`, controller.signal);
      if (!controller.signal.aborted) { setLoaded(data); setState("idle"); }
    } catch (cause) { if (!controller.signal.aborted) { setError(messageOf(cause, "无法读取审查问题")); setState("error"); } }
  };
  const counts = record.counts ? (["critical", "important", "minor"] as const).filter((key) => record.counts![key]).map((key) => `${SEVERITY_LABELS[key]} ${record.counts![key]}`).join(" · ") : "";
  return <div className={styles.issues}>
    <p>{title}{count ? ` · ${count} 个问题` : " · 没有问题"}{counts ? `（${counts}）` : ""}</p>
    {issues === null && count > 0 && <div className={styles.actions}>
      <button type="button" className={styles.link} disabled={state === "loading"} onClick={() => void load()}>{state === "loading" ? "正在读取…" : "查看问题"}</button>
    </div>}
    {error && <p className={styles.error} role="alert">{error}</p>}
    {issues && issues.length > 0 && <ul className={styles.plainList}>{issues.map((issue) => <li key={issue.id}>
      <span className={styles.tag} data-severity={issue.severity}>{SEVERITY_LABELS[issue.severity]}</span>
      {issue.specId && <span className={styles.dim} data-spec-id={issue.specId}>{issue.specId} · </span>}
      {issue.file && <code>{issue.file}{issue.line ? `:${issue.line}` : ""}</code>} {issue.text}
    </li>)}</ul>}
    {truncated ? <p className={styles.dim}>另有 {truncated} 个较轻的问题未记录。</p> : null}
  </div>;
}

const lines = (value: string) => value.split("\n").map((item) => item.trim()).filter(Boolean);
type ChecksForm = { install: string; baseline: string; test: string; postMerge: string; timeout: string; link: boolean };
const checksForm = (checks: PlanChecks | undefined): ChecksForm => ({
  install: checks?.install ?? "", baseline: (checks?.baseline ?? []).join("\n"), test: checks?.test ?? "",
  postMerge: (checks?.postMerge ?? []).join("\n"), timeout: checks?.timeoutSeconds ? String(checks.timeoutSeconds) : "",
  link: checks?.linkDependencies !== false,
});

/** The task's check commands: filled in by the user when missing (phase-1 tasks), or edited. */
function ChecksSection({ task, busy, write, setDirty }: { task: TaskV2Record; busy: boolean; write: Write; setDirty(dirty: boolean): void }) {
  const [form, setForm] = useState<ChecksForm | null>(null);
  const initial = checksForm(task.checks);
  const dirty = form !== null && JSON.stringify(form) !== JSON.stringify(initial);
  useEffect(() => { setDirty(dirty); }, [dirty, setDirty]);
  useEffect(() => () => setDirty(false), [setDirty]);
  const set = (key: keyof ChecksForm) => (event: { target: { value: string } }) => { const value = event.target.value; setForm((current) => current && { ...current, [key]: value }); };
  const save = () => {
    if (!form) return;
    const checks: PlanChecks = { baseline: lines(form.baseline), test: form.test.trim(), postMerge: lines(form.postMerge) };
    if (form.install.trim()) checks.install = form.install.trim();
    if (form.timeout.trim()) checks.timeoutSeconds = Number(form.timeout);
    if (!form.link) checks.linkDependencies = false;
    write({ action: "checks", id: task.id, version: task.version, checks }, () => setForm(null));
  };
  return <section className={styles.section} aria-label="检查命令">
    {!task.checks && !form && <div className={styles.conflict} role="status"><span>缺少检查命令：准备子 Spec 前需要补充。</span>
      {!DEV_TASK_ENDED.has(task.status) && <button type="button" className={styles.primary} disabled={busy} onClick={() => setForm(initial)}>填写检查命令</button>}</div>}
    {task.checks && !form && <>
      <PlanChecksView checks={task.checks} />
      {!DEV_TASK_ENDED.has(task.status) && <div className={styles.actions}><button type="button" disabled={busy} onClick={() => setForm(initial)}>编辑检查命令</button></div>}
    </>}
    {form && <div className={styles.card}>
      <h4>检查命令</h4>
      <label className={styles.field}>基线（每行一条，可留空）<textarea rows={2} value={form.baseline} disabled={busy} onChange={set("baseline")} /></label>
      <label className={styles.field}>测试（必填，可用 {"{files}"} 代表子 Spec 的测试文件）<input className={styles.input} value={form.test} disabled={busy} onChange={set("test")} /></label>
      <label className={styles.field}>合并后（每行一条，可留空）<textarea rows={2} value={form.postMerge} disabled={busy} onChange={set("postMerge")} /></label>
      <label className={styles.field}>安装依赖（可留空）<input className={styles.input} value={form.install} disabled={busy} onChange={set("install")} /></label>
      <label className={styles.field}>超时秒数（60–3600，留空为 15 分钟）<input className={styles.input} inputMode="numeric" value={form.timeout} disabled={busy} onChange={set("timeout")} /></label>
      <label className={styles.inline}><input type="checkbox" checked={form.link} disabled={busy} onChange={(event) => { const link = event.target.checked; setForm((current) => current && { ...current, link }); }} />lockfile 相同时链接主目录的 node_modules（Next.js 项目总是安装）</label>
      <div className={styles.actions}>
        <button type="button" className={styles.primary} disabled={busy || !form.test.trim()} onClick={save}>保存检查命令</button>
        <button type="button" disabled={busy} onClick={async () => { if (!dirty || await confirmAction("放弃检查命令的修改？")) setForm(null); }}>取消</button>
      </div>
    </div>}
  </section>;
}

function TaskV1Details({ task, busy, onPatch }: { task: DevelopmentTaskRecord; busy: boolean; onPatch(patch: Partial<DevelopmentTaskRecord>): void }) {
  const done = task.checklist.filter((item) => item.done).length;
  return <>
    <p className={styles.dim}>旧版任务记录（单一清单）。</p>
    <label className={styles.inline}>任务状态<select aria-label="任务状态" value={task.status} disabled={busy} onChange={(event) => onPatch({ status: event.target.value as DevTaskStatus })}>{STATUSES.map((status) => <option key={status} value={status}>{STATUS_LABELS[status]}</option>)}</select></label>
    {!!task.steps?.length && <section className={styles.section} aria-label="开发步骤">
      <h3>开发步骤 · {task.steps.filter((step) => step.status === "completed").length}/{task.steps.length}</h3>
      {task.steps.map((step) => <label key={step.id} className={styles.check}><select aria-label={`步骤：${step.text}`} value={step.status} disabled={busy} onChange={(event) => onPatch({ steps: task.steps!.map((item) => item.id === step.id ? { ...item, status: event.target.value as typeof step.status } : item) })}><option value="pending">待进行</option><option value="in_progress">进行中</option><option value="completed">已完成</option></select><span>{step.text}</span></label>)}
    </section>}
    <section className={styles.section} aria-label="验收">
      <h3>{task.checklist.length ? `验收进度 · ${done}/${task.checklist.length} 项通过` : "验收条件待 AI 整理"}</h3>
      {task.checklist.map((item) => <label key={item.id} className={styles.check}><input type="checkbox" checked={item.done} disabled={busy} onChange={(event) => onPatch({ checklist: task.checklist.map((entry) => entry.id === item.id ? { ...entry, done: event.target.checked } : entry) })} /><span>{item.text}</span></label>)}
      <p className={styles.dim}>勾选表示已有验证证据；Agent 结束不会自动通过验收。</p>
    </section>
    {task.nextAction && <p><strong>下一步：</strong>{task.nextAction}</p>}
  </>;
}

function Documents({ cwd, task, tick, runner, setDirty, readOnly = false, request = null }: {
  cwd: string; task: DevTaskRecord; tick: number; runner: Runner; setDirty(dirty: boolean): void; readOnly?: boolean;
  /** Show this document (e.g. 完结总结 from the rulings section); a new `seq` asks again. */
  request?: { name: DocumentName; seq: number } | null;
}) {
  const actions = useWorkspaceActions();
  const names = DOCUMENTS.filter((name) => name !== "plan-review" || task.schemaVersion === 2);
  const [name, setName] = useState<DocumentName>("requirements");
  const [file, setFile] = useState<DocumentFile | null>(null);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const controller = useRef<AbortController | null>(null);
  const alive = useRef(true);
  const section = useRef<HTMLElement>(null);
  const dirty = editing && file !== null && draft !== file.content;
  /** Shows `item`; false when the user kept unsaved edits of the current document. */
  const select = async (item: DocumentName): Promise<boolean> => {
    if (item === name) return true;
    if (dirty && !await confirmAction("放弃当前文档的未保存修改？")) return false;
    if (!alive.current) return false;
    controller.current?.abort(); controller.current = null;
    setName(item); setEditing(false); setFile(null); setError(null);
    return true;
  };
  const handledRequest = useRef<number | null>(null);
  useEffect(() => {
    if (!request || handledRequest.current === request.seq) return;
    handledRequest.current = request.seq;
    // A write in flight, or a declined discard, leaves the documents as they are.
    if (runner.busy) return;
    void select(request.name).then((shown) => { if (shown) section.current?.scrollIntoView?.({ block: "start" }); });
    // Only a new request (seq) selects; `select` changes every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; controller.current?.abort(); }; }, []);
  useEffect(() => { setDirty(dirty); }, [dirty, setDirty]);
  useEffect(() => () => setDirty(false), [setDirty]);

  const url = `${listUrl(cwd)}&id=${encodeURIComponent(task.id)}&document=${name}`;
  const load = useCallback(async () => {
    if (editing || controller.current) return;
    const request = new AbortController();
    controller.current = request;
    try {
      const data = await readJson<{ file: DocumentFile }>(url, request.signal);
      if (!alive.current || request.signal.aborted) return;
      setFile(data.file); setDraft(data.file.content); setError(null);
    } catch (cause) { if (alive.current && !request.signal.aborted) setError(messageOf(cause, "无法读取开发文档")); }
    finally { if (controller.current === request) controller.current = null; }
  }, [url, editing]);
  useEffect(() => {
    void load();
    return () => { controller.current?.abort(); controller.current = null; };
  }, [load]);
  useEffect(() => { if (tick) void load(); }, [tick, load]);

  /** Refresh the base version only; the draft stays as typed. */
  const readLatest = () => void runner.run(async () => {
    const data = await readJson<{ file: DocumentFile }>(url);
    if (alive.current) { setFile(data.file); setError(null); }
  });
  const save = () => {
    if (!file) return;
    void runner.run(async () => {
      try {
        const result = await patchJson<{ file: DocumentFile }>(cwd, { id: task.id, document: name, content: draft, version: file.version });
        if (!alive.current) return;
        setFile(result.file); setDraft(result.file.content); setEditing(false); setError(null);
        actions.refreshFiles();
      } catch (cause) { if (alive.current) setError(messageOf(cause)); }
    });
  };

  return <section ref={section} className={styles.section} aria-label="开发文档">
    <h3>文档</h3>
    <div className={styles.documentTabs} role="tablist" aria-label="开发文档">{names.map((item) => <button type="button" role="tab" key={item} aria-selected={item === name} disabled={runner.busy} onClick={() => select(item)}>{DOCUMENT_LABELS[item]}</button>)}</div>
    <div role="tabpanel" aria-label={DOCUMENT_LABELS[name]}>
      {error && <p className={styles.error} role="alert">{error}</p>}
      {!file && !error && <p className={styles.dim} role="status">正在读取文档…</p>}
      {file && <>
        <div className={styles.fileHeader}><code>{`dev-tasks/${task.id}/${name}.md`}</code><div className={styles.actions}>
          <button type="button" disabled={runner.busy || editing} onClick={() => actions.openFile(file.path)}><FileText size={13} />打开文件</button>
          {!editing && !readOnly && <button type="button" disabled={runner.busy} onClick={() => setEditing(true)}>编辑文档</button>}
        </div></div>
        {editing ? <>
          <textarea className={styles.editor} aria-label={`${DOCUMENT_LABELS[name]}正文`} value={draft} onChange={(event) => setDraft(event.target.value)} disabled={runner.busy} spellCheck={false} />
          <div className={styles.actions}>
            <button type="button" className={styles.primary} disabled={runner.busy || !dirty} onClick={save}>保存文档</button>
            <button type="button" disabled={runner.busy} onClick={readLatest}>读取最新版本（保留草稿）</button>
            <button type="button" disabled={runner.busy} onClick={async () => { if (!dirty || await confirmAction("放弃文档修改？")) { setEditing(false); setDraft(file.content); } }}>取消编辑</button>
          </div>
          <details className={styles.details}><summary>核对已读取的磁盘版本</summary><pre className={styles.pre}>{file.content}</pre></details>
        </> : <div className={styles.markdown}><MarkdownBody cwd={cwd}>{file.content || "*文档为空*"}</MarkdownBody></div>}
      </>}
    </div>
  </section>;
}
