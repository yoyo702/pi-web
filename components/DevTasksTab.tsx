"use client";

import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { workspaceService } from "@/lib/workspace-scope";
import { fetchJsonFor } from "@/lib/fetch-json";
import { taskDecisionText, taskStatusMessage } from "@/lib/task-status-message";
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { clearTaskResult, recordTaskResult, subscribeTaskResults, taskResult } from "@/lib/dev-tasks-last-result";
import { ArrowLeft, FileText, MessagesSquare, RefreshCw } from "lucide-react";
import { MarkdownBody } from "@/components/MarkdownBody";
import { DevTaskTitleEdit } from "@/components/DevTaskTitleEdit";
import { useWorkspaceActions } from "@/components/workspace/WorkspaceActions";
import { ProductStatusDot } from "@/components/ProductStatus";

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
const messageOf = (cause: unknown, fallback = "Request failed. Check your connection and try again.") => cause instanceof Error && cause.message ? taskStatusMessage(cause.message) : fallback;

const DRAFT_STATE_LABELS: Record<DraftState, string> = {
  aligning: "Aligning", planning: "Writing plan", reviewing: "Reviewing plan", awaiting_confirmation: "Awaiting confirmation", confirmed: "Confirmed", abandoned: "Discarded",
};
// v2 tasks may also be cancelled or reverted; the v1 status picker offers only the v1 statuses.
const STATUSES: DevTaskStatus[] = ["planned", "in_progress", "blocked", "review", "completed"];
const DOOR_LABELS: Record<DevTaskDoor, string> = { "one-way": "One-way", "two-way": "Two-way" };
const SIZE_LABELS = { small: "Small", full: "Full" } as const;
const SEVERITY_LABELS = { critical: "Critical", important: "Important", minor: "Minor" } as const;
const FILE_ACTION_LABELS = { create: "Create", modify: "Modify", test: "Test" } as const;
const DOCUMENTS = ["requirements", "plan-review", "research", "progress", "summary"] as const;
type DocumentName = typeof DOCUMENTS[number];
const DOCUMENT_LABELS: Record<DocumentName, string> = { requirements: "Requirements and acceptance", "plan-review": "Plan review", research: "Research and plan", progress: "Progress and verification", summary: "Summary" };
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
  if (!props.cwd) return <div className={styles.root}><p className={styles.empty}>Select a project first.</p></div>;
  return <DevTasks key={props.cwd} {...props} cwd={props.cwd} />;
}

function DevTasks({ tab, cwd, visible, onNavigate, onInsertPiDraft, onDirtyChange }: Props & { cwd: string }) {
  const scope = useWorkspaceScope();
  const { readJson, patchJson } = devTasksTabFor(scope);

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
    } catch (cause) { if (alive.current && !request.signal.aborted && current === seq.current) setReadError(messageOf(cause, "Could not load tasks")); }
    finally { if (controller.current === request) controller.current = null; }
  }, [cwd, readJson]);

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
    if (busy || (dirty && !await confirmAction("Discard unsaved changes?"))) return;
    // A write may have started while the dialog was open.
    if (mutating.current) return;
    go(target);
  };
  const insertPi = async (prompt: string, success: string, sessionId?: string) => {
    const failure = await onInsertPiDraft(prompt, sessionId);
    if (alive.current) setNotice(failure ?? success);
  };
  const plan = async () => {
    if (busy || (dirty && !await confirmAction("Discard unsaved changes?"))) return;
    void run(async () => {
      await patchJson(cwd, { action: "setup" });
      actions.refreshFiles();
      await insertPi(devTaskPlanningPrompt(), "The planning prompt is ready in the Pi composer. Review and send it when ready.");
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
      {selected && <button type="button" className={styles.iconButton} onClick={() => navigate({})} disabled={busy} aria-label="Back to tasks" title="Back to tasks"><ArrowLeft size={15} /></button>}
      <strong className={styles.headerTitle}>Tasks</strong>
      <button type="button" className={styles.iconButton} onClick={() => void refresh()} disabled={busy} aria-label="Refresh tasks" title="Refresh tasks"><RefreshCw size={14} /></button>
      <button type="button" onClick={plan} disabled={busy}><MessagesSquare size={14} />Plan in chat</button>
    </header>
    {(error || readError) && <div className={styles.error} role="alert">{error || readError}</div>}
    {notice && <div className={styles.notice} role="status"><span>{notice}</span><button type="button" className={styles.link} onClick={() => setNotice(null)}>Close</button></div>}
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
            if (woken) void insertPi("", "Plan confirmed and task created. Implementation starts automatically in the main chat.", created.mainSession.id);
            else void insertPi(devTaskContinuePrompt(created), "Plan confirmed. Auto-advance is off or the task is paused. Send the prompt in the main Pi chat to continue.", created.mainSession.id);
            return;
          }
          const summary = revisionText(revision);
          if (woken) setNotice(`Revision confirmed. ${summary}. The main chat will resume automatically.`);
          else void insertPi(devTaskContinuePrompt(created), `Revision confirmed. ${summary}. Send the prompt in the main Pi chat to continue.`, created.mainSession.id);
        }} />}
      {tab.taskId && (task
        ? <TaskView key={task.id} cwd={cwd} task={task} drafts={list?.drafts} focusSpec={tab.specId} focusSection={tab.section} tick={tick} runner={runner} setDirty={setDirty}
          onOpenDraft={(draftId) => navigate({ draftId })}
          onRevised={(record, draftId) => {
            go({ draftId });
            void insertPi(devTaskRevisionPrompt(record, draftId), "Revision draft created. The task is paused. Add your changes to the prompt in the main Pi chat and send it.", record.mainSession.id);
          }}
          onContinue={(record) => void insertPi(devTaskContinuePrompt(record), "The continuation prompt is ready to send in the main Pi chat.", record.mainSession.id)}
          onContinueSpec={(record, spec) => void insertPi(devTaskSpecPrompt(record, spec), `Spec ${spec.id} has a prompt ready to send in the main Pi chat.`, record.mainSession.id)} />
        : listCurrent ? <div className={styles.empty}><p>Task moved or deleted.</p><button type="button" onClick={() => navigate({})}>Back to tasks</button></div>
        : !readError && <p className={styles.dim} role="status">Loading tasks…</p>)}
    </div>
    <footer className={styles.footer}><code>{list?.directory ?? `${cwd}/dev-tasks`}</code><span>Local records · Not synced through Git</span></footer>
  </div>;
}

type RevisionResult = { kept: string[]; changed: string[]; added: string[]; dropped: string[]; droppedMerged: string[] };
const revisionText = (revision: RevisionResult) => [
  revision.kept.length ? `Keep ${revision.kept.join(", ")}` : null, revision.changed.length ? `Restart ${revision.changed.join(", ")}` : null,
  revision.added.length ? `Added ${revision.added.join(", ")}` : null, revision.dropped.length ? `Removed ${revision.dropped.join(", ")}` : null,
  revision.droppedMerged.length ? `Removed after merge ${revision.droppedMerged.join(", ")} (revert from the task)` : null,
].filter(Boolean).join(". ") || "No spec changes";
/** The task a revision draft revises, when it is in the list. */
function revisionTaskOf(tasks: DevTaskRecord[] | null, draft: DraftRecord): TaskV2Record | null {
  if (!tasks || !draft.revisionOf) return null;
  const task = tasks.find((item) => item.id === draft.revisionOf);
  return task?.schemaVersion === 2 ? task : null;
}

function TaskList({ cwd, list, loading, onOpen, onChanged }: { cwd: string; list: DevTaskList | null; loading: boolean; onOpen(target: Target): void; onChanged(): Promise<void> | void }) {
  const scope = useWorkspaceScope();
  const { patchJson } = devTasksTabFor(scope);

  const [message, setMessage] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  if (loading) return <p className={styles.dim} role="status">Loading tasks…</p>;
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
    try { await work(); } catch (cause) { setMessage(messageOf(cause, "Action failed")); }
    finally { setWorking(false); await onChanged(); }
  };
  const archive = (tasks: TaskV2Record[], value: boolean) => run(async () => {
    for (const task of tasks) await patchJson(cwd, { action: "archive-task", id: task.id, version: task.version, archived: value });
  });
  const remove = async (task: TaskV2Record) => {
    if (!await confirmAction(`Permanently delete “${task.title}”? The task directory, including plans, reviews and summaries, will be deleted. This cannot be undone.`)) return;
    void run(async () => { await patchJson(cwd, { action: "delete-task", id: task.id, version: task.version }); });
  };
  return <>
    <section className={styles.section} aria-label="Task list">
      <h3>Tasks</h3>
      {!drafts.length && !list.tasks.length && <p className={styles.dim}>Tasks appear here once you agree on requirements and confirm a plan in the main Pi chat.</p>}
      {drafts.map((draft) => <button type="button" key={draft.id} className={styles.row} onClick={() => onOpen({ draftId: draft.id })}>
        <strong>{draft.title}</strong>
        <span data-attention={draft.state === "awaiting_confirmation" ? "true" : undefined}>{draft.revisionOf ? "Revision · " : ""}Planning · {DRAFT_STATE_LABELS[draft.state]}</span>
        <DevTaskStageStrip record={draft} />
      </button>)}
      {visible.map((task) => <div key={task.id} className={styles.rowWrap}>
        <button type="button" className={styles.row} onClick={() => onOpen({ taskId: task.id })}>
          <strong>{task.title}</strong><span>{taskSummary(task)}</span>
          {task.schemaVersion === 2 && <DevTaskStageStrip record={task} />}
        </button>
        {archivable(task) && <button type="button" className={styles.rowAction} disabled={working} aria-label={`Archive task ${task.title}`} title="Hide from the list. Restore from Archived." onClick={() => void archive([task], true)}>Archive</button>}
      </div>)}
      {finished.length > 1 && <button type="button" className={styles.linkAction} disabled={working} onClick={() => void archive(finished, true)}>Archive all finished tasks ({finished.length})</button>}
      {message && <p className={styles.warning} role="alert">{message}</p>}
    </section>
    {archived.length > 0 && <details className={styles.section} aria-label="Archived tasks">
      <summary>Archived ({archived.length})</summary>
      {archived.map((task) => <div key={task.id} className={styles.rowWrap}>
        <button type="button" className={styles.row} onClick={() => onOpen({ taskId: task.id })}>
          <strong>{task.title}</strong><span>{taskSummary(task)}</span>
        </button>
        <span className={styles.rowActions}>
          <button type="button" className={styles.rowAction} disabled={working} aria-label={`Restore task ${task.title}`} onClick={() => void archive([task], false)}>Restore</button>
          <button type="button" className={styles.rowAction} data-danger="true" disabled={working} aria-label={`Delete task ${task.title}`} onClick={() => remove(task)}>Delete</button>
        </span>
      </div>)}
    </details>}
    {list.warnings.map((warning) => <p key={warning} className={styles.warning}>{warning}</p>)}
  </>;
}

