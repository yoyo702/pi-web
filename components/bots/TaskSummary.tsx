"use client";

import { ChevronRight } from "lucide-react";
import { EngineIcon } from "@/components/EngineIcon";
import { ProductStatusDot } from "@/components/ProductStatus";
import { useNow } from "@/hooks/useNow";
import { useUiLanguage } from "@/hooks/useUiLanguage";
import { BOT_WORK_ENDED, botWorkRunning, type BotWork } from "@/lib/bot-types";
import { formatMessage as fmt } from "@/lib/ui-messages";

const DOTS = { queued: "idle", running: "running", waiting_user: "approval", checking: "running", done: "completed", failed: "failed", stopped: "idle", interrupted: "failed" } as const;
const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

// Only the elapsed text ticks, even when a long task description is open.
function TaskElapsed({ start, label }: { start: number; label: string }) {
  const now = useNow();
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  const minutes = Math.floor(seconds / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  const hours = minutes >= 60 ? Math.floor(minutes / 60) + ":" : "";
  return <span role="timer" title={label}>{hours}{pad(minutes % 60)}:{pad(seconds % 60)}</span>;
}

/** Same title, timing and status in Tasks and above the composer. */
export function TaskSummary({ work, otherChat = false, expandable = true, compact = false }: { work: BotWork; otherChat?: boolean; expandable?: boolean; compact?: boolean }) {
  const { tasks: t, access } = useUiLanguage().messages;
  const { machine } = work, ended = BOT_WORK_ENDED.has(work.status);
  // No recent events doesn't mean the worker asked for a decision.
  const connection = machine?.offline && fmt(ended || work.dispatched ? t.offline : t.waitMachine, { name: machine.name });
  const offline = !ended && work.status !== "waiting_user" && connection;
  const quiet = work.status === "running" && work.quietSince && fmt(t.silent, { time: clock(work.quietSince) });
  const status = t.status[work.status];
  const project = work.workspace ? t.workspace : work.projectLabel;
  const info = [
    otherChat && t.otherChat,
    project,
    connection,
    work.worker,
    work.status === "queued" && work.resumeAt ? fmt(t.resume, { time: clock(work.resumeAt) }) : ended && work.endedAt ? clock(work.endedAt) : status,
    quiet,
    work.delivery?.retained ? access.cleanupSkipped : work.delivery?.missing ? access.clearedMissing : work.delivery ? t[work.delivery.state] : work.worktree && work.change?.files ? `${fmt(work.change.files === 1 ? t.file : t.files, { count: work.change.files })} +${work.change.added} −${work.change.removed}` : null,
  ].filter(Boolean).join(" · ");
  const hint = connection || (quiet ? t.noUpdates : work.status === "checking" ? status : project);
  const brief = [otherChat && t.otherChat, hint].filter(Boolean).join(" · ");
  const start = work.startedAt ?? work.runAt;
  return <>
    <span className="bot-task-line">
      <ProductStatusDot status={offline ? "offline" : DOTS[work.status]} title={offline || (quiet ? `${status} · ${quiet}` : status)} />
      <strong title={work.title}>{work.title}</strong>
      {compact && <small title={info}>{brief}</small>}
      {botWorkRunning(work) && start != null && <TaskElapsed start={start} label={t.elapsed} />}
      {expandable && <ChevronRight size={13} />}
    </span>
    {!compact && <small title={info}><EngineIcon engine={work.engine} size={11} />{info}</small>}
  </>;
}
