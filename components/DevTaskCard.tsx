"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, ListChecks } from "lucide-react";
import { useWorkspaceActions } from "@/components/workspace/WorkspaceActions";
import { DevTaskRoles } from "@/components/DevTaskRoles";
import { ProductStatusDot } from "@/components/ProductStatus";
import { fetchJsonWithTimeout } from "@/lib/fetch-json";
import type { ModelListEntry } from "@/lib/model-display";
import type { ProductStatusId } from "@/lib/product-status";
import {
  DEV_TASK_STAGES, DEV_TASK_STAGE_LABELS, devTaskReviewAxes, devTaskSpecProductStatus, devTaskSpecPrompt, devTaskSpecStatusLabel, devTasksForPiChat, stageOf,
  type DevTaskConfig, type DevTaskDoor, type DevTaskList, type DevTaskRoleModel, type DevTaskRoles as Roles, type DraftDetail, type DraftRecord, type TaskSpec, type TaskV2Record,
} from "@/lib/dev-tasks-types";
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
// Specs the user handles: "处理" opens the spec detail, "继续" puts a spec prompt in this chat's composer.
const HANDLE: ReadonlySet<TaskSpec["status"]> = new Set(["blocked", "conflict", "interrupted", "review_failed", "rejected"]);
const lastSegment = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path;

interface SpecRow { id: string; title: string; done: number; total: number; door: DevTaskDoor; label: string; status: ProductStatusId; review: string | null; worktree: string | null }
/** One "等你处理" item of a pipeline task. */
interface WaitItem { key: string; text: string; specId?: string; approve?: boolean; prompt?: string }

function waitItems(task: TaskV2Record): WaitItem[] {
  const items: WaitItem[] = [];
  if (task.targetBranch && !task.checks) items.push({ key: "checks", text: "缺少检查命令：请在任务标签中补充" });
  task.specs.forEach((spec, index) => {
    const name = `${index + 1}. ${spec.title}`;
    if (spec.status === "awaiting_approval") items.push({ key: spec.id, specId: spec.id, approve: true, text: `${name}：单向门待审` });
    else if (HANDLE.has(spec.status)) {
      const reason = spec.blockedReason ? `：${spec.blockedReason}` : "";
      items.push({ key: spec.id, specId: spec.id, prompt: devTaskSpecPrompt(task, spec), text: `${name}：${devTaskSpecStatusLabel(spec)}${reason}` });
    }
  });
  return items;
}

const listUrl = (cwd: string) => `/api/development-tasks?cwd=${encodeURIComponent(cwd)}`;

const STALE_REFRESHED = "记录已被其他地方修改，已刷新，请重试";