/** The flow steps of a draft or task with the current one marked, as small inline labels. */
function DevTaskStageStrip({ record }: { record: DraftRecord | TaskV2Record }) {
  return <span className={styles.stageStrip} role="list" aria-label="Workflow">
    {devTaskFlowNodes(record).map((node) => <span key={node.id} role="listitem" data-state={node.state} aria-current={node.state === "now" ? "step" : undefined}>{node.label}</span>)}
  </span>;
}

function taskSummary(task: DevTaskRecord): string {
  if (task.schemaVersion === 2) {
    const stage = stageOf(task);
    const done = task.specs.filter((spec) => spec.status === "completed" || spec.status === "merged").length;
    const waiting = task.specs.filter((spec) => spec.status === "awaiting_approval").length;
    const final = DEV_TASK_ENDED.has(task.status) ? null : devTaskFinalReviewStatus(task);
    return [STATUS_LABELS[task.status], stage ? DEV_TASK_STAGE_LABELS[stage] : null, devTaskPauseMarker(task), `Spec ${done}/${task.specs.length}`, waiting ? `Awaiting review ${waiting}` : null,
      final ? `Final review · ${final.label}` : null].filter(Boolean).join(" · ");
  }
  const done = task.checklist.filter((item) => item.done).length;
  return `${STATUS_LABELS[task.status]} · ${task.checklist.length ? `${done}/${task.checklist.length} passed` : "Awaiting AI review"} · Legacy task${task.legacy ? " · Read only" : ""}`;
}

// ---- Drafts ----

function DraftView({ cwd, draftId, listDraft, listLoaded, tasks, tick, runner, setDirty, onNavigate, onLeave, onConfirmed }: {
  cwd: string; draftId: string; listDraft: DraftRecord | null; listLoaded: boolean; tasks: DevTaskRecord[] | null; tick: number; runner: Runner;
  setDirty(dirty: boolean): void; onNavigate(target: Target): void; onLeave(target: Target): void; onConfirmed(task: TaskV2Record, revision?: RevisionResult): void;
}) {
  const scope = useWorkspaceScope();
  const { readJson, patchJson } = devTasksTabFor(scope);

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
        setReadError(gone ? "Draft no longer exists. It may have been confirmed or discarded elsewhere." : messageOf(cause, "Could not load draft"));
      }
      return null;
    } finally { if (controller.current === request) controller.current = null; }
  }, [cwd, draftId, readJson]);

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
    ? <div className={styles.empty}><p role="alert">{readError}</p><button type="button" onClick={() => onNavigate({})}>Back to tasks</button></div>
    : <p className={styles.dim} role="status">Loading draft…</p>;

  const draft = detail.draft;
  const stale = Boolean(listDraft && listDraft.version !== draft.version) || (listLoaded && !listDraft);
  const revisionTask = revisionTaskOf(tasks, draft);
  const rename = async (title: string): Promise<string | null> => {
    try {
      await patchJson(cwd, { action: "draft-title", draftId: draft.id, version: draft.version, title });
      await load();
      return null;
    } catch (cause) { return messageOf(cause, "Rename failed"); }
  };
  const abandon = async () => {
    const text = draft.revisionOf
      ? `Discard revision “${draft.title}”? The draft directory will be deleted. The task returns to its previous requirements and pause state.`
      : `Discard draft “${draft.title}”? This permanently deletes its directory.`;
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
      {draft.revisionOf && <span className={styles.badge} data-revision="true">Revision</span>}<span className={styles.badge}>{DRAFT_STATE_LABELS[draft.state]}</span></div>
    {readError && <p className={styles.error} role="alert">{readError}</p>}
    {(() => {
      const nodes = devTaskFlowNodes(draft);
      const now = nodes.find((node) => node.state === "now");
      const next = nodes[nodes.indexOf(now!) + 1];
      return now ? <p className={styles.stageLine} data-testid="draft-stage">Current stage · <strong>{now.label}</strong>{next ? ` · Next · ${next.label}` : ""}</p> : null;
    })()}
    {revision}
    <ul className={styles.plainList}>{roleText(draft.roles).map((line) => <li key={line}>{line}</li>)}</ul>
    {OPEN_DRAFT_STATES.has(draft.state) && !draft.revisionOf && <label className={styles.handsOff}>
      <input type="checkbox" role="switch" checked={draft.autonomy === "hands-off"} disabled={runner.busy} aria-label="Hands-off"
        onChange={(event) => void runner.run(async () => { await patchJson(cwd, { action: "draft-autonomy", draftId: draft.id, version: draft.version, autonomy: event.target.checked ? "hands-off" : "manual" }); await load(); })} />
      <span><strong>Hands-off</strong> is available once requirements are clear. Reviewed plans, reviewed one-way changes and completion are approved automatically. Budget limits, blockers, conflicts and failed reviews still require you. This never runs git push. One-way changes such as migrations, deletions and public API changes may be irreversible.</span>
    </label>}
    {draft.state === "aligning" && <p className={styles.dim}>Discuss requirements in chat. The plan will appear here for confirmation after review.</p>}
    {draft.state === "planning" && <p className={styles.dim}>The author is drafting the Spec. This draft has not been reviewed yet.</p>}
    {draft.state === "reviewing" && <p className={styles.dim}>The reviewer is checking the plan…</p>}
    <details className={styles.alignment} open={draft.state === "aligning"}>
      <summary>Requirements log (draft.md)</summary>
      {detail.alignment ? <pre>{detail.alignment}</pre> : <p className={styles.dim}>No entries yet. The chat records decisions after each round.</p>}
    </details>
    {draft.state === "confirmed" && draft.taskId && <button type="button" onClick={() => onNavigate({ taskId: draft.taskId })}>View created task</button>}
    {detail.plan && <details className={styles.alignment} open>
      <summary>Plan and Spec ({detail.plan.specs.length})</summary>
      <PlanSummary detail={detail} />
      {detail.plan.specs.map((spec, index) => <SpecPreview key={spec.id} spec={spec} index={index} />)}
    </details>}
    <ReviewRounds review={detail.review} />
    {OPEN_DRAFT_STATES.has(draft.state) && <div className={styles.actions}><button type="button" className={styles.danger} disabled={runner.busy} onClick={abandon}>Discard draft</button></div>}
  </div>;
}

/**
 * A revision draft: which of the task's specs the plan keeps, restarts, adds or removes (compared in
 * the browser by spec id; the server makes the final comparison when you confirm).
 */
function RevisionSummary({ taskId, task, plan, tasksLoaded, onOpenTask }: { taskId: string; task: TaskV2Record | null; plan: PlanSpec[] | null; tasksLoaded: boolean; onOpenTask(): void }) {
  const diff = task && plan ? devTaskRevisionDiff(plan, task.specs) : null;
  const row = (label: string, ids: string[]) => ids.length ? <li key={label}>{label} · {ids.join(", ")}</li> : null;
  return <section className={styles.conflict} aria-label="Requirements revision">
    <span>
      Revising <button type="button" className={styles.link} onClick={onOpenTask}>{task?.title ?? taskId}</button>
      . Confirm to update by spec ID. Unchanged specs keep their progress. Changed and new specs restart. Removed specs stop. The task stays paused until you confirm or discard.
      {!task && tasksLoaded && <span className={styles.dim}> Original task missing from the list.</span>}
    </span>
    {diff && <div className={styles.revisionDiff}>
      <strong>Spec changes by ID</strong>
      {diff.kept.length + diff.changed.length + diff.added.length + diff.removed.length === 0 ? <p className={styles.dim}>The plan has no specs.</p>
        : <ul className={styles.plainList}>
          {row("Apparently unchanged", diff.kept)}{row("Changed (restart)", diff.changed)}{row("Added", diff.added)}{row("Removed", diff.removed)}
          {row("Removed after merge (revert after confirmation)", diff.removedMerged)}
        </ul>}
      {diff.mergedChanged.length > 0 && <p className={styles.warning}>Merged specs cannot change — {diff.mergedChanged.join(", ")}. Remove these specs and add them under new IDs before confirming.</p>}
      <p className={styles.dim}>This comparison covers titles, doors, dependencies, steps, acceptance and tests. The server checks goals, scope and files on confirmation.</p>
    </div>}
  </section>;
}

