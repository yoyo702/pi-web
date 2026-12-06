"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, FileText, MessagesSquare, RefreshCw } from "lucide-react";
import { MarkdownBody } from "@/components/MarkdownBody";
import { useWorkspaceActions } from "@/components/workspace/WorkspaceActions";
import { ProductStatusDot } from "@/components/ProductStatus";
import { fetchJsonWithTimeout } from "@/lib/fetch-json";
import {
  DEV_TASK_ROLES, DEV_TASK_ROLE_LABELS, DEV_TASK_SPEC_STATUS_LABELS, DEV_TASK_STAGE_LABELS, devTaskCompletable, devTaskContinuePrompt, devTaskPlanningPrompt, devTaskReviewAxes,
  devTaskSpecProductStatus, devTaskSpecPrompt, devTaskSpecStatusLabel, stageOf,
  type DevTaskDoor, type DevTaskList, type DevTaskRecord, type DevTaskRoles, type DevTaskStatus, type DevelopmentTaskRecord,
  type Dispute, type DraftDetail, type DraftRecord, type DraftState, type PlanChecks, type PlanSpec, type Review, type TaskSpec, type TaskSpecJob,
  type TaskSpecIssueRecord, type TaskSpecJobPhase, type TaskSpecReviewIssue, type TaskV2Record, devTaskIssueCount,
} from "@/lib/dev-tasks-types";
import { EMPTY_CHOICES, allTicked, confirmBlockers, confirmConflictKind, confirmPayload, finalDoor, mergeChoicesAfterReload, tickedCount, type ConfirmChoices } from "@/lib/dev-tasks-confirm";
import type { DevTasksTab as DevTasksTabState } from "@/lib/workspace/tabs";
import styles from "./DevTasksTab.module.css";

type Target = { taskId?: string; draftId?: string; specId?: string };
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
const STATUS_LABELS: Record<DevTaskStatus, string> = { planned: "待开始", in_progress: "开发中", blocked: "受阻", review: "待验收", completed: "已完成" };
const STATUSES = Object.keys(STATUS_LABELS) as DevTaskStatus[];
const DOOR_LABELS: Record<DevTaskDoor, string> = { "one-way": "单向门", "two-way": "双向门" };
const SIZE_LABELS = { small: "小型", full: "完整" } as const;
const SEVERITY_LABELS = { critical: "严重", important: "重要", minor: "次要" } as const;
const FILE_ACTION_LABELS = { create: "新建", modify: "修改", test: "测试" } as const;
const DOCUMENTS = ["requirements", "plan-review", "research", "progress", "summary"] as const;
type DocumentName = typeof DOCUMENTS[number];
const DOCUMENT_LABELS: Record<DocumentName, string> = { requirements: "需求与验收", "plan-review": "方案评审", research: "调查与方案", progress: "进度与验证", summary: "完结总结" };
const OPEN_DRAFT_STATES: ReadonlySet<DraftState> = new Set(["aligning", "planning", "reviewing", "awaiting_confirmation"]);

