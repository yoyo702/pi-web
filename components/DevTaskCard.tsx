"use client";

import { startVisiblePoll } from "@/lib/visible-poll";
import DevTaskRunState from "@/components/DevTaskRunState";
import DoorHelp from "@/components/DoorHelp";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Ellipsis, ListChecks } from "lucide-react";
import { useWorkspaceActions } from "@/components/workspace/WorkspaceActions";
import { DevTaskFlow } from "@/components/DevTaskFlow";
import { DevTaskTitleEdit } from "@/components/DevTaskTitleEdit";
import { ProductStatusDot } from "@/components/ProductStatus";
import { fetchJsonWithTimeout } from "@/lib/fetch-json";
import type { ModelListEntry } from "@/lib/model-display";
import type { ProductStatusId } from "@/lib/product-status";
import {
  DEV_TASK_STAGE_LABELS, devTaskBudgetExceeded, devTaskBudgetRaise, devTaskBudgetText, devTaskControls, devTaskPauseMarker, devTaskWakeStatusText, devTaskReviewAxes,
  devTaskRevisionPrompt, devTaskSpecProductStatus, devTaskSpecStatusLabel, devTaskUnreverted, devTaskWaitItems, devTasksForPiChat, stageOf,
  devTaskCancelText, devTaskConfirmFor, devTaskListApply, devTaskPendingConfirm, type DevTaskConfirmKind, type DevTaskPendingConfirm,
  devTaskCompleteErrorHint, devTaskCompleteState, devTaskFinalReviewStatus, devTaskRulingsWarningText, devTaskSpecDependencyText, devTaskSpecKindBadge, devTaskSummaryMarkers, devTaskSummaryText,
  type DevTaskConfig, type DevTaskDoor, type DevTaskList, type DevTaskRoleModel, type DevTaskRoles as Roles, type DraftDetail, type DraftRecord, type TaskV2Record,
} from "@/lib/dev-tasks-types";
import { recordTaskResult } from "@/lib/dev-tasks-last-result";
import { devTaskChatKey, publishDevTaskChatList, releaseDevTaskChatList } from "@/lib/dev-tasks-chat-store";
import styles from "./DevTaskCard.module.css";

interface Props {
  cwd: string;
  sessionId: string | null;
  active: boolean;
  /** `/api/models` modelList and thinking levels already loaded by the chat. */
  models?: ModelListEntry[];
  thinkingLevels?: Record<string, string[]>;
  /** The chat's current model and explicit thinking level; null when unknown. */
  mainModel?: DevTaskRoleModel | null;
}

const DOOR_LABEL: Record<DevTaskDoor, string> = { "one-way": "单向门", "two-way": "双向门" };
const lastSegment = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path;

interface SpecRow {
  id: string; title: string; done: number; total: number; door: DevTaskDoor; label: string; status: ProductStatusId; review: string | null; worktree: string | null;
  /** 文档 / 修复 (devTaskSpecKindBadge); the docs spec's title says it depends on every code spec. */
  badge: string | null; dependency: string | null;
}

const listUrl = (cwd: string) => `/api/development-tasks?cwd=${encodeURIComponent(cwd)}`;

const STALE_REFRESHED = "记录已被其他地方修改，已刷新，请重试";