/** How confirming will carry the task out: sub-agents in worktrees (with the order and what can run together), or the main agent alone. */
function ImplementationNote({ target, specs }: { target: NonNullable<DraftDetail["target"]>; specs: PlanSpec[] }) {
  if (target.mode === "pipeline") {
    const waves = specWaves(specs);
    const parallel = waves.some((wave) => wave.length > 1);
    const title = (id: string) => specs.find((spec) => spec.id === id)?.title ?? id;
    return <div className={styles.note} role="note" aria-label="Implementation">
      <strong>Subagent pipeline</strong> (target branch <code>{target.branch}</code>). Each implementer writes tests first in a separate worktree. Reviewed changes are squash merged.
      {specs.length > 1 && <ol className={styles.plainList} aria-label="Execution batches">{waves.map((wave, index) => <li key={wave.join(",")}>Batch {index + 1}{wave.length > 1 ? " (parallel)" : ""} · {wave.map(title).join(", ")}</li>)}</ol>}
      {specs.length > 1 && !parallel && <span> Dependencies require sequential execution.</span>}
    </div>;
  }
  const text = targetNotice(target as ImplementationTarget);
  return <div className={styles.note} data-warning="true" role="note" aria-label="Implementation">
    <strong>Main agent in the main workspace (no subagents or parallelism)</strong>
    <span>{text}</span>
  </div>;
}

/** Where the sub-specs of a full plan run: their own worktrees (parallel, isolated, a dependency install each) or the project's workspace (one after another). */
function WorkspaceChoice({ value, chain, disabled, onChange }: { value: "worktree" | "main"; chain: boolean; disabled: boolean; onChange(value: "worktree" | "main"): void }) {
  return <fieldset className={styles.workspace} disabled={disabled}>
    <legend>Implementation environment</legend>
    <label className={styles.check}><input type="radio" name="workspace" checked={value === "worktree"} onChange={() => onChange("worktree")} />
      <span><strong>Isolated worktree</strong> (default). Each spec uses its own worktree. Independent specs can run in parallel. Every worktree installs dependencies separately using install. Custom environments may prevent installation.</span></label>
    <label className={styles.check}><input type="radio" name="workspace" checked={value === "main"} onChange={() => onChange("main")} />
      <span><strong>Main workspace</strong>{chain ? <span className={styles.recommended}>Recommended</span> : null}. Implement and commit specs sequentially in your project without creating a separate worktree. Reuse the current environment and dependencies.{chain ? " These specs already form a dependency chain." : " This plan includes independent specs that will run sequentially instead."} Keep the target branch clean. Avoid unrelated changes in this repository during the task.</span></label>
  </fieldset>;
}

function PlanSummary({ detail }: { detail: DraftDetail }) {
  const plan = detail.plan!;
  return <section className={styles.section} aria-label="Plan overview">
    <h3>Plan overview</h3>
    <p>Size · {SIZE_LABELS[plan.size] ?? plan.size} · {plan.specs.length} specs</p>
    <DoorHelp />
    {detail.target && <ImplementationNote target={detail.target} specs={plan.specs} />}
    {detail.errors.length > 0 && <div className={styles.error} role="alert"><strong>Plan validation failed</strong><ul>{detail.errors.map((item) => <li key={item}>{taskStatusMessage(item)}</li>)}</ul></div>}
    {plan.conflicts.length > 0 && <>
      <h4>File conflicts</h4>
      <table className={styles.table}>
        <thead><tr><th scope="col">File</th><th scope="col">Spec</th><th scope="col">Description</th></tr></thead>
        <tbody>{plan.conflicts.map((item, index) => <tr key={`${item.path}:${index}`}><td><code>{item.path}</code></td><td>{item.specIds.join(", ")}</td><td>{item.note}</td></tr>)}</tbody>
      </table>
    </>}
    {plan.docs.length > 0 && <>
      <h4>Documentation changes</h4>
      <ul className={styles.plainList}>{plan.docs.map((item, index) => <li key={`${item.path}:${index}`}><code>{item.path}</code> · {item.change}</li>)}</ul>
    </>}
    <PlanChecksView checks={plan.checks} />
  </section>;
}

/** The plan's check commands, read-only: they are copied into the task when you confirm. */
function PlanChecksView({ checks }: { checks: PlanChecks | undefined }) {
  if (!checks) return <><h4>Check commands</h4><p className={styles.dim}>Add check commands before preparing specs.</p></>;
  const commands = (items: string[]) => items.length ? <ul className={styles.plainList}>{items.map((item, index) => <li key={index}><code>{item}</code></li>)}</ul> : <span className={styles.dim}>none</span>;
  return <>
    <h4>Check commands</h4>
    <table className={styles.table} aria-label="Check commands">
      <tbody>
        <tr><th scope="row">Baseline</th><td>{commands(checks.baseline)}</td></tr>
        <tr><th scope="row">Test</th><td><code>{checks.test}</code></td></tr>
        <tr><th scope="row">After merge</th><td>{commands(checks.postMerge)}</td></tr>
        <tr><th scope="row">Install dependencies</th><td>{checks.install ? <code>{checks.install}</code> : <span className={styles.dim}>none</span>}</td></tr>
        <tr><th scope="row">Timeout</th><td>{checks.timeoutSeconds ? `${checks.timeoutSeconds} seconds` : "Default 15 minutes"}</td></tr>
        <tr><th scope="row">Dependencies</th><td>{checks.linkDependencies === false ? "Skip linking the main workspace’s node_modules and install in the worktree" : "If the lockfile matches, link the main workspace’s node_modules (Next.js projects install instead)"}</td></tr>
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
      <dt>Goal</dt><dd>{spec.goal}</dd>
      {spec.dependsOn.length > 0 && <><dt>Dependencies</dt><dd>{spec.dependsOn.join(", ")}</dd></>}
    </dl>
    {spec.acceptance.length > 0 && <div className={styles.acceptance}>
      <strong>Expected results ({spec.acceptance.length})</strong>
      <ul className={styles.plainList}>{spec.acceptance.map((item) => <li key={item}>{taskStatusMessage(item)}</li>)}</ul>
    </div>}
    <details className={styles.details}>
      <summary>Technical details for agents</summary>
      <dl className={styles.fields}>
        <dt>Scope</dt><dd>{spec.scope}</dd>
        <dt>Files</dt><dd><ul className={styles.plainList}>{spec.files.map((file, index) => <li key={`${file.path}:${index}`}><span className={styles.tag}>{FILE_ACTION_LABELS[file.action] ?? file.action}</span><code>{file.path}</code></li>)}</ul></dd>
        <dt>Interfaces</dt><dd>
          {spec.interfaces.consumes.length > 0 && <p>Uses {spec.interfaces.consumes.join(". ")}</p>}
          {spec.interfaces.produces.length > 0 && <p>Provides {spec.interfaces.produces.join(". ")}</p>}
          {!spec.interfaces.consumes.length && !spec.interfaces.produces.length && <p className={styles.dim}>none</p>}
        </dd>
      </dl>
      {spec.testCases.length > 0 && <><strong>Test cases ({spec.testCases.length})</strong><ul className={styles.plainList}>{spec.testCases.map((item) => <li key={item.id}><TestCaseText testCase={item} /></li>)}</ul></>}
    </details>
  </>;
}

function SpecPreview({ spec, index }: { spec: PlanSpec; index: number }) {
  return <section className={styles.card} aria-label={`Spec ${spec.title}`}>
    <div className={styles.titleRow}><h4>{index + 1}. {spec.title}</h4><span className={styles.door} data-door={spec.door}>{DOOR_LABELS[spec.door]}</span></div>
    <SpecBody spec={spec} />
  </section>;
}

function TestCaseText({ testCase }: { testCase: PlanSpec["testCases"][number] }) {
  return <span className={styles.testCase}>
    <span><b>Given</b> {testCase.given}</span><span><b>When</b> {testCase.when}</span><span><b>Then</b> {testCase.then}</span>
    <small>{testCase.kind} · <code>{testCase.file}</code> · Acceptance {testCase.acceptance}</small>
  </span>;
}