const roleText = (roles: DevTaskRoles | undefined) => DEV_TASK_ROLES.map((role) => {
  const value = roles?.[role];
  return `${DEV_TASK_ROLE_LABELS[role]}：${value ? `${value.provider}/${value.model} · ${value.thinkingLevel}` : "主聊天模型"}`;
});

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
    finally { mutating.current = false; if (alive.current) { setBusy(false); void refresh(); } }
  }, [refresh]);
  const runner: Runner = { busy, run };

  /** Navigation after a finished mutation: the user already decided, so no busy/unsaved checks. */
  const go = (next: Target) => {
    setDirty(false); setError(null); setNotice(null);
    target.current = next.taskId ?? null;
    onNavigate(next);
  };
  const navigate = (target: Target) => {
    if (busy || (dirty && !window.confirm("有尚未保存的内容，放弃这些修改？"))) return;
    go(target);
  };
  const insertPi = async (prompt: string, success: string, sessionId?: string) => {
    const failure = await onInsertPiDraft(prompt, sessionId);
    if (alive.current) setNotice(failure ?? success);
  };
  const plan = () => {
    if (busy || (dirty && !window.confirm("有尚未保存的内容，放弃这些修改？"))) return;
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
      {!selected && <TaskList list={list} loading={!list && !readError} onOpen={navigate} />}
      {tab.draftId && <DraftView key={tab.draftId} cwd={cwd} draftId={tab.draftId} listDraft={listDraft} listLoaded={Boolean(list)} tick={tick} runner={runner}
        setDirty={setDirty} onNavigate={navigate} onLeave={go} onConfirmed={(created) => {
          actions.refreshFiles();
          go({ taskId: created.id });
          void insertPi(devTaskContinuePrompt(created), "方案已确认，任务已生成；接续提示已放入该任务主聊天的 Pi 输入框，由你发送。", created.mainSession.id);
        }} />}
      {tab.taskId && (task
        ? <TaskView key={task.id} cwd={cwd} task={task} focusSpec={tab.specId} tick={tick} runner={runner} setDirty={setDirty}
          onContinue={(record) => void insertPi(devTaskContinuePrompt(record), "接续提示已放入该任务主聊天的 Pi 输入框，由你发送。", record.mainSession.id)}
          onContinueSpec={(record, spec) => void insertPi(devTaskSpecPrompt(record, spec), `子 Spec ${spec.id} 的接续提示已放入该任务主聊天的 Pi 输入框，由你发送。`, record.mainSession.id)} />
        : listCurrent ? <div className={styles.empty}><p>任务已被移动或删除。</p><button type="button" onClick={() => navigate({})}>返回任务列表</button></div>
        : !readError && <p className={styles.dim} role="status">正在读取任务…</p>)}
    </div>
    <footer className={styles.footer}><code>{list?.directory ?? `${cwd}/dev-tasks`}</code><span>本地记录 · 不通过 Git 同步</span></footer>
  </div>;
}

function TaskList({ list, loading, onOpen }: { list: DevTaskList | null; loading: boolean; onOpen(target: Target): void }) {
  if (loading) return <p className={styles.dim} role="status">正在读取任务…</p>;
  if (!list) return null;
  const drafts = list.drafts.filter((draft) => OPEN_DRAFT_STATES.has(draft.state)).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return <>
    {drafts.length > 0 && <section className={styles.section} aria-label="进行中的草稿">
      <h3>草稿</h3>
      {drafts.map((draft) => <button type="button" key={draft.id} className={styles.row} onClick={() => onOpen({ draftId: draft.id })}>
        <strong>{draft.title}</strong>
        <span data-attention={draft.state === "awaiting_confirmation" ? "true" : undefined}>{DRAFT_STATE_LABELS[draft.state]}</span>
      </button>)}
    </section>}
    <section className={styles.section} aria-label="任务列表">
      <h3>任务</h3>
      {!list.tasks.length && <p className={styles.dim}>在 Pi 聊天中规划并确认方案后，任务会出现在这里。</p>}
      {list.tasks.map((task) => <button type="button" key={task.id} className={styles.row} onClick={() => onOpen({ taskId: task.id })}>
        <strong>{task.title}</strong><span>{taskSummary(task)}</span>
      </button>)}
    </section>
    {list.warnings.map((warning) => <p key={warning} className={styles.warning}>{warning}</p>)}
  </>;
}

function taskSummary(task: DevTaskRecord): string {
  if (task.schemaVersion === 2) {
    const stage = stageOf(task);
    const done = task.specs.filter((spec) => spec.status === "completed" || spec.status === "merged").length;
    const waiting = task.specs.filter((spec) => spec.status === "awaiting_approval").length;
    return [STATUS_LABELS[task.status], stage ? DEV_TASK_STAGE_LABELS[stage] : null, `子 Spec ${done}/${task.specs.length}`, waiting ? `等你审 ${waiting}` : null].filter(Boolean).join(" · ");
  }
  const done = task.checklist.filter((item) => item.done).length;
  return `${STATUS_LABELS[task.status]} · ${task.checklist.length ? `${done}/${task.checklist.length} 项通过` : "待 AI 梳理"} · 旧版任务${task.legacy ? " · 只读" : ""}`;
}

// ---- Drafts ----