/** `conflict`: the text shown for a 409; null shows the server's own message (task controls). */
async function patchTasks<T>(body: Record<string, unknown>, conflict: string | null = STALE_REFRESHED): Promise<{ body: T; error: null } | { body: null; error: string }> {
  try {
    const { response, body: result } = await fetchJsonWithTimeout<T & { error?: string }>("/api/development-tasks", {
      method: "PATCH", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    if (response.ok) return { body: result, error: null };
    const message = (typeof result?.error === "string" && result.error) || "保存失败";
    return { body: null, error: response.status === 409 && conflict !== null ? conflict : message };
  } catch { return { body: null, error: "保存失败，请检查网络后重试" }; }
}

type RevertResult = { task: TaskV2Record; reverted: { specId: string; sha: string; revertSha: string }[]; stopped?: { specId: string; sha: string; files: string[]; message: string } };
/** The outcome of a whole-task revert in one line (reverted commits, or where it stopped and why). */
function revertSummary(result: RevertResult): string {
  const done = result.reverted.length ? `已撤回 ${result.reverted.map((item) => `${item.specId}（${item.sha.slice(0, 10)}）`).join("、")}` : "没有撤回任何提交";
  if (!result.stopped) return `${done}。未推送。`;
  const files = result.stopped.files.length ? `；冲突文件：${result.stopped.files.join("、")}` : "";
  return `${done}；在 ${result.stopped.specId || result.stopped.sha.slice(0, 10)} 停下：${result.stopped.message}${files}。目标分支已回到撤回前的干净状态，未推送。`;
}

/** Kept-alive chat tabs must not retain a background file poller. */
export function DevTaskCard(props: Props) {
  return props.cwd && props.sessionId ? <LiveCard key={`${props.cwd}:${props.sessionId}`} {...props} /> : null;
}

function LiveCard({ cwd, sessionId, active, models = [], thinkingLevels = {}, mainModel = null }: Props) {
  const actions = useWorkspaceActions();
  const [list, setList] = useState<DevTaskList | null>(null);
  const [detail, setDetail] = useState<DraftDetail | null>(null);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const detailKey = useRef<string | null>(null);
  const refreshRef = useRef<() => void>(() => {});
  // Task controls: one write at a time; list reads that overlap a write are dropped (they may predate it).
  const [busy, setBusy] = useState(false);
  const [controlError, setControlError] = useState<string | null>(null);
  // A two-step confirmation belongs to the task it was opened for (devTaskConfirmFor).
  const [pending, setPending] = useState<DevTaskPendingConfirm | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [extra, setExtra] = useState("");
  const confirmId = useId();
  const abortRead = useRef<() => void>(() => {});
  const writing = useRef(false);
  const writes = useRef(0);
  const mounted = useRef(true);
  const menuRef = useRef<HTMLSpanElement>(null);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // The task dock above the composer reads this chat's list from here instead of polling itself.
  const chatKey = devTaskChatKey(cwd, sessionId);
  const published = useRef<DevTaskList | null>(null);
  useEffect(() => {
    if (!list) return;
    published.current = list;
    publishDevTaskChatList(chatKey, list);
  }, [chatKey, list]);
  // Clear only what this card published, so a second card for the same chat keeps its list.
  useEffect(() => () => { releaseDevTaskChatList(chatKey, published.current); published.current = null; }, [chatKey]);
  useEffect(() => {
    if (!menuOpen) return;
    const close = (event: Event) => {
      if (event instanceof KeyboardEvent ? event.key === "Escape" : !menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", close); };
  }, [menuOpen]);

  useEffect(() => {
    if (!active) return;
    let alive = true;
    let controller: AbortController | null = null;
    const refresh = async () => {
      if (document.hidden || controller || writing.current) return;
      const request = new AbortController();
      controller = request;
      const startedAt = writes.current;
      try {
        const { response, body } = await fetchJsonWithTimeout<DevTaskList>(listUrl(cwd), { cache: "no-store", signal: request.signal });
        if (!response.ok) throw new Error("Task read failed");
        if (!alive || startedAt !== writes.current) return;
        setList(body);
        setError(false);
        // Plan specs are only needed for the one draft shown. While the author/reviewer agents work,
        // plan.json changes without touching the draft record, so planning/reviewing drafts reload each tick.
        const { draft } = devTasksForPiChat(body, sessionId);
        const key = draft ? `${draft.id}:${draft.version}` : null;
        const working = draft?.state === "planning" || draft?.state === "reviewing";
        if (draft && (working || detailKey.current !== key)) {
          const result = await fetchJsonWithTimeout<DraftDetail>(`${listUrl(cwd)}&draftId=${encodeURIComponent(draft.id)}`, { cache: "no-store", signal: request.signal });
          if (!result.response.ok) throw new Error("Draft read failed");
          if (!alive) return;
          detailKey.current = key;
          setDetail(result.body);
        }
      } catch { if (alive && !request.signal.aborted) setError(true); }
      finally { if (controller === request) controller = null; }
    };
    refreshRef.current = () => void refresh();
    // A write supersedes the read in flight (it may predate the write), so its follow-up read is never skipped.
    abortRead.current = () => controller?.abort();
    void refresh();
    const stopPoll = startVisiblePoll(() => void refresh(), 5000, 30_000, () => {
      const { task, draft } = devTasksForPiChat(published.current, sessionId);
      return Boolean(task || draft);
    });
    const resume = () => void refresh();
    window.addEventListener("focus", resume);
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      alive = false;
      controller?.abort();
      refreshRef.current = () => {};
      abortRead.current = () => {};
      stopPoll();
      window.removeEventListener("focus", resume);
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [cwd, sessionId, active, retry]);

  const { draft, task } = devTasksForPiChat(list, sessionId);
  const taskId = task?.id ?? null;
  // Another task became this chat's current one: nothing opened for the previous task stays.
  useEffect(() => { setPending(null); setMenuOpen(false); setControlError(null); setExtra(""); }, [taskId]);

  const saveDraftRoles = useCallback(async (target: DraftRecord, roles: Roles) => {
    const result = await patchTasks<{ draft: DraftRecord }>({ action: "draft-roles", cwd, draftId: target.id, version: target.version, roles });
    if (result.body) setList((current) => current && { ...current, drafts: current.drafts.map((item) => item.id === result.body.draft.id ? result.body.draft : item) });
    refreshRef.current();
    return result.error;
  }, [cwd]);

  const saveDraftTitle = useCallback(async (target: DraftRecord, title: string) => {
    const result = await patchTasks<{ draft: DraftRecord }>({ action: "draft-title", cwd, draftId: target.id, version: target.version, title });
    if (result.body) setList((current) => current && { ...current, drafts: current.drafts.map((item) => item.id === result.body.draft.id ? result.body.draft : item) });
    refreshRef.current();
    return result.error;
  }, [cwd]);

  const saveDraftAutonomy = useCallback(async (target: DraftRecord, on: boolean) => {
    const result = await patchTasks<{ draft: DraftRecord }>({ action: "draft-autonomy", cwd, draftId: target.id, version: target.version, autonomy: on ? "hands-off" : "manual" });
    if (result.body) setList((current) => current && { ...current, drafts: current.drafts.map((item) => item.id === result.body.draft.id ? result.body.draft : item) });
    refreshRef.current();
    return result.error;
  }, [cwd]);

  const saveTaskRoles = useCallback(async (target: TaskV2Record, roles: Roles) => {
    const result = await patchTasks<{ task: TaskV2Record }>({ action: "task-roles", cwd, id: target.id, version: target.version, roles });
    if (result.body) setList((current) => current && { ...current, tasks: current.tasks.map((item) => item.id === result.body.task.id ? result.body.task : item) });
    refreshRef.current();
    return result.error;
  }, [cwd]);

  const setProjectDefault = useCallback(async (roles: Roles) => {
    let config: DevTaskConfig;
    try {
      const { response, body } = await fetchJsonWithTimeout<DevTaskConfig>(`${listUrl(cwd)}&config=1`, { cache: "no-store" });
      if (!response.ok) return "读取项目默认角色失败";
      config = body;
    } catch { return "读取项目默认角色失败"; }
    return (await patchTasks<{ config: DevTaskConfig }>({ action: "config", cwd, roles, version: config.version }, "项目默认角色刚被其他地方修改，请再试一次")).error;
  }, [cwd]);

  if (!active || (!draft && !task)) return null;

  const record = task ?? draft!;
  const stage = stageOf(record);
  const awaiting = !task && draft?.state === "awaiting_confirmation";
  const currentDetail = draft && detail?.draft.id === draft.id ? detail : null;
  const disputes = currentDetail?.disputes.length ?? 0;
  const items = task ? devTaskWaitItems(task, list?.drafts) : [];
  const waiting = (awaiting ? 1 : 0) + items.length;
  const controls = task ? devTaskControls(task) : null;
  const continueSpec = async (prompt: string) => {
    if (!task) return;
    const failure = await actions.insertPiDraft(prompt, task.mainSession.id);
    setNotice(failure ?? "接续提示已放入输入框，由你发送。");
  };
  /** A task control (same-origin PATCH, version-checked); the server's refusal is shown as it is. */
  const control = async <T extends { task?: TaskV2Record; draft?: DraftRecord },>(body: Record<string, unknown>, after?: (result: T) => void | Promise<void>) => {
    if (!task || writing.current) return;
    writing.current = true; writes.current++;
    abortRead.current();
    setBusy(true); setControlError(null); setMenuOpen(false);
    const result = await patchTasks<T>({ cwd, id: task.id, version: task.version, ...body }, null);
    writing.current = false; writes.current++;
    if (!mounted.current) return;
    setBusy(false);
    if (result.error !== null) setControlError(result.error);
    else {
      // The task and any new draft (改需求) are shown at once, before the follow-up read.
      setList((current) => devTaskListApply(current, result.body));
      setPending(null);
      await after?.(result.body);
    }
    refreshRef.current();
  };
  const confirmKind = devTaskConfirmFor(pending, taskId);
  const askConfirm = (kind: DevTaskConfirmKind) => { if (taskId) { setMenuOpen(false); setPending(devTaskPendingConfirm(kind, taskId)); } };
  const addBudget = () => {
    if (!task) return;
    const budget = devTaskBudgetRaise(task, extra);
    if (!budget) { setControlError("请输入要增加的调用次数（正整数）"); return; }
    void control({ action: "budget", budget }, () => setExtra(""));
  };
  const revise = () => void control<{ task: TaskV2Record; draft: DraftRecord }>({ action: "revise" }, async (result) => {
    if (!task) return;
    actions.openDevelopmentTask(cwd, { draftId: result.draft.id });
    const failure = await actions.insertPiDraft(devTaskRevisionPrompt(task, result.draft.id), task.mainSession.id);
    if (mounted.current) setNotice(failure ?? "已创建修订草稿，任务暂停；修订提示已放入输入框，写下要改的需求后由你发送。");
  });
  const revert = () => void control<RevertResult>({ action: "revert", confirm: true }, (result) => {
    const text = revertSummary(result);
    recordTaskResult(result.task.id, text);
    setNotice(text);
    // A fully reverted task leaves this card like a cancelled one: its result opens in the task tab.
    if (result.task.status === "reverted") actions.openDevelopmentTask(cwd, { taskId: result.task.id });
  });
  // A cancelled task leaves this card (it is no longer the chat's current task): its result opens in the task tab.
  const cancel = () => void control<{ task: TaskV2Record; jobs?: { cancelled: string[]; left: string[] } }>({ action: "cancel" }, (result) => {
    recordTaskResult(result.task.id, devTaskCancelText(result.jobs));
    actions.openDevelopmentTask(cwd, { taskId: result.task.id });
  });
  const unreverted = task ? devTaskUnreverted(task) : [];
  const over = task ? devTaskBudgetExceeded(task) : null;

  const rows: SpecRow[] = task
    ? task.specs.map((spec) => ({
      id: spec.id, title: spec.title, door: spec.door,
      done: spec.steps.filter((step) => step.status === "completed").length, total: spec.steps.length,
      label: devTaskSpecStatusLabel(spec), status: devTaskSpecProductStatus(spec.status),
      review: devTaskReviewAxes(spec), worktree: spec.worktree ? lastSegment(spec.worktree.path) : null,
      badge: devTaskSpecKindBadge(spec), dependency: devTaskSpecDependencyText(spec),
    }))
    : (currentDetail?.plan?.specs ?? []).map((spec) => ({
      id: spec.id, title: spec.title, door: spec.door, done: 0, total: spec.steps.length,
      label: awaiting ? "待确认" : draft?.state === "reviewing" ? "评审中" : "编写中", status: awaiting ? "approval" as const : "running" as const, review: null, worktree: null,
      badge: null, dependency: devTaskSpecDependencyText(spec),
    }));
  const finalStatus = task ? devTaskFinalReviewStatus(task) : null;
  const completeState = task ? devTaskCompleteState(task) : null;
  const rulingsWarning = task ? devTaskRulingsWarningText(task) : null;
  // The server's refusal stays verbatim; a target that moved after the review adds the re-review hint.
  const completeHint = controlError ? devTaskCompleteErrorHint(controlError) : null;
  const complete = () => void control<{ task: TaskV2Record }>({ action: "complete" }, (result) => {
    // A completed task leaves this card: its result opens in the task tab.
    recordTaskResult(result.task.id, "任务已确认完成。");
    actions.openDevelopmentTask(cwd, { taskId: result.task.id });
  });

  const marker = task ? devTaskPauseMarker(task) : null;
  const markers = task ? devTaskSummaryMarkers(task) : [];
  const summary = [record.title, stage ? DEV_TASK_STAGE_LABELS[stage] : null, ...markers, waiting ? `等你处理 ${waiting}` : null].filter(Boolean).join(" · ");
  const resumeTitle = task?.paused?.reason === "budget" ? "预算已用完：加预算后任务自动继续" : task?.paused?.reason === "revision" ? "需求修订中：确认或放弃修订草稿后任务继续" : undefined;

  return <section className={styles.root} aria-label="任务" data-expanded={expanded ? "true" : "false"}>
    <button type="button" className={styles.mobileSummary} aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
      <ListChecks size={13} /><span>{summary}</span>{expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
    </button>
    <div className={styles.body}>
      {task && <DevTaskRunState task={task} drafts={list?.drafts} busy={busy} onNudge={() => void control({ action: "wake" })} />}
      <div className={styles.heading}>
        <span className={styles.title}><ListChecks size={14} />{!task && draft ? <DevTaskTitleEdit key={draft.id} title={draft.title} onSave={(title) => saveDraftTitle(draft, title)} /> : <strong>{record.title}</strong>}{marker && <span className={styles.marker}>{marker}</span>}</span>
        <span className={styles.headingActions}>
          {!task && draft && !draft.revisionOf && <label className={styles.switch} title="打开后：方案评审完自动确认、单向门通过审查后自动通过、做完自动完成，你不用再点任何东西。预算用完、受阻、冲突、审查未通过仍会停下等你，永远不会 push。单向门是不可逆的改动，打开前请确认。">
            <input type="checkbox" role="switch" checked={draft.autonomy === "hands-off"} disabled={busy}
              onChange={(event) => void saveDraftAutonomy(draft, event.target.checked).then((error) => { if (error) setControlError(error); })} />无人介入
          </label>}
          {task && controls && <span className={styles.controls} role="group" aria-label="任务控制">
            <label className={styles.switch} title="打开后：方案评审完自动确认、单向门通过审查后自动通过、做完自动完成，你不用再点任何东西。预算用完、受阻、冲突、审查未通过仍会停下等你，永远不会 push。单向门是不可逆的改动，打开前请确认。">
              <input type="checkbox" role="switch" checked={task.autonomy === "hands-off"} disabled={busy || !controls.canCancel}
                onChange={(event) => void control({ action: "task-autonomy", autonomy: event.target.checked ? "hands-off" : "manual" })} />无人介入
            </label>
            <label className={styles.switch} title="开启时，子 Agent 结束或你在卡片上操作后会自动唤醒主聊天继续推进">
              <input type="checkbox" role="switch" checked={task.autoAdvance} disabled={busy || !controls.canToggleAdvance}
                onChange={(event) => void control({ action: "auto-advance", value: event.target.checked })} />自动推进
            </label>
            {task.paused
              ? <button type="button" className={styles.control} disabled={busy || !controls.canResume} title={resumeTitle} onClick={() => void control({ action: "resume" })}>继续</button>
              : <button type="button" className={styles.control} disabled={busy || !controls.canPause} title="暂停后不再派发新工作、不再唤醒；运行中的子 Agent 会跑完" onClick={() => void control({ action: "pause" })}>暂停</button>}
            <button type="button" className={styles.control} disabled={busy || !controls.canCancel} onClick={() => askConfirm("cancel")}>取消</button>
            <span className={styles.menuWrap} ref={menuRef}>
              <button type="button" className={styles.control} aria-label="更多任务操作" aria-haspopup="menu" aria-expanded={menuOpen} disabled={busy} onClick={() => setMenuOpen((value) => !value)}><Ellipsis size={13} /></button>
              {menuOpen && <span className={styles.menu} role="menu">
                <button type="button" role="menuitem" disabled={!controls.canRevise} title={controls.canRevise ? "新建修订草稿；修订确认或放弃前任务暂停" : "任务已结束或已有修订进行中"} onClick={revise}>改需求</button>
                <button type="button" role="menuitem" disabled={!controls.canRevert} title={controls.canRevert ? "先停止运行中的子 Agent，再按合并逆序撤回已合并的提交" : "没有可撤回的合并提交、没有锁定的目标分支，或有子 Spec 正在准备或合并"} onClick={() => askConfirm("revert")}>整体撤回</button>
              </span>}
            </span>
          </span>}
          <button type="button" className={styles.link} onClick={() => actions.openDevelopmentTask(cwd)}>历史任务 · 文档</button>
        </span>
      </div>
      {task && confirmKind === "cancel" && <div className={styles.confirm} role="group" aria-labelledby={`${confirmId}-cancel`} data-testid="dev-task-card-confirm-cancel" data-task-id={task.id}>
        <span id={`${confirmId}-cancel`}>取消任务？运行中的子 Agent 会被停止，任务变为只读，不能恢复；worktree 和分支保留。</span>
        <span className={styles.waitActions}>
          <button type="button" className={styles.danger} disabled={busy || !controls?.canCancel} onClick={cancel}>确认取消</button>
          <button type="button" className={styles.link} disabled={busy} onClick={() => setPending(null)}>不取消</button>
        </span>
      </div>}
      {task && confirmKind === "revert" && <div className={styles.confirm} role="group" aria-labelledby={`${confirmId}-revert`} data-testid="dev-task-card-confirm-revert" data-task-id={task.id}>
        <span id={`${confirmId}-revert`}>整体撤回是单向操作，不能撤销：按合并逆序，对每个已合并子 Spec 的提交执行 git revert（{unreverted.map((spec) => spec.id).join("、") || "无"}）。目标分支需要已检出且干净，遇到冲突会中止并停下；不会推送。</span>
        <span className={styles.waitActions}>
          <button type="button" className={styles.danger} disabled={busy || !controls?.canRevert} onClick={revert}>确认整体撤回</button>
          <button type="button" className={styles.link} disabled={busy} onClick={() => setPending(null)}>不撤回</button>
        </span>
      </div>}
      {controlError && <div role="alert" className={styles.controlError}>{controlError}{completeHint && <span className={styles.hint}>{completeHint}</span>}<button type="button" className={styles.link} onClick={() => setControlError(null)}>关闭</button></div>}
      <DevTaskFlow
        key={record.id}
        record={record}
        models={models}
        thinkingLevels={thinkingLevels}
        mainModel={mainModel}
        onSave={(roles) => task ? saveTaskRoles(task, roles) : saveDraftRoles(draft!, roles)}
        onSetDefault={setProjectDefault}
      />
      {task && <p className={styles.budget} data-over={over?.calls || over?.cost ? "true" : undefined}>
        预算：{devTaskBudgetText(task)}{task.usageWarning ? <span className={styles.dim} title={task.usageWarning}> · 用量读取异常</span> : null}
      </p>}
      {task && devTaskWakeStatusText(task) && <p className={styles.budget} role="status" data-wake={task.wakeStatus?.state}>{devTaskWakeStatusText(task)}</p>}
      {error && <div role="status" className={styles.error}>任务进度暂未更新，显示上次记录。<button type="button" className={styles.link} onClick={() => setRetry((value) => value + 1)}>重试</button></div>}
      {awaiting && <div className={styles.wait} role="status">
        <span>⚠ 等你处理：方案待你确认{disputes ? `（${disputes} 个分歧待裁决）` : ""}</span>
        <button type="button" className={styles.primary} onClick={() => actions.openDevelopmentTask(cwd, { draftId: draft!.id })}>查看并确认</button>
      </div>}
      {task && items.map((item) => {
        const open = (target: { specId?: string; section?: "final-review" } = {}) => actions.openDevelopmentTask(cwd, { taskId: task.id, ...target });
        let buttons;
        switch (item.kind) {
          case "approve": buttons = <button type="button" className={styles.primary} onClick={() => open({ specId: item.specId })}>查看并通过</button>; break;
          case "spec": buttons = <>
            <button type="button" className={styles.link} onClick={() => open({ specId: item.specId })}>处理</button>
            <button type="button" className={styles.primary} onClick={() => void continueSpec(item.prompt!)}>继续</button>
          </>; break;
          case "budget": buttons = over?.calls
            ? <>
              <input className={styles.number} type="number" inputMode="numeric" min={1} step={1} placeholder="次数" aria-label="增加的调用次数" value={extra} disabled={busy}
                onChange={(event) => setExtra(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") addBudget(); }} />
              <button type="button" className={styles.primary} disabled={busy || !extra.trim()} onClick={addBudget}>加预算</button>
            </>
            // Only the cost limit is used up: both limits are edited in the task tab.
            : <button type="button" className={styles.primary} onClick={() => open()}>调整预算</button>;
            break;
          case "revision": buttons = <button type="button" className={styles.primary} disabled={!item.draftId} onClick={() => actions.openDevelopmentTask(cwd, { draftId: item.draftId })}>打开修订草稿</button>; break;
          case "revision-gone": buttons = <button type="button" className={styles.primary} disabled={busy} onClick={() => void control({ action: "resume" })}>继续</button>; break;
          case "dropped-merged": buttons = <button type="button" className={styles.primary} disabled={busy || !controls?.canRevert} onClick={() => askConfirm("revert")}>整体撤回</button>; break;
          case "partial-revert": buttons = <button type="button" className={styles.primary} disabled={busy || !controls?.canRevert} onClick={() => askConfirm("revert")}>继续撤回</button>; break;
          // 按现状接受 needs a reason and a second confirmation: it lives in the task tab's final review section.
          case "final-review": buttons = <button type="button" className={styles.primary} data-testid="dev-task-card-open-final-review" data-task-id={task.id} onClick={() => open({ section: "final-review" })}>查看审查</button>; break;
          default: buttons = <button type="button" className={styles.primary} onClick={() => open()}>处理</button>;
        }
        return <div key={item.key} className={styles.wait} role="status">
          <span className={styles.waitText} title={item.text}>⚠ 等你处理：{item.text}</span>
          <span className={styles.waitActions}>{buttons}</span>
        </div>;
      })}
      {notice && <div role="status" className={styles.saved}>{notice}<button type="button" className={styles.link} onClick={() => setNotice(null)}>关闭</button></div>}
      {rows.length > 0 && <details className={styles.specs} open>
        <summary>子 Spec（{rows.length}）</summary>
        <DoorHelp />
        <table>
          <thead><tr><th scope="col">子 Spec</th><th scope="col">步骤</th><th scope="col" title="最新一轮代码审查：Spec 符合度 / 代码规范">审查</th><th scope="col">门类</th><th scope="col">状态</th></tr></thead>
          <tbody>{rows.map((row, index) => <tr key={row.id} data-spec-id={row.id}>
            <td className={styles.specName} title={[row.title, row.dependency].filter(Boolean).join(" · ")}>
              {row.badge && <span className={styles.kind} data-testid="dev-task-card-spec-kind" data-spec-id={row.id}>{row.badge}</span>}{index + 1}. {row.title}
            </td>
            <td><span className={styles.bar} role="progressbar" aria-label={`${row.title} 步骤`} aria-valuemin={0} aria-valuemax={row.total} aria-valuenow={row.done}><i style={{ width: row.total ? `${row.done / row.total * 100}%` : 0 }} /></span><small>{row.done}/{row.total}</small></td>
            <td className={row.review ? undefined : styles.dim} title={row.review ? "最新一轮代码审查" : "还没有代码审查"}>{row.review ?? "—"}</td>
            <td><span className={styles.door} data-door={row.door}>{DOOR_LABEL[row.door]}</span></td>
            <td className={styles.status}><ProductStatusDot status={row.status} size={6} title={row.label} /><span>{row.label}</span>{row.worktree && <small className={styles.worktree} title={`worktree：${row.worktree}`}>{row.worktree}</small>}</td>
          </tr>)}</tbody>
        </table>
      </details>}
      {task && finalStatus && <div className={styles.finalRow} role="group" aria-label="整体审查" data-testid="dev-task-card-final-review" data-task-id={task.id} data-final-status={finalStatus.status}>
        <span className={styles.status}>
          <b>整体审查</b><ProductStatusDot status={finalStatus.status} size={6} title={finalStatus.label} /><span>{finalStatus.label}</span>
          {finalStatus.round && <small className={styles.dim}>{finalStatus.round}</small>}
        </span>
        <button type="button" className={styles.link} aria-label="查看整体审查记录" data-testid="dev-task-card-final-review-records" data-task-id={task.id}
          onClick={() => actions.openDevelopmentTask(cwd, { taskId: task.id, section: "final-review" })}>审查记录</button>
      </div>}
      {/* Tasks without a final review keep completing from the task tab only, as before. */}
      {task?.finalReview && completeState?.show && <div className={styles.completeRow} data-testid="dev-task-card-complete" data-task-id={task.id}>
        <button type="button" className={styles.primary} disabled={busy || !completeState.enabled} onClick={complete}
          aria-describedby={completeState.reason ? `${confirmId}-complete-reason` : undefined}>确认完成</button>
        {completeState.reason && <span id={`${confirmId}-complete-reason`} className={styles.dim}>{completeState.reason}</span>}
      </div>}
      {task && (finalStatus || task.rulings?.length || rulingsWarning) && <details className={styles.extra} data-testid="dev-task-card-rulings" data-task-id={task.id}>
        <summary>主 Agent 裁定清单（{task.rulings?.length ?? 0}）{finalStatus ? ` · ${devTaskSummaryText(task)}` : ""}</summary>
        {rulingsWarning && <p className={styles.warning} role="note">{rulingsWarning}</p>}
        {task.rulings?.length ? <ol className={styles.rulings}>{task.rulings.map((item) => <li key={item.id}>
          <span className={styles.rulingText}>{item.decision}</span>
          <span className={styles.dim}>理由：{item.reason}</span>
          <span className={styles.dim}>代价：{item.cost}</span>
        </li>)}</ol> : !rulingsWarning && <p className={styles.dim}>主 Agent 还没有记录裁定。</p>}
        {finalStatus && <p className={styles.dim} data-summary-written={task.summaryWritten ? "true" : "false"}>{devTaskSummaryText(task)}（summary.md，在任务标签的“完结总结”中查看）</p>}
      </details>}
      {!task && draft?.state === "planning" && !rows.length && <p className={styles.dim}>方案编写正在编写子 Spec…</p>}
    </div>
  </section>;
}