function ReviewRounds({ review }: { review: Review }) {
  if (!review.rounds.length) return null;
  return <section className={styles.section} aria-label="Review history">
    <h3>Review history</h3>
    {review.rounds.map((round) => <details key={round.round} className={styles.details} open={round.round === review.rounds.length}>
      <summary>Round {round.round} · {round.issues.length} issues{round.at ? ` · ${new Date(round.at).toLocaleString()}` : ""}</summary>
      {round.verdicts.length > 0 && <p className={styles.dim}>Previous issues · {round.verdicts.map((item) => `${item.issueId} ${item.resolved ? "Resolved" : "Unresolved"}`).join(". ")}</p>}
      <ul className={styles.plainList}>{round.issues.map((issue) => {
        const reply = round.replies.find((item) => item.issueId === issue.id);
        return <li key={issue.id}>
          <span className={styles.tag} data-severity={issue.severity}>{SEVERITY_LABELS[issue.severity]}</span>
          <code>{issue.id}</code>{issue.specId ? ` · ${issue.specId}` : ""} · {issue.target === "tests" ? "Test" : "Plan"} · {issue.text}
          {reply && <p className={styles.reply}>Author{reply.action === "changed" ? "Updated" : "Rebuttal"} · {reply.note}</p>}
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
  const scope = useWorkspaceScope();
  const { patchJson } = devTasksTabFor(scope);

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
    if (!await confirmAction("Send the plan back for another review? The author and reviewer will run another round. Your selections and decisions will be lost.")) return;
    void runner.run(async () => {
      try { await patchJson(cwd, { action: "draft-state", draftId: detail.draft.id, version: detail.draft.version, state: "reviewing" }); }
      catch (cause) { if (cause instanceof RequestError && cause.status === 409) { setConflict(cause.message); return; } throw cause; }
      setDirty(false);
      await reload();
    });
  };

  const reloadButton = <button type="button" disabled={runner.busy} onClick={() => void runner.run(reloadPlan)}>Reload</button>;
  return <div className={styles.stack}>
    <div className={styles.titleRow}><h2>{detail.draft.title}</h2>{detail.draft.revisionOf && <span className={styles.badge} data-revision="true">Revision</span>}<span className={styles.badge} data-attention="true">Awaiting confirmation</span></div>
    {revision}
    {missing ? <div className={styles.conflict} role="alert">
      <span>{readError ?? "Draft no longer exists."} Your selections and decisions were not submitted.</span>
      <button type="button" disabled={runner.busy} onClick={() => onLeave({})}>Back to tasks</button>
    </div> : readError ? <div className={styles.conflict} role="alert">
      <span>Reload failed. {readError} Your plan and selections have been kept.</span>{reloadButton}
    </div> : conflictKind === "plan-modified" ? <div className={styles.conflict} role="alert">
      <span>The plan changed after submission. Select “Send back for review”. Selections are kept until review begins.</span>
    </div> : conflictKind === "task-limit" ? <div className={styles.conflict} role="alert">
      <span>This project has reached its 200-task limit. Remove unused task directories, reload and confirm again. Your selections will be kept.</span>{reloadButton}
    </div> : (conflict || stale) && <div className={styles.conflict} role="alert">
      <span>Plan updated. Reload and check the changes.{conflict ? ` (${taskStatusMessage(conflict)})` : ""}</span>{reloadButton}
    </div>}
    {plan && <PlanSummary detail={detail} />}
    {plan && offersWorkspaceChoice(detail) && <WorkspaceChoice
      value={choices.workspace === "main" ? "main" : "worktree"} chain={!specWaves(plan.specs).some((wave) => wave.length > 1)} disabled={runner.busy}
      onChange={(value) => setChoices((current) => ({ ...current, workspace: value === "main" ? "main" : undefined }))} />}
    {specs.map((spec, index) => {
      const door = finalDoor(spec, choices);
      return <section key={spec.id} className={styles.card} aria-label={`Spec ${spec.title}`}>
        <div className={styles.titleRow}><h4>{index + 1}. {spec.title}</h4>
          <label className={styles.inline}>Door<select aria-label={`${spec.title} Door`} value={door} disabled={runner.busy} onChange={(event) => setDoor(spec, event.target.value as DevTaskDoor)}><option value="one-way">One-way</option><option value="two-way">Two-way</option></select></label>
        </div>
        {spec.doorReason && <p className={styles.dim}>AI Assessment · {DOOR_LABELS[spec.door]}, {spec.doorReason}</p>}
        <SpecBody spec={spec} />
        {door === "one-way" && <label className={styles.check}>
          <input type="checkbox" checked={isApproved(spec, choices)} disabled={runner.busy} onChange={(event) => approve(spec, event.target.checked)} aria-label={`Confirm acceptance criteria ${spec.title}`} />
          <span>I confirm the expected results for this one-way change. The change may be irreversible. I will review it again before merge.</span>
        </label>}
      </section>;
    })}
    <ReviewRounds review={detail.review} />
    {detail.disputes.length > 0 && <section className={styles.section} aria-label="Disputes">
      <h3>Disputes ({detail.disputes.length})</h3>
      <p className={styles.dim}>The author and reviewer disagree on these points. Keep the recommended choices, choose alternatives or edit the text below.</p>
      {detail.disputes.map((item: Dispute) => {
        const value = rulingOf(item, choices);
        const options = rulingOptions(item);
        const setRuling = (text: string) => setChoices((current) => ({ ...current, rulings: { ...current.rulings, [item.id]: text } }));
        return <div key={item.id} className={styles.card}>
          <p><span className={styles.tag} data-severity={item.severity}>{SEVERITY_LABELS[item.severity]}</span><code>{item.id}</code> · {item.text}</p>
          {item.lastReply && <p className={styles.reply}>Author{item.lastReply.action === "changed" ? "Updated" : "Rebuttal"} · {item.lastReply.note}</p>}
          <div role="radiogroup" aria-label={`Resolution for ${item.id}`} className={styles.rulingOptions}>
            {options.map((option) => <label key={option.key} className={styles.check}>
              <input type="radio" name={`ruling-${item.id}`} checked={value === option.text} disabled={runner.busy} onChange={() => setRuling(option.text)} />
              <span>{option.label}{option.recommended && <span className={styles.recommended}>Recommended</span>}</span>
            </label>)}
          </div>
          <label className={styles.field}>Your decision (edit the suggested text if needed)<textarea rows={2} maxLength={2000} value={value} disabled={runner.busy} onChange={(event) => setRuling(event.target.value)} /></label>
        </div>;
      })}
    </section>}
    <div className={styles.confirmBar}>
      {blockers.length > 0 && <ul className={styles.blockers} aria-label="Unmet requirements">{blockers.map((item) => <li key={item}>{taskStatusMessage(item)}</li>)}</ul>}
      <div className={styles.actions}>
        <button type="button" className={styles.primary} disabled={runner.busy || missing || blockers.length > 0 || Boolean(conflict)} onClick={confirm}>{detail.draft.revisionOf ? "Confirm revision" : "Confirm plan"}</button>
        <button type="button" disabled={runner.busy || missing} onClick={sendBack}>Send back for review</button>
        <button type="button" className={styles.danger} disabled={runner.busy || missing} onClick={onAbandon}>{detail.draft.revisionOf ? "Discard revision" : "Discard draft"}</button>
      </div>
      <p className={styles.dim}>{detail.draft.revisionOf
        ? "Confirmation updates the original task, stops running subagents for changed or removed specs and lifts the revision pause."
        : "Confirmation creates the task and inserts a prompt in its main Pi chat for you to send."}</p>
    </div>
  </div>;
}

// ---- Tasks ----

function TaskView({ cwd, task, drafts, focusSpec, focusSection, tick, runner, setDirty, onContinue, onContinueSpec, onOpenDraft, onRevised }: {
  cwd: string; task: DevTaskRecord; drafts: DraftRecord[] | undefined; focusSpec?: string; focusSection?: DevTasksSection; tick: number; runner: Runner; setDirty(dirty: boolean): void;
  onContinue(task: TaskV2Record): void; onContinueSpec(task: TaskV2Record, spec: TaskSpec): void;
  onOpenDraft(draftId: string): void; onRevised(task: TaskV2Record, draftId: string): void;
}) {
  const scope = useWorkspaceScope();
  const { patchJson } = devTasksTabFor(scope);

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
    catch (cause) { if (cause instanceof RequestError && cause.status === 409) { setConflict("Task changed elsewhere and has been reloaded. Check it before editing."); return; } throw cause; }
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
    {conflict && <div className={styles.conflict} role="alert"><span>{taskStatusMessage(conflict)}</span>{completeHint && <span className={styles.warning} data-testid="dev-task-complete-hint">{completeHint}</span>}</div>}
    {readOnly && <p className={styles.warning} role="note">This task is read-only in the old dev-notes directory. Migrate or merge it into dev-tasks to edit it.</p>}
    {task.schemaVersion === 2 && <ControlSection key={task.id} task={task} drafts={drafts} busy={runner.busy} control={control} onOpenDraft={onOpenDraft}
      onRevise={async () => {
        if ((documentDirty || checksDirty) && !await confirmAction("Discard unsaved changes?")) return;
        control({ action: "revise", id: task.id, version: task.version }, (data) => {
          const draftId = (data as { draft?: { id?: string } })?.draft?.id;
          if (draftId) onRevised(task, draftId);
        });
      }} />}
    {task.schemaVersion === 2
      ? <TaskV2Details cwd={cwd} task={task} drafts={drafts} focusSpec={focusSpec} focusSection={focusSection} busy={runner.busy} write={write} control={control} setChecksDirty={setChecksDirty}
        // Completion refusals (the final review gate, a target that moved) are shown verbatim.
        onComplete={() => control({ action: "complete", id: task.id, version: task.version }, () => recordTaskResult(task.id, "Task marked complete."))}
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
  user: "Paused. No new jobs or main chat wake-ups. Running subagents will finish.",
  budget: "Budget exhausted. No new jobs or main chat wake-ups until you raise the budget.",
  revision: "Task paused until you confirm or discard the revision.",
} as const;
const USAGE_ROLE_LABELS = { main: "Main chat", ...DEV_TASK_ROLE_LABELS } as const;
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
    if (!budget) { setFormError("Enter a positive number of additional calls"); return; }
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
    recordTaskResult(task.id, result.stopped ? `Revert stopped at ${result.stopped.specId || shortSha(result.stopped.sha)} because of this error — ${result.stopped.message}` : `Reverted ${result.reverted.length} spec commits. Nothing was pushed.`);
  });
  const resumeTitle = task.paused?.reason === "budget" ? "Increase the budget to resume automatically" : task.paused?.reason === "revision" ? "Confirm or discard the revision to resume" : undefined;

  return <section className={styles.section} aria-label="Task controls">
    <h3>Task controls</h3>
    {task.paused && <p className={styles.warning}>{PAUSE_TEXT[task.paused.reason]}</p>}
    {devTaskWakeStatusText(task) && <p className={styles.dim} role="status" data-wake={task.wakeStatus?.state}>{devTaskWakeStatusText(task)}</p>}
    {!controls.open && <p className={styles.dim}>{task.status === "cancelled" ? "Cancelled and read-only. The worktree  and branch will be kept." : task.status === "reverted" ? "Task reverted and read-only." : "Task completed."}</p>}
    {items.map((item) => <div key={item.key} className={styles.conflict} role="status">
      <span>⚠ Needs attention · {item.text}</span>
      {item.kind === "revision" && item.draftId && <button type="button" className={styles.primary} disabled={busy} onClick={() => onOpenDraft(item.draftId!)}>Open revision</button>}
      {item.kind === "revision-gone" && <button type="button" className={styles.primary} disabled={busy} onClick={() => control({ action: "resume", ...base })}>Resume</button>}
      {item.kind === "budget" && <div className={styles.actions}>
        {over.calls && <>
          <input className={styles.numberInput} type="number" inputMode="numeric" min={1} step={1} placeholder="Calls" aria-label="Additional calls" value={extra} disabled={busy}
            onChange={(event) => setExtra(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") addBudget(); }} />
          <button type="button" className={styles.primary} disabled={busy || !extra.trim()} onClick={addBudget}>Increase budget</button>
        </>}
      </div>}
      {(item.kind === "dropped-merged" || item.kind === "partial-revert") && <button type="button" className={styles.primary} disabled={busy || !controls.canRevert} onClick={() => setConfirming("revert")}>{item.kind === "partial-revert" ? "Continue revert" : "Revert task"}</button>}
    </div>)}
    <div className={styles.actions}>
      <label className={styles.inline} title="Automatically confirm reviewed plans, approve reviewed one-way changes and complete tasks. Budget limits, blockers, conflicts and failed reviews still require you. This never runs git push. One-way changes may be irreversible.">
        <input type="checkbox" role="switch" checked={task.autonomy === "hands-off"} disabled={busy || DEV_TASK_ENDED.has(task.status)} aria-label="Hands-off" onChange={(event) => control({ action: "task-autonomy", ...base, autonomy: event.target.checked ? "hands-off" : "manual" })} />Hands-off
      </label>
      <label className={styles.inline} title="Resume the main chat after a subagent finishes or you act on this card">
        <input type="checkbox" role="switch" checked={task.autoAdvance} disabled={busy || !controls.canToggleAdvance} onChange={(event) => control({ action: "auto-advance", ...base, value: event.target.checked })} />Auto-advance
      </label>
      {task.paused
        ? <button type="button" disabled={busy || !controls.canResume} title={resumeTitle} onClick={() => control({ action: "resume", ...base })}>Resume</button>
        : <button type="button" disabled={busy || !controls.canPause} onClick={() => control({ action: "pause", ...base })}>Pause</button>}
      <button type="button" disabled={busy || !controls.canRevise} title={controls.canRevise ? "Create a revision draft. The task pauses until you confirm or discard it." : undefined} onClick={onRevise}>Revise requirements</button>
      <button type="button" className={styles.danger} disabled={busy || !controls.canCancel} onClick={() => setConfirming("cancel")}>Cancel task</button>
      <button type="button" className={styles.danger} disabled={busy || !controls.canRevert} title={controls.canRevert ? undefined : "No eligible commits or locked target branch, or a spec is being prepared or merged"} onClick={() => setConfirming("revert")}>Revert task</button>
    </div>
    {items.some((item) => item.kind === "budget") && formError && !form && <p className={styles.error} role="alert">{formError}</p>}
    {confirming === "cancel" && <div className={styles.conflict} role="group" aria-labelledby={`${confirmId}-cancel`} data-testid="dev-task-tab-confirm-cancel" data-task-id={task.id}>
      <span id={`${confirmId}-cancel`}>Cancel this task? Running subagents will stop. The task becomes read-only and cannot resume. The worktree  and branch will be kept.</span>
      <div className={styles.actions}>
        <button type="button" className={styles.danger} disabled={busy || !controls.canCancel} onClick={cancel}>Confirm cancellation</button>
        <button type="button" disabled={busy} onClick={() => setConfirming(null)}>Keep task</button>
      </div>
    </div>}
    {confirming === "revert" && <div className={styles.conflict} role="group" aria-labelledby={`${confirmId}-revert`} data-testid="dev-task-tab-confirm-revert" data-task-id={task.id}>
      <span id={`${confirmId}-revert`}>This cannot be undone. Revert merged specs in reverse merge order using <code>git revert --no-edit</code> ({unreverted.map((spec) => `${spec.id} ${shortSha(spec.merge!.commitSha)}`).join(", ") || "none"}).
        Target branch {task.targetBranch ? <code>{task.targetBranch}</code> : " (not locked)"} must be checked out and clean. Conflicts stop the revert and produce a list of reverted and remaining commits. Nothing will be pushed.</span>
      <div className={styles.actions}>
        <button type="button" className={styles.danger} disabled={busy || !controls.canRevert} onClick={revert}>Confirm revert</button>
        <button type="button" disabled={busy} onClick={() => setConfirming(null)}>Keep changes</button>
      </div>
    </div>}
    {outcome && <div className={styles.notice} role="status"><span>{outcome}</span><button type="button" className={styles.link} onClick={() => { clearTaskResult(task.id); setStopped(null); }}>Close</button></div>}

    <h4>Budget</h4>
    <p>{devTaskBudgetText(task)}</p>
    {task.usageWarning && <p className={styles.warning}>{task.usageWarning}</p>}
    <details className={styles.details}><summary>By role</summary>
      <ul className={styles.plainList}>{DEV_TASK_USAGE_ROLES.map((role) => {
        const used = task.usage.byRole?.[role] ?? { calls: 0, cost: 0 };
        return <li key={role}>{USAGE_ROLE_LABELS[role]} · {used.calls} calls{used.cost > 0 ? ` · ${devTaskFormatCost(used.cost)}` : ""}</li>;
      })}</ul>
    </details>
    {!form ? controls.open && <div className={styles.actions}><button type="button" disabled={busy} onClick={openForm}>Edit budget</button></div>
      : <div className={styles.card}>
        <label className={styles.field}>Call limit (used {task.usage.calls} calls, blank for unlimited)<input className={styles.input} inputMode="numeric" value={form.calls} disabled={busy} onChange={(event) => { const calls = event.target.value; setForm((current) => current && { ...current, calls }); }} /></label>
        <label className={styles.field}>Cost limit (USD, used {devTaskFormatCost(task.usage.cost)}, blank for unlimited)<input className={styles.input} inputMode="decimal" value={form.cost} disabled={busy} onChange={(event) => { const cost = event.target.value; setForm((current) => current && { ...current, cost }); }} /></label>
        {formError && <p className={styles.error} role="alert">{formError}</p>}
        <div className={styles.actions}>
          <button type="button" className={styles.primary} disabled={busy} onClick={saveBudget}>Save budget</button>
          <button type="button" disabled={busy} onClick={() => { setForm(null); setFormError(null); }}>Cancel</button>
        </div>
      </div>}

    {(task.revert || stopped) && <>
      <h4>Revert result</h4>
      {task.revert && <ul className={styles.plainList} aria-label="Revert history">{task.revert.commits.map((item) => <li key={item.specId}>
        {item.specId} · <code>{shortSha(item.sha)}</code> · {item.revertSha ? <>Reverted (<code>{shortSha(item.revertSha)}</code>)</> : item.empty ? "No merge commit to revert" : "Not reverted"}
      </li>)}</ul>}
      {task.revert && <p className={styles.dim}>{task.revert.partial ? "Partial revert. Some merged commits remain." : "All changes reverted."} · {time(task.revert.at)} · Nothing pushed</p>}
      {stopped && <div className={styles.conflict} role="status">
        <span>Stopped at {stopped.specId || shortSha(stopped.sha)} (<code>{shortSha(stopped.sha)}</code>) · {stopped.message}{stopped.files.length ? ". Conflicts in " : ""}</span>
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
    <p className={styles.dim}>{[stage ? `Stage · ${DEV_TASK_STAGE_LABELS[stage]}` : null, `Size · ${SIZE_LABELS[task.size] ?? task.size}`, task.targetBranch ? `Target branch · ${task.targetBranch}` : "Main agent in the main workspace (no subagents)"].filter(Boolean).join(" · ")}</p>
    <ul className={styles.plainList} aria-label="Roles">{roleText(task.roles).map((line) => <li key={line}>{line}</li>)}</ul>
    {complete.enabled && <p className={styles.dim}>{task.finalReview
      ? "All specs merged and final review passed or accepted. Confirm completion. The server will verify that the target commit still matches the review."
      : "All specs and acceptance checks passed. Confirm completion."}</p>}
    {!DEV_TASK_ENDED.has(task.status) && <div className={styles.actions} data-testid="dev-task-tab-complete" data-task-id={task.id}>
      {complete.show && <button type="button" className={styles.primary} disabled={busy || !complete.enabled} onClick={onComplete}>Confirm completion</button>}
      <button type="button" className={complete.enabled ? undefined : styles.primary} disabled={busy} onClick={onContinue}>Continue in Pi</button>
    </div>}
    {complete.show && complete.reason && <p className={styles.warning} data-testid="dev-task-tab-complete-reason">{complete.reason}</p>}
    {task.targetBranch && <ChecksSection key={`checks:${task.id}`} task={task} busy={busy} write={write} setDirty={setChecksDirty} />}
    <DoorHelp />
    {task.specs.map((spec, index) => <SpecCard key={spec.id} cwd={cwd} task={task} spec={spec} index={index} focused={focusSpec === spec.id} busy={busy} write={write} onContinue={onContinueSpec} />)}
    {task.finalReview && <FinalReviewSection key={`final-review:${task.id}`} cwd={cwd} task={task} focused={focusSection === "final-review"} busy={busy} control={control} />}
    <RulingsSection task={task} busy={busy} onOpenSummary={onOpenSummary} />
    {task.decisions.length > 0 && <details className={styles.details}><summary>Decision history ({task.decisions.length})</summary><ul className={styles.plainList}>{task.decisions.map((item, index) => <li key={`${item.at}:${index}`}>{new Date(item.at).toLocaleString()} · {devTaskDecisionLabel(item)}{item.specId ? ` · ${item.specId}` : ""} · {taskDecisionText(item)}</li>)}</ul></details>}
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
  const roundTitle = (item: TaskFinalReviewRound) => `Round ${item.round} · ${devTaskFinalVerdictLabel(item.verdict)} · Reviewed commit ${shortSha(item.reviewedHead)} · ${time(item.at)}${cycle.has(item.round) ? "" : " · Previous cycles"}`;
  return <section ref={ref} className={styles.section} aria-label="Final review" data-testid="dev-task-final-review" data-task-id={task.id} data-focused={focused ? "true" : undefined}>
    <h3>Final review</h3>
    <p className={styles.specStatus}>
      {status ? <><ProductStatusDot status={status.status} size={7} title={status.label} /><strong>{status.label}</strong>{status.round && <span className={styles.dim}>{status.round}</span>}</>
        : <span className={styles.dim}>The main agent starts final review after all specs merge.</span>}
    </p>
    {review.job?.status === "running" && <p className={styles.dim} role="status">Final reviewer {review.job.jobId} is reviewing target commit {review.job.headSha ? shortSha(review.job.headSha) : ""} ({time(review.job.startedAt)} started).</p>}
    {review.fixSpecId && <p className={styles.dim}>Fix for this cycle ·  Spec · {review.fixSpecId}</p>}
    {review.acceptedBy === "user" && review.acceptedHead && <p className={styles.dim}>You accepted the final review as is (target commit <code>{shortSha(review.acceptedHead)}</code>). No more final reviews will run. Accept again if the target branch changes before completion.</p>}
    {acceptMode && <AcceptFinalReview key={`${task.id}:${acceptMode}:${review.blockedReason ?? review.acceptedHead}`} task={task} mode={acceptMode} formId={formId} busy={busy} control={control} />}
    {rounds.length ? rounds.map((item) => <IssueList key={item.round} title={roundTitle(item)} record={item} query={`finalReview=${item.round}`} base={base} />)
      : <p className={styles.dim}>No final review yet.</p>}
  </section>;
}

/**
 * 按现状接受 (blocked) or 重新接受 (an earlier acceptance, invalidated by a later target commit): a reason
 * (1–500) and an explicit second confirmation, recorded as the user's decision. Same PATCH either way.
 */
function AcceptFinalReview({ task, mode, formId, busy, control }: { task: TaskV2Record; mode: "accept" | "reaccept"; formId: string; busy: boolean; control: Control }) {
  const action = mode === "accept" ? "Accept as is" : "Accept again";
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reasonError = devTaskAcceptReasonError(reason);
  const submit = () => {
    if (reasonError) { setError(reasonError); return; }
    if (!confirmed) { setError("Check the confirmation box first"); return; }
    setError(null);
    control({ action: "accept-final-review", id: task.id, version: task.version, reason, confirm: true }, () => {
      setOpen(false); setReason(""); setConfirmed(false);
      recordTaskResult(task.id, `Recorded “${action}” for the current target commit. You can now confirm completion.`);
    });
  };
  return <div className={styles.conflict} role="group" aria-labelledby={`${formId}-accept`} data-testid="dev-task-accept-final-review" data-task-id={task.id} data-mode={mode}>
    <span id={`${formId}-accept`}>{mode === "accept"
      ? <>Final review failed. Task blocked — {taskStatusMessage(task.finalReview?.blockedReason ?? "")}. Revise the requirements or accept the result as is.</>
      : <>If new commits prevent completion, accept again at the current target commit.</>}</span>
    {!open ? <div className={styles.actions}><button type="button" disabled={busy} onClick={() => setOpen(true)}>{action}…</button></div>
      : <div className={styles.rejectForm}>
        <label className={styles.field}>Reason for accepting (required, up to {DEV_TASK_ACCEPT_REASON_LIMIT} characters)
          <textarea rows={3} maxLength={DEV_TASK_ACCEPT_REASON_LIMIT} value={reason} data-unsaved={reason !== "" || undefined} disabled={busy} onChange={(event) => setReason(event.target.value)} />
        </label>
        <label className={styles.check}>
          <input type="checkbox" checked={confirmed} disabled={busy} onChange={(event) => setConfirmed(event.target.checked)} />
          <span>I understand that choosing “{action}” allows completion despite reviewer objections. My decision will be recorded against the current target commit. New commits require fresh acceptance.</span>
        </label>
        {error && <p className={styles.error} role="alert">{error}</p>}
        <div className={styles.actions}>
          <button type="button" className={styles.danger} disabled={busy || Boolean(reasonError) || !confirmed} onClick={submit}>{action}</button>
          <button type="button" disabled={busy} onClick={() => { setOpen(false); setReason(""); setConfirmed(false); setError(null); }}>Cancel</button>
        </div>
      </div>}
  </div>;
}

/** The main agent's rulings (read-only plain text) and whether summary.md was written. */
function RulingsSection({ task, busy, onOpenSummary }: { task: TaskV2Record; busy: boolean; onOpenSummary(): void }) {
  const rulings = task.rulings ?? [];
  const warning = devTaskRulingsWarningText(task);
  if (!rulings.length && !warning && !task.finalReview) return null;
  return <section className={styles.section} aria-label="Main agent decisions" data-testid="dev-task-rulings" data-task-id={task.id}>
    <h3>Main agent decisions ({rulings.length})</h3>
    <p className={styles.dim}>Read-only trade-offs made during implementation. Your plan decisions appear in the decision history.</p>
    {warning && <p className={styles.warning} role="note">{warning}</p>}
    {rulings.length ? <ol className={styles.plainList}>{rulings.map((item) => <li key={item.id} className={styles.ruling}>
      <strong>{item.decision}</strong>
      <span>Reason — {item.reason}</span>
      <span>Trade-off — {item.cost}</span>
      <small className={styles.dim}>{time(item.at)}{item.specId ? ` · ${item.specId}` : ""}</small>
    </li>)}</ol> : !warning && <p className={styles.dim}>The main agent has recorded no decisions.</p>}
    <div className={styles.actions}>
      <span data-summary-written={task.summaryWritten ? "true" : "false"}>{devTaskSummaryText(task)}</span>
      <button type="button" className={styles.link} disabled={busy} onClick={onOpenSummary}>View summary.md</button>
    </div>
  </section>;
}

// Specs the user handles from the tab: "继续" puts a spec-specific prompt in the task's main chat.
const HANDLE_STATUSES: ReadonlySet<TaskSpec["status"]> = new Set(["blocked", "conflict", "interrupted", "review_failed", "rejected"]);
const PHASE_LABELS: Record<TaskSpecJobPhase, string> = { tests: "Write tests", implement: "Implement", fix: "Fix", merge_target: "Merge into target", test_review: "Test review", code_review: "Code review", final_review: "Final review" };
const JOB_STATUS_LABELS: Record<TaskSpecJob["status"], string> = { running: "Running", completed: "Completed", failed: "Failed", cancelled: "Cancelled", timed_out: "Timeout", interrupted: "Interrupted" };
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
  return <section ref={ref} className={styles.card} aria-label={`Spec ${spec.title}`} data-focused={focused ? "true" : undefined}>
    <div className={styles.titleRow}><h4>{index + 1}. {spec.title}</h4>
      {kindBadge && <span className={styles.badge} data-kind={spec.kind} data-testid="dev-task-spec-kind" data-spec-id={spec.id}>{kindBadge}</span>}
      <label className={styles.inline}>Door<select aria-label={`${spec.title} Door`} value={spec.door} disabled={busy || DEV_TASK_ENDED.has(task.status)} onChange={(event) => write({ action: "spec-door", id: task.id, version: task.version, specId: spec.id, door: event.target.value as DevTaskDoor })}><option value="one-way">One-way</option><option value="two-way">Two-way</option></select></label>
    </div>
    <p className={styles.specStatus}>
      <ProductStatusDot status={devTaskSpecProductStatus(spec.status)} size={7} title={label} />
      <strong>{label}</strong>
      {spec.status === "interrupted" && spec.interruptedFrom && <span className={styles.dim}>Interrupted at {interruptedLabel(spec.interruptedFrom)}</span>}
      <span className={styles.dim}>Review {axes ?? "—"}</span>
      {spec.worktree && <code title={spec.worktree.path}>{baseName(spec.worktree.path)}</code>}
    </p>
    <p className={styles.dim}>Steps {steps}/{spec.steps.length} · Acceptance {checks}/{spec.checklist.length} · Door set by {spec.doorSetBy === "user" ? "you" : "AI"}{dependency ? ` · ${dependency}` : ""}</p>
    {spec.kind === "docs" && <p className={styles.dim}>Documentation Spec. Only edit the listed documents{spec.files?.length ? ` (${spec.files.map((file) => file.path).join(", ")})` : ""} and check them against merged code. No test gate.</p>}
    {spec.blockedReason && <p className={styles.warning}>{taskStatusMessage(spec.blockedReason)}</p>}
    {(spec.status === "awaiting_approval" || unusableBlock) && <div className={styles.conflict} role="group" aria-label={unusableBlock ? `${spec.title} Review blocked` : `${spec.title} One-way approval`}>
      <span>{unusableBlock ? "The reviewer repeatedly returned no usable verdict. Retry review to keep tests and code unchanged. Reject with a reason to request code fixes after code review or rewritten tests after test review." : "Tests and code review passed. Approve this one-way change to allow the main chat to merge it. Reject with a reason to request fixes."}</span>
      {!rejecting ? <div className={styles.actions}>
        {!unusableBlock && <button type="button" className={styles.primary} disabled={busy} onClick={() => write({ action: "spec-approve", id: task.id, version: task.version, specId: spec.id }, () => setApproved(true))}>Approve</button>}
        {unusableBlock && <button type="button" className={styles.primary} disabled={busy} title="Keep code and tests unchanged and request a new verdict through the review tool" onClick={() => write({ action: "spec-retry-review", id: task.id, version: task.version, specId: spec.id })}>Retry review</button>}
        <button type="button" className={styles.danger} disabled={busy} onClick={() => setRejecting(true)}>Reject</button>
      </div> : <div className={styles.rejectForm}>
        <label className={styles.field}>Rejection reason (required, up to {REJECT_LIMIT} characters)<textarea rows={3} maxLength={REJECT_LIMIT} value={reason} data-unsaved={reason !== "" || undefined} disabled={busy} onChange={(event) => setReason(event.target.value)} /></label>
        <div className={styles.actions}>
          <button type="button" className={styles.danger} disabled={busy || !reason.trim()} onClick={reject}>Confirm rejection</button>
          <button type="button" disabled={busy} onClick={() => { setRejecting(false); setReason(""); }}>Cancel</button>
        </div>
      </div>}
    </div>}
    {approved && spec.status === "ready_to_merge" && <div className={styles.conflict} role="status">
      <span>Approved. The main chat will merge this Spec.</span>
      <button type="button" className={styles.primary} disabled={busy} onClick={() => onContinue(spec)}>Resume</button>
    </div>}
    {HANDLE_STATUSES.has(spec.status) && <div className={styles.actions}>
      <button type="button" className={styles.primary} disabled={busy} onClick={() => onContinue(spec)}>Resume</button>
      <span className={styles.dim}>Insert a continuation prompt for this spec in the main chat for you to send.</span>
    </div>}
    {spec.steps.length > 0 && <details className={styles.details}><summary>Steps</summary><ul className={styles.plainList}>{spec.steps.map((item) => <li key={item.id}>{item.status === "completed" ? "✓" : item.status === "in_progress" ? "…" : "○"} {item.text}</li>)}</ul></details>}
    {spec.checklist.length > 0 && <details className={styles.details}><summary>Acceptance</summary><ul className={styles.plainList}>{spec.checklist.map((item) => <li key={item.id}>{item.done ? "✓" : "○"} {item.text}</li>)}</ul></details>}
    {spec.testCases.length > 0 && <details className={styles.details}><summary>Test cases ({spec.testCases.length})</summary><ul className={styles.plainList}>{spec.testCases.map((item) => <li key={item.id}><TestCaseText testCase={item} /></li>)}</ul></details>}
    {pipelineRecords && <details className={styles.details} open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Pipeline details</summary>
      {open && <PipelineDetail cwd={cwd} task={task} spec={spec} />}
    </details>}
  </section>;
}

type Artifact = { title: string; content: string; truncated: boolean };

/** Jobs, test gate, code reviews, check logs, diff packages and merge result of one spec. Logs and diffs load on click only. */
function PipelineDetail({ cwd, task, spec }: { cwd: string; task: TaskV2Record; spec: TaskSpec }) {
  const scope = useWorkspaceScope();
  const { readJson } = devTasksTabFor(scope);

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
    } catch (cause) { if (!request.signal.aborted) setError(messageOf(cause, "Could not load")); }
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
    <h5>Status timeline</h5>
    {jobs.length ? <ol className={styles.plainList}>{jobs.map((job) => <li key={job.jobId}>
      {PHASE_LABELS[job.phase] ?? job.phase} · {job.role === "codeReviewer" ? "Code reviewer" : "Implementer"} · {JOB_STATUS_LABELS[job.status] ?? job.status}
      <small className={styles.dim}> {time(job.startedAt)}{job.endedAt ? ` – ${time(job.endedAt)}` : ""}</small>
    </li>)}</ol> : <p className={styles.dim}>No subagents dispatched yet.</p>}

    <h5>Test gate</h5>
    {spec.testGate ? <p>
      Red commit <code>{shortSha(spec.testGate.redSha)}</code> (exit code {spec.testGate.redExit})· {logLink(spec.testGate.redLog, "Red log")} · Test review{spec.testGate.reviewPassed ? "Passed" : "Failed"}
    </p> : <p className={styles.dim}>No red check yet.</p>}
    {spec.testReview && <IssueList title={`Latest test review · ${spec.testReview.passed ? "Approve" : "Failed"} · ${time(spec.testReview.at)}`} record={spec.testReview} query="review=tests" base={base} />}
    {spec.green ? <p>Green commit <code>{shortSha(spec.green.sha)}</code> · {logLink(spec.green.log, "Green log")} · {time(spec.green.at)}</p>
      : spec.testGate?.reviewPassed ? <p className={styles.dim}>Implementation has not passed the green check. Only passing commits enter code review.</p> : null}

    <h5>Code review ({reviews.length}{spec.fixRounds ? ` · Fixed ${spec.fixRounds}/5 round` : ""})</h5>
    {reviews.length ? reviews.map((review) => <IssueList key={review.round} title={`Round ${review.round} · ${devTaskReviewAxes({ reviews: [review] })}${review.reviewedSha ? ` · Reviewed commit ${shortSha(review.reviewedSha)}` : ""} · ${time(review.at)}`}
      record={review} query={`review=${review.round}`} base={base} />)
      : <p className={styles.dim}>No code review yet.</p>}

    <h5>Check logs</h5>
    {checksLog.length ? <ul className={styles.plainList}>{checksLog.map((entry, index) => <li key={`${entry.file}:${index}`}>
      {entry.kind} · {entry.exit === null ? "Abnormal exit" : `Exit code ${entry.exit}`} · {time(entry.at)} · {logLink(entry.file, baseName(entry.file))}
      {entry.restored?.length ? <small className={styles.dim}> · Files changed by checks and restored — {entry.restored.join(", ")}</small> : null}
      {entry.modified?.length ? <small className={styles.dim}> · Tracked changes left by checks — {entry.modified.join(", ")}</small> : null}
    </li>)}</ul> : <p className={styles.dim}>No checks yet.</p>}

    <h5>Diff bundle</h5>
    {diffs === null
      ? <div className={styles.actions}><button type="button" className={styles.link} disabled={loading !== null} onClick={() => void load<{ diffs: number[] }>("diffs", "artifacts=1", (data) => setDiffs(data.diffs))}>List diff bundles</button></div>
      : diffs.length ? <div className={styles.actions}>{diffs.map((number) => {
        const title = `review-${number}.diff`;
        return <button type="button" key={number} className={styles.link} disabled={loading !== null} aria-pressed={artifact?.title === title} onClick={() => show(title, `diff=${number}`)}>{title}</button>;
      })}</div> : <p className={styles.dim}>No diff bundles yet.</p>}

    <h5>Merge result</h5>
    {spec.merge ? <p>Merged · <code>{shortSha(spec.merge.commitSha)}</code> · Retained ref <code>{spec.merge.hiddenRef}</code> · {time(spec.merge.mergedAt)}{spec.merge.note ? ` · ${spec.merge.note}` : ""}</p>
      : <p className={styles.dim}>{spec.status === "conflict" ? "Merge conflict. Target branch restored. worktree  kept." : "Not merged yet."}</p>}

    {loading && <p className={styles.dim} role="status">Loading…</p>}
    {error && <p className={styles.error} role="alert">{error}</p>}
    {artifact && <div className={styles.artifact} aria-label={artifact.title}>
      <div className={styles.fileHeader}><code>{artifact.title}</code>{artifact.truncated && <span className={styles.dim}>Showing the last 64 KiB</span>}
        <button type="button" className={styles.link} onClick={() => setArtifact(null)}>Close</button></div>
      <pre className={styles.log}>{artifact.content || " (empty)"}</pre>
    </div>}
  </div>;
}

/**
 * One review's issues: inline on older records; otherwise only the per-severity counts are in the
 * task, and the full list is read from the review's file when the user asks for it.
 */
function IssueList({ title, record, query, base }: { title: string; record: TaskSpecIssueRecord; query: string; base: string }) {
  const scope = useWorkspaceScope();
  const { readJson } = devTasksTabFor(scope);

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
    } catch (cause) { if (!controller.signal.aborted) { setError(messageOf(cause, "Could not load review issues")); setState("error"); } }
  };
  const counts = record.counts ? (["critical", "important", "minor"] as const).filter((key) => record.counts![key]).map((key) => `${SEVERITY_LABELS[key]} ${record.counts![key]}`).join(" · ") : "";
  return <div className={styles.issues}>
    <p>{title}{count ? ` · ${count} issues` : " · No issues"}{counts ? ` (${counts})` : ""}</p>
    {issues === null && count > 0 && <div className={styles.actions}>
      <button type="button" className={styles.link} disabled={state === "loading"} onClick={() => void load()}>{state === "loading" ? "Loading…" : "View issues"}</button>
    </div>}
    {error && <p className={styles.error} role="alert">{error}</p>}
    {issues && issues.length > 0 && <ul className={styles.plainList}>{issues.map((issue) => <li key={issue.id}>
      <span className={styles.tag} data-severity={issue.severity}>{SEVERITY_LABELS[issue.severity]}</span>
      {issue.specId && <span className={styles.dim} data-spec-id={issue.specId}>{issue.specId} · </span>}
      {issue.file && <code>{issue.file}{issue.line ? `:${issue.line}` : ""}</code>} {issue.text}
    </li>)}</ul>}
    {truncated ? <p className={styles.dim}>Another {truncated} minor issues were not recorded.</p> : null}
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
  return <section className={styles.section} aria-label="Check commands">
    {!task.checks && !form && <div className={styles.conflict} role="status"><span>Add check commands before preparing specs.</span>
      {!DEV_TASK_ENDED.has(task.status) && <button type="button" className={styles.primary} disabled={busy} onClick={() => setForm(initial)}>Add check commands</button>}</div>}
    {task.checks && !form && <>
      <PlanChecksView checks={task.checks} />
      {!DEV_TASK_ENDED.has(task.status) && <div className={styles.actions}><button type="button" disabled={busy} onClick={() => setForm(initial)}>Edit check commands</button></div>}
    </>}
    {form && <div className={styles.card}>
      <h4>Check commands</h4>
      <label className={styles.field}>Baseline (one per line, optional)<textarea rows={2} value={form.baseline} disabled={busy} onChange={set("baseline")} /></label>
      <label className={styles.field}>Tests (required, use {"{files}"} for spec test files)<input className={styles.input} value={form.test} disabled={busy} onChange={set("test")} /></label>
      <label className={styles.field}>After merge (one per line, optional)<textarea rows={2} value={form.postMerge} disabled={busy} onChange={set("postMerge")} /></label>
      <label className={styles.field}>Install dependencies (optional)<input className={styles.input} value={form.install} disabled={busy} onChange={set("install")} /></label>
      <label className={styles.field}>Timeout in seconds (60–3600, blank for 15 minutes)<input className={styles.input} inputMode="numeric" value={form.timeout} disabled={busy} onChange={set("timeout")} /></label>
      <label className={styles.inline}><input type="checkbox" checked={form.link} disabled={busy} onChange={(event) => { const link = event.target.checked; setForm((current) => current && { ...current, link }); }} />If the lockfile matches, link the main workspace’s node_modules (Next.js projects always install)</label>
      <div className={styles.actions}>
        <button type="button" className={styles.primary} disabled={busy || !form.test.trim()} onClick={save}>Save check commands</button>
        <button type="button" disabled={busy} onClick={async () => { if (!dirty || await confirmAction("Discard check command changes?")) setForm(null); }}>Cancel</button>
      </div>
    </div>}
  </section>;
}

function TaskV1Details({ task, busy, onPatch }: { task: DevelopmentTaskRecord; busy: boolean; onPatch(patch: Partial<DevelopmentTaskRecord>): void }) {
  const done = task.checklist.filter((item) => item.done).length;
  return <>
    <p className={styles.dim}>Legacy task (single checklist).</p>
    <label className={styles.inline}>Task status<select aria-label="Task status" value={task.status} disabled={busy} onChange={(event) => onPatch({ status: event.target.value as DevTaskStatus })}>{STATUSES.map((status) => <option key={status} value={status}>{STATUS_LABELS[status]}</option>)}</select></label>
    {!!task.steps?.length && <section className={styles.section} aria-label="Development steps">
      <h3>Development steps · {task.steps.filter((step) => step.status === "completed").length}/{task.steps.length}</h3>
      {task.steps.map((step) => <label key={step.id} className={styles.check}><select aria-label={`Steps · ${step.text}`} value={step.status} disabled={busy} onChange={(event) => onPatch({ steps: task.steps!.map((item) => item.id === step.id ? { ...item, status: event.target.value as typeof step.status } : item) })}><option value="pending">Pending</option><option value="in_progress">In progress</option><option value="completed">Completed</option></select><span>{step.text}</span></label>)}
    </section>}
    <section className={styles.section} aria-label="Acceptance">
      <h3>{task.checklist.length ? `Acceptance progress · ${done}/${task.checklist.length} passed` : "Awaiting AI-defined criteria"}</h3>
      {task.checklist.map((item) => <label key={item.id} className={styles.check}><input type="checkbox" checked={item.done} disabled={busy} onChange={(event) => onPatch({ checklist: task.checklist.map((entry) => entry.id === item.id ? { ...entry, done: event.target.checked } : entry) })} /><span>{item.text}</span></label>)}
      <p className={styles.dim}>Checked items have verification evidence. Agent completion does not automatically pass acceptance.</p>
    </section>
    {task.nextAction && <p><strong>Next · </strong>{task.nextAction}</p>}
  </>;
}

function Documents({ cwd, task, tick, runner, setDirty, readOnly = false, request = null }: {
  cwd: string; task: DevTaskRecord; tick: number; runner: Runner; setDirty(dirty: boolean): void; readOnly?: boolean;
  /** Show this document (e.g. 完结总结 from the rulings section); a new `seq` asks again. */
  request?: { name: DocumentName; seq: number } | null;
}) {
  const scope = useWorkspaceScope();
  const { readJson, patchJson } = devTasksTabFor(scope);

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
    if (dirty && !await confirmAction("Discard unsaved changes to this document?")) return false;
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
    } catch (cause) { if (alive.current && !request.signal.aborted) setError(messageOf(cause, "Could not load development document")); }
    finally { if (controller.current === request) controller.current = null; }
  }, [editing, readJson, url]);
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

  return <section ref={section} className={styles.section} aria-label="Development documents">
    <h3>Documents</h3>
    <div className={styles.documentTabs} role="tablist" aria-label="Development documents">{names.map((item) => <button type="button" role="tab" key={item} aria-selected={item === name} disabled={runner.busy} onClick={() => select(item)}>{DOCUMENT_LABELS[item]}</button>)}</div>
    <div role="tabpanel" aria-label={DOCUMENT_LABELS[name]}>
      {error && <p className={styles.error} role="alert">{error}</p>}
      {!file && !error && <p className={styles.dim} role="status">Loading document…</p>}
      {file && <>
        <div className={styles.fileHeader}><code>{`dev-tasks/${task.id}/${name}.md`}</code><div className={styles.actions}>
          <button type="button" disabled={runner.busy || editing} onClick={() => actions.openFile(file.path)}><FileText size={13} />Open file</button>
          {!editing && !readOnly && <button type="button" disabled={runner.busy} onClick={() => setEditing(true)}>Edit document</button>}
        </div></div>
        {editing ? <>
          <textarea className={styles.editor} aria-label={`${DOCUMENT_LABELS[name]} body`} value={draft} onChange={(event) => setDraft(event.target.value)} disabled={runner.busy} spellCheck={false} />
          <div className={styles.actions}>
            <button type="button" className={styles.primary} disabled={runner.busy || !dirty} onClick={save}>Save document</button>
            <button type="button" disabled={runner.busy} onClick={readLatest}>Load latest version (keep draft)</button>
            <button type="button" disabled={runner.busy} onClick={async () => { if (!dirty || await confirmAction("Discard document changes?")) { setEditing(false); setDraft(file.content); } }}>Cancel editing</button>
          </div>
          <details className={styles.details}><summary>Compare with loaded disk version</summary><pre className={styles.pre}>{file.content}</pre></details>
        </> : <div className={styles.markdown}><MarkdownBody cwd={cwd}>{file.content || "*Empty document*"}</MarkdownBody></div>}
      </>}
    </div>
  </section>;
}

const devTasksTabFor = workspaceService(scope => {
  const { fetchJsonWithTimeout } = fetchJsonFor(scope);
  async function readJson<T>(url: string, signal?: AbortSignal): Promise<T> {
    const { response, body } = await fetchJsonWithTimeout<T & { error?: string }>(url, { cache: "no-store", signal });
    if (!response.ok) throw new RequestError(body?.error || `Load failed (${response.status})`, response.status);
    return body;
  }

  async function patchJson<T>(cwd: string, body: Record<string, unknown>): Promise<T> {
    const { response, body: data } = await fetchJsonWithTimeout<T & { error?: string }>("/api/development-tasks", {
      method: "PATCH", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, cwd }),
    });
    if (!response.ok) throw new RequestError(data?.error || `Save failed (${response.status})`, response.status);
    return data;
  }

  return { readJson, patchJson };
});