function DraftView({ cwd, draftId, listDraft, listLoaded, tick, runner, setDirty, onNavigate, onLeave, onConfirmed }: {
  cwd: string; draftId: string; listDraft: DraftRecord | null; listLoaded: boolean; tick: number; runner: Runner;
  setDirty(dirty: boolean): void; onNavigate(target: Target): void; onLeave(target: Target): void; onConfirmed(task: TaskV2Record): void;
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
  const abandon = () => {
    if (!window.confirm(`放弃草稿“${draft.title}”？草稿目录会被删除，无法恢复。`)) return;
    void runner.run(async () => {
      await patchJson(cwd, { action: "abandon", draftId: draft.id, version: draft.version });
      onLeave({});
    });
  };

  if (draft.state === "awaiting_confirmation") {
    return <ConfirmView key={draft.id} cwd={cwd} detail={detail} stale={stale} readError={readError} missing={missing} runner={runner} setDirty={setDirty} reload={load} onAbandon={abandon} onLeave={onLeave} onConfirmed={onConfirmed} />;
  }
  return <div className={styles.stack}>
    <div className={styles.titleRow}><h2>{draft.title}</h2><span className={styles.badge}>{DRAFT_STATE_LABELS[draft.state]}</span></div>
    {readError && <p className={styles.error} role="alert">{readError}</p>}
    <ul className={styles.plainList}>{roleText(draft.roles).map((line) => <li key={line}>{line}</li>)}</ul>
    {draft.state === "aligning" && <p className={styles.dim}>正在聊天中对齐需求；方案写好并评审后会在这里等你确认。</p>}
    {draft.state === "planning" && <p className={styles.dim}>方案作者正在编写子 Spec…</p>}
    {draft.state === "reviewing" && <p className={styles.dim}>评审角色正在审阅方案…</p>}
    {draft.state === "confirmed" && draft.taskId && <button type="button" onClick={() => onNavigate({ taskId: draft.taskId })}>查看生成的任务</button>}
    {detail.plan && <PlanSummary detail={detail} />}
    {detail.plan?.specs.map((spec, index) => <SpecPreview key={spec.id} spec={spec} index={index} />)}
    <ReviewRounds review={detail.review} />
    {OPEN_DRAFT_STATES.has(draft.state) && <div className={styles.actions}><button type="button" className={styles.danger} disabled={runner.busy} onClick={abandon}>放弃草稿</button></div>}
  </div>;
}

function PlanSummary({ detail }: { detail: DraftDetail }) {
  const plan = detail.plan!;
  return <section className={styles.section} aria-label="方案概要">
    <h3>方案概要</h3>
    <p>规模：{SIZE_LABELS[plan.size] ?? plan.size} · {plan.specs.length} 个子 Spec</p>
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

function SpecBody({ spec }: { spec: PlanSpec }) {
  return <>
    <dl className={styles.fields}>
      <dt>目标</dt><dd>{spec.goal}</dd>
      <dt>范围</dt><dd>{spec.scope}</dd>
      {spec.dependsOn.length > 0 && <><dt>依赖</dt><dd>{spec.dependsOn.join("、")}</dd></>}
      <dt>Files</dt><dd><ul className={styles.plainList}>{spec.files.map((file, index) => <li key={`${file.path}:${index}`}><span className={styles.tag}>{FILE_ACTION_LABELS[file.action] ?? file.action}</span><code>{file.path}</code></li>)}</ul></dd>
      <dt>Interfaces</dt><dd>
        {spec.interfaces.consumes.length > 0 && <p>使用：{spec.interfaces.consumes.join("；")}</p>}
        {spec.interfaces.produces.length > 0 && <p>提供：{spec.interfaces.produces.join("；")}</p>}
        {!spec.interfaces.consumes.length && !spec.interfaces.produces.length && <p className={styles.dim}>无</p>}
      </dd>
    </dl>
    {spec.acceptance.length > 0 && <details className={styles.details}><summary>验收条件（{spec.acceptance.length}）</summary><ul className={styles.plainList}>{spec.acceptance.map((item) => <li key={item}>{item}</li>)}</ul></details>}
  </>;
}

function SpecPreview({ spec, index }: { spec: PlanSpec; index: number }) {
  return <section className={styles.card} aria-label={`子 Spec ${spec.title}`}>
    <div className={styles.titleRow}><h4>{index + 1}. {spec.title}</h4><span className={styles.door} data-door={spec.door}>{DOOR_LABELS[spec.door]}</span></div>
    <SpecBody spec={spec} />
    {spec.testCases.length > 0 && <details className={styles.details}><summary>测试用例（{spec.testCases.length}）</summary><ul className={styles.plainList}>{spec.testCases.map((item) => <li key={item.id}><TestCaseText testCase={item} /></li>)}</ul></details>}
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

function ConfirmView({ cwd, detail, stale, readError, missing, runner, setDirty, reload, onAbandon, onLeave, onConfirmed }: {
  cwd: string; detail: DraftDetail; stale: boolean; readError: string | null; missing: boolean; runner: Runner; setDirty(dirty: boolean): void;
  reload(): Promise<DraftDetail | null>; onAbandon(): void; onLeave(target: Target): void; onConfirmed(task: TaskV2Record): void;
}) {
  const plan = detail.plan;
  const [choices, setChoices] = useState<ConfirmChoices>(EMPTY_CHOICES);
  /** Server message of the last 409, kept until a successful reload. */
  const [conflict, setConflict] = useState<string | null>(null);
  const changed = Object.keys(choices.doors).length > 0 || Object.values(choices.ticks).some((ids) => ids.length > 0) || Object.values(choices.rulings).some((text) => text.trim());
  useEffect(() => { setDirty(changed); }, [changed, setDirty]);
  useEffect(() => () => setDirty(false), [setDirty]);

  const specs = plan?.specs ?? [];
  const blockers = confirmBlockers(detail, choices);
  const conflictKind = conflict ? confirmConflictKind(conflict) : null;

  const toggle = (specId: string, caseId: string, on: boolean) => setChoices((current) => {
    const ids = new Set(current.ticks[specId] ?? []);
    if (on) ids.add(caseId); else ids.delete(caseId);
    return { ...current, ticks: { ...current.ticks, [specId]: [...ids] } };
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
    setChoices((current) => mergeChoicesAfterReload(current, next));
    setConflict(null);
  };
  const confirm = () => {
    if (blockers.length || !plan) return;
    void runner.run(async () => {
      try {
        const result = await patchJson<{ task: TaskV2Record }>(cwd, { action: "confirm", draftId: detail.draft.id, version: detail.draft.version, ...confirmPayload(detail, choices) });
        setDirty(false);
        onConfirmed(result.task);
      } catch (cause) {
        if (cause instanceof RequestError && cause.status === 409) { setConflict(cause.message); return; }
        throw cause;
      }
    });
  };
  const sendBack = () => {
    if (!window.confirm("把方案打回重新评审？作者和评审会再处理一轮，你在这里的勾选和裁决不会保存。")) return;
    void runner.run(async () => {
      try { await patchJson(cwd, { action: "draft-state", draftId: detail.draft.id, version: detail.draft.version, state: "reviewing" }); }
      catch (cause) { if (cause instanceof RequestError && cause.status === 409) { setConflict(cause.message); return; } throw cause; }
      setDirty(false);
      await reload();
    });
  };

  const reloadButton = <button type="button" disabled={runner.busy} onClick={() => void runner.run(reloadPlan)}>重新载入</button>;
  return <div className={styles.stack}>
    <div className={styles.titleRow}><h2>{detail.draft.title}</h2><span className={styles.badge} data-attention="true">待你确认</span></div>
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
      <span>方案已被更新，重新载入后核对。</span>{reloadButton}
    </div>}
    {plan && <PlanSummary detail={detail} />}
    {specs.map((spec, index) => {
      const door = finalDoor(spec, choices);
      return <section key={spec.id} className={styles.card} aria-label={`子 Spec ${spec.title}`}>
        <div className={styles.titleRow}><h4>{index + 1}. {spec.title}</h4>
          <label className={styles.inline}>门类<select aria-label={`${spec.title} 门类`} value={door} disabled={runner.busy} onChange={(event) => setDoor(spec, event.target.value as DevTaskDoor)}><option value="one-way">单向门</option><option value="two-way">双向门</option></select></label>
        </div>
        {spec.doorReason && <p className={styles.dim}>AI 判断：{DOOR_LABELS[spec.door]}，{spec.doorReason}</p>}
        <SpecBody spec={spec} />
        <div className={styles.testCases}>
          <strong>测试用例 · {tickedCount(spec, choices)}/{spec.testCases.length} 通过{door === "one-way" ? (allTicked(spec, choices) ? "" : "（单向门需逐个通过）") : "（双向门可跳过）"}</strong>
          {spec.testCases.map((item) => <label key={item.id} className={styles.check}>
            <input type="checkbox" checked={choices.ticks[spec.id]?.includes(item.id) ?? false} disabled={runner.busy} onChange={(event) => toggle(spec.id, item.id, event.target.checked)} aria-label={`通过测试用例 ${item.id}`} />
            <TestCaseText testCase={item} />
          </label>)}
          {!spec.testCases.length && <p className={styles.dim}>没有测试用例。</p>}
        </div>
      </section>;
    })}
    <ReviewRounds review={detail.review} />
    {detail.disputes.length > 0 && <section className={styles.section} aria-label="分歧">
      <h3>分歧（{detail.disputes.length}）</h3>
      {detail.disputes.map((item: Dispute) => <div key={item.id} className={styles.card}>
        <p><span className={styles.tag} data-severity={item.severity}>{SEVERITY_LABELS[item.severity]}</span><code>{item.id}</code>：{item.text}</p>
        {item.lastReply && <p className={styles.reply}>作者{item.lastReply.action === "changed" ? "已修改" : "反驳"}：{item.lastReply.note}</p>}
        <label className={styles.field}>你的裁决（必填）<textarea rows={2} maxLength={2000} value={choices.rulings[item.id] ?? ""} disabled={runner.busy} onChange={(event) => { const value = event.target.value; setChoices((current) => ({ ...current, rulings: { ...current.rulings, [item.id]: value } })); }} /></label>
      </div>)}
    </section>}
    <div className={styles.confirmBar}>
      {blockers.length > 0 && <ul className={styles.blockers} aria-label="尚未满足的条件">{blockers.map((item) => <li key={item}>{item}</li>)}</ul>}
      <div className={styles.actions}>
        <button type="button" className={styles.primary} disabled={runner.busy || missing || blockers.length > 0 || Boolean(conflict)} onClick={confirm}>确认方案</button>
        <button type="button" disabled={runner.busy || missing} onClick={sendBack}>打回重新评审</button>
        <button type="button" className={styles.danger} disabled={runner.busy || missing} onClick={onAbandon}>放弃草稿</button>
      </div>
      <p className={styles.dim}>确认后生成正式任务，并把接续提示放入该任务主聊天的 Pi 输入框；不会自动发送。</p>
    </div>
  </div>;
}

// ---- Tasks ----

function TaskView({ cwd, task, focusSpec, tick, runner, setDirty, onContinue, onContinueSpec }: {
  cwd: string; task: DevTaskRecord; focusSpec?: string; tick: number; runner: Runner; setDirty(dirty: boolean): void;
  onContinue(task: TaskV2Record): void; onContinueSpec(task: TaskV2Record, spec: TaskSpec): void;
}) {
  const [conflict, setConflict] = useState<string | null>(null);
  // Documents and the checks form edit independently; either one keeps the tab dirty.
  const [documentDirty, setDocumentDirty] = useState(false);
  const [checksDirty, setChecksDirty] = useState(false);
  useEffect(() => { setDirty(documentDirty || checksDirty); }, [documentDirty, checksDirty, setDirty]);
  const write: Write = (body, after) => void runner.run(async () => {
    setConflict(null);
    try { await patchJson(cwd, body); }
    catch (cause) { if (cause instanceof RequestError && cause.status === 409) { setConflict("任务刚被其他地方修改，已重新读取，请核对后再改。"); return; } throw cause; }
    after?.();
  });
  const readOnly = task.schemaVersion === 1 && task.legacy === true;
  return <div className={styles.stack}>
    <div className={styles.titleRow}><h2>{task.title}</h2><span className={styles.badge}>{STATUS_LABELS[task.status]}</span></div>
    {conflict && <p className={styles.conflict} role="alert">{conflict}</p>}
    {readOnly && <p className={styles.warning} role="note">这个任务位于未能迁移的旧 dev-notes 目录中，只读显示；迁移或合并到 dev-tasks 后才能修改。</p>}
    {task.schemaVersion === 2
      ? <TaskV2Details cwd={cwd} task={task} focusSpec={focusSpec} busy={runner.busy} write={write} setChecksDirty={setChecksDirty}
        onComplete={() => write({ action: "complete", id: task.id, version: task.version })} onContinue={() => onContinue(task)} onContinueSpec={(spec) => onContinueSpec(task, spec)} />
      : <TaskV1Details task={task} busy={runner.busy || readOnly} onPatch={(patch) => write({ id: task.id, version: task.version, patch })} />}
    <Documents cwd={cwd} task={task} tick={tick} runner={runner} setDirty={setDocumentDirty} readOnly={readOnly} />
  </div>;
}

/** A same-origin task mutation; `after` runs only when it succeeded. */
type Write = (body: Record<string, unknown>, after?: () => void) => void;

function TaskV2Details({ cwd, task, focusSpec, busy, write, setChecksDirty, onComplete, onContinue, onContinueSpec }: {
  cwd: string; task: TaskV2Record; focusSpec?: string; busy: boolean; write: Write; setChecksDirty(dirty: boolean): void;
  onComplete(): void; onContinue(): void; onContinueSpec(spec: TaskSpec): void;
}) {
  const stage = stageOf(task);
  const completable = devTaskCompletable(task);
  return <>
    <p className={styles.dim}>{[stage ? `阶段：${DEV_TASK_STAGE_LABELS[stage]}` : null, `规模：${SIZE_LABELS[task.size] ?? task.size}`, task.targetBranch ? `目标分支：${task.targetBranch}` : null].filter(Boolean).join(" · ")}</p>
    <ul className={styles.plainList}>{roleText(task.roles).map((line) => <li key={line}>{line}</li>)}</ul>
    {completable && <p className={styles.dim}>所有子 Spec 已完成、验收项全部通过，等你确认完成。</p>}
    {task.status !== "completed" && <div className={styles.actions}>
      {completable && <button type="button" className={styles.primary} disabled={busy} onClick={onComplete}>确认完成</button>}
      <button type="button" className={completable ? undefined : styles.primary} disabled={busy} onClick={onContinue}>在 Pi 中继续</button>
    </div>}
    {task.targetBranch && <ChecksSection key={task.id} task={task} busy={busy} write={write} setDirty={setChecksDirty} />}
    {task.specs.map((spec, index) => <SpecCard key={spec.id} cwd={cwd} task={task} spec={spec} index={index} focused={focusSpec === spec.id} busy={busy} write={write} onContinue={onContinueSpec} />)}
    {task.decisions.length > 0 && <details className={styles.details}><summary>决策记录（{task.decisions.length}）</summary><ul className={styles.plainList}>{task.decisions.map((item, index) => <li key={`${item.at}:${index}`}>{new Date(item.at).toLocaleString()} · {item.by === "user" ? "你" : "Agent"}{item.specId ? ` · ${item.specId}` : ""}：{item.detail}</li>)}</ul></details>}
  </>;
}

// Specs the user handles from the tab: "继续" puts a spec-specific prompt in the task's main chat.
const HANDLE_STATUSES: ReadonlySet<TaskSpec["status"]> = new Set(["blocked", "conflict", "interrupted", "review_failed", "rejected"]);
const PHASE_LABELS: Record<TaskSpecJobPhase, string> = { tests: "写测试", implement: "实施", fix: "修复", merge_target: "合入目标分支", test_review: "测试审查", code_review: "代码审查" };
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
  const pipelineRecords = Boolean(task.targetBranch) || Boolean(spec.jobs?.length);
  const reject = () => {
    const text = reason.trim();
    if (!text) return;
    write({ action: "spec-reject", id: task.id, version: task.version, specId: spec.id, reason: text }, () => { setRejecting(false); setReason(""); });
  };
  return <section ref={ref} className={styles.card} aria-label={`子 Spec ${spec.title}`} data-focused={focused ? "true" : undefined}>
    <div className={styles.titleRow}><h4>{index + 1}. {spec.title}</h4>
      <label className={styles.inline}>门类<select aria-label={`${spec.title} 门类`} value={spec.door} disabled={busy} onChange={(event) => write({ action: "spec-door", id: task.id, version: task.version, specId: spec.id, door: event.target.value as DevTaskDoor })}><option value="one-way">单向门</option><option value="two-way">双向门</option></select></label>
    </div>
    <p className={styles.specStatus}>
      <ProductStatusDot status={devTaskSpecProductStatus(spec.status)} size={7} title={label} />
      <strong>{label}</strong>
      {spec.status === "interrupted" && spec.interruptedFrom && <span className={styles.dim}>中断于{interruptedLabel(spec.interruptedFrom)}</span>}
      <span className={styles.dim}>审查 {axes ?? "—"}</span>
      {spec.worktree && <code title={spec.worktree.path}>{baseName(spec.worktree.path)}</code>}
    </p>
    <p className={styles.dim}>步骤 {steps}/{spec.steps.length} · 验收 {checks}/{spec.checklist.length} · 门类由{spec.doorSetBy === "user" ? "你" : " AI "}设定{spec.dependsOn.length ? ` · 依赖 ${spec.dependsOn.join("、")}` : ""}</p>
    {spec.blockedReason && <p className={styles.warning}>{spec.blockedReason}</p>}
    {spec.status === "awaiting_approval" && <div className={styles.conflict} role="group" aria-label={`${spec.title} 单向门审批`}>
      <span>单向门：测试关卡与代码审查都已通过，等你审。通过后主聊天才能合并；驳回会让实施 Agent 按你的理由修复。</span>
      {!rejecting ? <div className={styles.actions}>
        <button type="button" className={styles.primary} disabled={busy} onClick={() => write({ action: "spec-approve", id: task.id, version: task.version, specId: spec.id }, () => setApproved(true))}>通过</button>
        <button type="button" className={styles.danger} disabled={busy} onClick={() => setRejecting(true)}>驳回</button>
      </div> : <div className={styles.rejectForm}>
        <label className={styles.field}>驳回原因（必填，最多 {REJECT_LIMIT} 字）<textarea rows={3} maxLength={REJECT_LIMIT} value={reason} disabled={busy} onChange={(event) => setReason(event.target.value)} /></label>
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
      {task.status !== "completed" && <button type="button" className={styles.primary} disabled={busy} onClick={() => setForm(initial)}>填写检查命令</button>}</div>}
    {task.checks && !form && <>
      <PlanChecksView checks={task.checks} />
      {task.status !== "completed" && <div className={styles.actions}><button type="button" disabled={busy} onClick={() => setForm(initial)}>编辑检查命令</button></div>}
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
        <button type="button" disabled={busy} onClick={() => { if (!dirty || window.confirm("放弃检查命令的修改？")) setForm(null); }}>取消</button>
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

function Documents({ cwd, task, tick, runner, setDirty, readOnly = false }: { cwd: string; task: DevTaskRecord; tick: number; runner: Runner; setDirty(dirty: boolean): void; readOnly?: boolean }) {
  const actions = useWorkspaceActions();
  const names = DOCUMENTS.filter((name) => name !== "plan-review" || task.schemaVersion === 2);
  const [name, setName] = useState<DocumentName>("requirements");
  const [file, setFile] = useState<DocumentFile | null>(null);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const controller = useRef<AbortController | null>(null);
  const alive = useRef(true);
  const dirty = editing && file !== null && draft !== file.content;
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

  return <section className={styles.section} aria-label="开发文档">
    <h3>文档</h3>
    <div className={styles.documentTabs} role="tablist" aria-label="开发文档">{names.map((item) => <button type="button" role="tab" key={item} aria-selected={item === name} disabled={runner.busy} onClick={() => {
      if (item === name || (dirty && !window.confirm("放弃当前文档的未保存修改？"))) return;
      controller.current?.abort(); controller.current = null;
      setName(item); setEditing(false); setFile(null); setError(null);
    }}>{DOCUMENT_LABELS[item]}</button>)}</div>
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
            <button type="button" disabled={runner.busy} onClick={() => { if (!dirty || window.confirm("放弃文档修改？")) { setEditing(false); setDraft(file.content); } }}>取消编辑</button>
          </div>
          <details className={styles.details}><summary>核对已读取的磁盘版本</summary><pre className={styles.pre}>{file.content}</pre></details>
        </> : <div className={styles.markdown}><MarkdownBody cwd={cwd}>{file.content || "*文档为空*"}</MarkdownBody></div>}
      </>}
    </div>
  </section>;
}