async function patchTasks<T>(body: Record<string, unknown>, conflict = STALE_REFRESHED): Promise<{ body: T; error: null } | { body: null; error: string }> {
  try {
    const { response, body: result } = await fetchJsonWithTimeout<T & { error?: string }>("/api/development-tasks", {
      method: "PATCH", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    if (response.ok) return { body: result, error: null };
    return { body: null, error: response.status === 409 ? conflict : (typeof result?.error === "string" && result.error) || "保存失败" };
  } catch { return { body: null, error: "保存失败，请检查网络后重试" }; }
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

  useEffect(() => {
    if (!active) return;
    let alive = true;
    let controller: AbortController | null = null;
    const refresh = async () => {
      if (document.hidden || controller) return;
      const request = new AbortController();
      controller = request;
      try {
        const { response, body } = await fetchJsonWithTimeout<DevTaskList>(listUrl(cwd), { cache: "no-store", signal: request.signal });
        if (!response.ok) throw new Error("Task read failed");
        if (!alive) return;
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
    void refresh();
    const timer = setInterval(() => void refresh(), 5000);
    const resume = () => void refresh();
    window.addEventListener("focus", resume);
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      alive = false;
      controller?.abort();
      refreshRef.current = () => {};
      clearInterval(timer);
      window.removeEventListener("focus", resume);
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [cwd, sessionId, active, retry]);

  const { draft, task } = devTasksForPiChat(list, sessionId);

  const saveDraftRoles = useCallback(async (target: DraftRecord, roles: Roles) => {
    const result = await patchTasks<{ draft: DraftRecord }>({ action: "draft-roles", cwd, draftId: target.id, version: target.version, roles });
    if (result.body) setList((current) => current && { ...current, drafts: current.drafts.map((item) => item.id === result.body.draft.id ? result.body.draft : item) });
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
  const stageIndex = stage ? DEV_TASK_STAGES.indexOf(stage) : -1;
  const awaiting = !task && draft?.state === "awaiting_confirmation";
  const currentDetail = draft && detail?.draft.id === draft.id ? detail : null;
  const disputes = currentDetail?.disputes.length ?? 0;
  const items = task ? waitItems(task) : [];
  const waiting = (awaiting ? 1 : 0) + items.length;
  const continueSpec = async (prompt: string) => {
    if (!task) return;
    const failure = await actions.insertPiDraft(prompt, task.mainSession.id);
    setNotice(failure ?? "接续提示已放入输入框，由你发送。");
  };

  const rows: SpecRow[] = task
    ? task.specs.map((spec) => ({
      id: spec.id, title: spec.title, door: spec.door,
      done: spec.steps.filter((step) => step.status === "completed").length, total: spec.steps.length,
      label: devTaskSpecStatusLabel(spec), status: devTaskSpecProductStatus(spec.status),
      review: devTaskReviewAxes(spec), worktree: spec.worktree ? lastSegment(spec.worktree.path) : null,
    }))
    : (currentDetail?.plan?.specs ?? []).map((spec) => ({
      id: spec.id, title: spec.title, door: spec.door, done: 0, total: spec.steps.length,
      label: awaiting ? "待确认" : "评审中", status: awaiting ? "approval" as const : "running" as const, review: null, worktree: null,
    }));

  const summary = [record.title, stage ? DEV_TASK_STAGE_LABELS[stage] : null, waiting ? `等你处理 ${waiting}` : null].filter(Boolean).join(" · ");

  return <section className={styles.root} aria-label="任务" data-expanded={expanded ? "true" : "false"}>
    <button type="button" className={styles.mobileSummary} aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
      <ListChecks size={13} /><span>{summary}</span>{expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
    </button>
    <div className={styles.body}>
      <div className={styles.heading}>
        <span className={styles.title}><ListChecks size={14} /><strong>{record.title}</strong></span>
        <button type="button" className={styles.link} onClick={() => actions.openDevelopmentTask(cwd)}>历史任务 · 文档</button>
      </div>
      <DevTaskRoles
        key={record.id}
        roles={record.roles}
        editable={!task}
        models={models}
        thinkingLevels={thinkingLevels}
        mainModel={mainModel}
        onSave={(roles) => draft ? saveDraftRoles(draft, roles) : Promise.resolve("正式任务的角色在第一期只读")}
        onSetDefault={setProjectDefault}
      />
      <ol className={styles.stages} aria-label="阶段">
        {DEV_TASK_STAGES.map((item, index) => <li key={item} data-state={index < stageIndex ? "done" : index === stageIndex ? "now" : "todo"} aria-current={index === stageIndex ? "step" : undefined}>{DEV_TASK_STAGE_LABELS[item]}</li>)}
      </ol>
      {error && <div role="status" className={styles.error}>任务进度暂未更新，显示上次记录。<button type="button" className={styles.link} onClick={() => setRetry((value) => value + 1)}>重试</button></div>}
      {awaiting && <div className={styles.wait} role="status">
        <span>⚠ 等你处理：方案待你确认{disputes ? `（${disputes} 个分歧待裁决）` : ""}</span>
        <button type="button" className={styles.primary} onClick={() => actions.openDevelopmentTask(cwd, { draftId: draft!.id })}>查看并确认</button>
      </div>}
      {task && items.map((item) => <div key={item.key} className={styles.wait} role="status">
        <span className={styles.waitText} title={item.text}>⚠ 等你处理：{item.text}</span>
        <span className={styles.waitActions}>
          {item.approve
            ? <button type="button" className={styles.primary} onClick={() => actions.openDevelopmentTask(cwd, { taskId: task.id, specId: item.specId })}>查看并通过</button>
            : <button type="button" className={item.prompt ? styles.link : styles.primary} onClick={() => actions.openDevelopmentTask(cwd, { taskId: task.id, ...(item.specId ? { specId: item.specId } : {}) })}>处理</button>}
          {item.prompt && <button type="button" className={styles.primary} onClick={() => void continueSpec(item.prompt!)}>继续</button>}
        </span>
      </div>)}
      {notice && <div role="status" className={styles.saved}>{notice}<button type="button" className={styles.link} onClick={() => setNotice(null)}>关闭</button></div>}
      {rows.length > 0 && <div className={styles.specs}>
        <table>
          <thead><tr><th scope="col">子 Spec</th><th scope="col">步骤</th><th scope="col" title="最新一轮代码审查：Spec 符合度 / 代码规范">审查</th><th scope="col">门类</th><th scope="col">状态</th></tr></thead>
          <tbody>{rows.map((row, index) => <tr key={row.id}>
            <td className={styles.specName} title={row.title}>{index + 1}. {row.title}</td>
            <td><span className={styles.bar} role="progressbar" aria-label={`${row.title} 步骤`} aria-valuemin={0} aria-valuemax={row.total} aria-valuenow={row.done}><i style={{ width: row.total ? `${row.done / row.total * 100}%` : 0 }} /></span><small>{row.done}/{row.total}</small></td>
            <td className={row.review ? undefined : styles.dim} title={row.review ? "最新一轮代码审查" : "还没有代码审查"}>{row.review ?? "—"}</td>
            <td><span className={styles.door} data-door={row.door}>{DOOR_LABEL[row.door]}</span></td>
            <td className={styles.status}><ProductStatusDot status={row.status} size={6} title={row.label} /><span>{row.label}</span>{row.worktree && <small className={styles.worktree} title={`worktree：${row.worktree}`}>{row.worktree}</small>}</td>
          </tr>)}</tbody>
        </table>
      </div>}
      {!task && draft?.state === "planning" && !rows.length && <p className={styles.dim}>方案作者正在编写子 Spec…</p>}
    </div>
  </section>;
}
