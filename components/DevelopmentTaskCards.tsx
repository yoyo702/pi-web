"use client";

import { useEffect, useRef, useState } from "react";
import { CheckSquare, ChevronDown } from "lucide-react";
import { useWorkspaceActions } from "@/components/workspace/WorkspaceActions";
import { fetchJsonWithTimeout } from "@/lib/fetch-json";
import { DEVELOPMENT_TASK_LABELS, developmentTaskProgress, developmentTasksForChat, type DevelopmentTaskEngine, type DevelopmentTaskList, type DevelopmentTaskRecord } from "@/lib/development-tasks";
import styles from "./DevelopmentTaskCards.module.css";

interface Props { cwd: string; engine: DevelopmentTaskEngine; sessionId: string | null; taskId?: string; active: boolean }

/** Kept-alive chat tabs must not retain a background file poller. */
export function DevelopmentTaskCards(props: Props) {
  return props.cwd ? <LiveCards key={`${props.cwd}:${props.engine}:${props.sessionId ?? "new"}`} {...props} /> : null;
}

function LiveCards({ cwd, engine, sessionId, taskId, active }: Props) {
  const actions = useWorkspaceActions();
  const [tasks, setTasks] = useState<DevelopmentTaskRecord[]>([]);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const observed = useRef(new Set<string>());
  useEffect(() => {
    if (!active) return;
    let alive = true;
    let controller: AbortController | null = null;
    const refresh = async () => {
      if (document.hidden || controller) return;
      const request = new AbortController();
      controller = request;
      try {
        const { response, body } = await fetchJsonWithTimeout<DevelopmentTaskList>(`/api/development-tasks?cwd=${encodeURIComponent(cwd)}`, { cache: "no-store", signal: request.signal });
        if (!response.ok) throw new Error("Task read failed");
        if (!alive) return;
        const selected = developmentTasksForChat(body.tasks, engine, sessionId, taskId);
        for (const task of selected) observed.current.add(task.id);
        // A project task finishing in this view remains visible until leaving the chat.
        setTasks(body.tasks.filter((task) => selected.some((item) => item.id === task.id) || (!task.sessions.length && observed.current.has(task.id))));
        setError(false);
      } catch { if (alive && !request.signal.aborted) setError(true); }
      finally { if (controller === request) controller = null; }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 5000);
    const resume = () => void refresh();
    window.addEventListener("focus", resume);
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", resume);
    return () => { alive = false; controller?.abort(); clearInterval(timer); window.removeEventListener("focus", resume); window.removeEventListener("online", resume); document.removeEventListener("visibilitychange", resume); };
  }, [cwd, engine, sessionId, taskId, active, retry]);

  if (!active || (!tasks.length && !error)) return null;
  return <section className={styles.root} aria-label="开发任务进度">
    <div className={styles.heading}><span><CheckSquare size={14} /> 开发任务{tasks.length > 1 ? ` · ${tasks.length}` : ""}</span><button type="button" onClick={() => actions.openDevelopmentTask(cwd)}>全部任务</button></div>
    {error && <div role="status" className={styles.error}>任务进度暂未更新{tasks.length ? "，显示上次记录" : ""}。<button type="button" onClick={() => setRetry((value) => value + 1)}>重试</button></div>}
    <div className={styles.list}>{tasks.slice(0, 3).map((task) => {
      const linked = task.id === taskId || task.sessions.some((session) => session.engine === engine && session.id === sessionId);
      const steps = task.steps ?? [];
      const done = steps.filter((step) => step.status === "completed").length;
      const current = steps.find((step) => step.status === "in_progress") ?? steps.find((step) => step.status === "pending");
      const acceptance = developmentTaskProgress(task);
      return <article key={task.id} className={styles.card} aria-label={task.title}>
        <div className={styles.title}><strong>{task.title}</strong><span className={styles.status} data-status={task.status}>{DEVELOPMENT_TASK_LABELS[task.status]}</span></div>
        <div className={styles.meta}><span>{linked ? "当前聊天" : "项目任务"}</span>{steps.length > 0 && <span>开发步骤 {done}/{steps.length}</span>}<span>验收 {acceptance.done}/{acceptance.total}</span><button type="button" onClick={() => actions.openDevelopmentTask(cwd, task.id)}>查看记录</button></div>
        {steps.length > 0 && <div role="progressbar" aria-label="开发步骤" aria-valuemin={0} aria-valuemax={steps.length} aria-valuenow={done} className={styles.track}><div style={{ width: `${done / steps.length * 100}%` }} /></div>}
        {current && <p className={styles.current}>{current.status === "in_progress" ? "正在进行" : "待进行"}：{current.text}</p>}
        {task.nextAction && <p className={styles.next}>下一步：{task.nextAction}</p>}
        <details><summary><ChevronDown size={12} />步骤与验收明细<span>更新于 {new Date(task.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span></summary>
          {steps.length > 0 && <ol aria-label="开发步骤明细">{steps.map((step) => <li key={step.id}><span>{step.status === "completed" ? "✓" : step.status === "in_progress" ? "◉" : "○"}</span>{step.text}</li>)}</ol>}
          <ul aria-label="验收明细">{task.checklist.map((item) => <li key={item.id}><span>{item.done ? "✓" : "○"}</span>{item.text}</li>)}</ul>
        </details>
      </article>;
    })}</div>
  </section>;
}
