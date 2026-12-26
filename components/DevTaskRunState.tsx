"use client";

import { useEffect, useState } from "react";
import { useWorkspaceStatusSelector } from "@/hooks/useWorkspaceStatus";
import { devTaskRunState } from "@/lib/dev-tasks-run-state";
import { devTaskWaitItems } from "@/lib/dev-tasks-types";
import type { DraftRecord, TaskV2Record } from "@/lib/dev-tasks-types";
import styles from "./DevTaskRunState.module.css";

/**
 * One line that answers "is it running, did it stop, how far is it": what runs now and for how long, or why it
 * stopped, the last record and the progress. Computed from what the page already has (the task, the pushed
 * running-chats list, the wake status); a minute-level clock keeps the durations current.
 */
export default function DevTaskRunState({ task, drafts, busy, onNudge }: { task: TaskV2Record; drafts?: DraftRecord[]; busy?: boolean; onNudge?: () => void }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 15_000); return () => clearInterval(timer); }, []);
  const mainRunning = useWorkspaceStatusSelector((snapshot) => Boolean(snapshot.runningSessionIds?.includes(task.mainSession.id)));
  const state = devTaskRunState(task, { now, mainRunning, waiting: devTaskWaitItems(task, drafts).length, wakeStatus: task.wakeStatus });
  if (state.kind === "ended") return null;
  return <div className={styles.root} data-kind={state.kind} data-testid="dev-task-run-state" data-task-id={task.id} role="status" aria-live="off">
    <span className={styles.dot} aria-hidden="true" />
    <strong>{state.headline}</strong>
    <span className={styles.parts}>{state.parts.join(" · ")}</span>
    {state.stalled && onNudge && <button type="button" className={styles.nudge} disabled={busy} onClick={onNudge} title="Wake the main chat to continue from the current task state, just as when a subagent finishes">Continue task</button>}
  </div>;
}
