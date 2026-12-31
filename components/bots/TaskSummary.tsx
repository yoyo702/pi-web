"use client";

import { ChevronRight, Clock3, MessageSquare, WifiOff } from "lucide-react";
import { EngineIcon } from "@/components/EngineIcon";
import { ProductStatusDot } from "@/components/ProductStatus";
import { useNow } from "@/hooks/useNow";
import { useUiLanguage } from "@/hooks/useUiLanguage";
import { DEFAULT_BOT_LIMITS, BOT_WORK_ENDED, botWorkRunning, progressSchedule, type BotView, type BotWork } from "@/lib/bot-types";
import { formatMessage as fmt } from "@/lib/ui-messages";

const DOTS = { queued: "idle", running: "running", waiting_user: "approval", checking: "running", done: "completed", failed: "failed", stopped: "idle", interrupted: "failed" } as const;
const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

function duration(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  const hours = minutes >= 60 ? Math.floor(minutes / 60) + ":" : "";
  return hours + pad(minutes % 60) + ":" + pad(seconds % 60);
}

// Only the clocks tick. Never label a queued wake as an active check.
function TaskElapsed({ bot, work, start }: { bot: BotView; work: BotWork; start: number }) {
  const now = useNow();
  const { tasks: t } = useUiLanguage().messages;
  const limits = { ...DEFAULT_BOT_LIMITS, ...bot.limits };
  const { due } = progressSchedule(work, limits);
  const hard = work.runAt != null && work.status === "running" ? work.runAt + limits.maxMinutes * 60_000 : Infinity;
  const deadline = Math.min(hard, due ?? Infinity);
  const time = duration(Math.max(0, Math.ceil((deadline - now) / 1000)));
  const held = bot.paused || work.pausedAt || work.stopWanted || work.takeover || bot.heldReports?.[work.chatId];
  const next = held ? null : work.inspecting ? t.reviewActive : work.reportPending ? t.reviewQueued
    : deadline === hard ? fmt(t.cutoffIn, { time }) : deadline <= now ? t.reviewDue : fmt(t.reviewIn, { time });
  return <>
    <span role="timer" title={work.runAt || work.watchFrom ? t.elapsedRun : t.elapsed}>{duration(Math.max(0, Math.floor((now - start) / 1000)))}</span>
    {next && <span className="bot-next-review" title={next}>{next}</span>}
  </>;
}

/** Same title, timing and status in Tasks and above the composer. */
export function TaskSummary({ bot, work, otherChat = false, expandable = true, compact = false }: { bot: BotView; work: BotWork; otherChat?: boolean; expandable?: boolean; compact?: boolean }) {
  const { tasks: t, access, botDesk } = useUiLanguage().messages;
  const { machine } = work, ended = BOT_WORK_ENDED.has(work.status);
  // No recent events doesn't mean the worker asked for a decision.
  const connection = machine?.offline && fmt(ended || work.dispatched ? t.offline : t.waitMachine, { name: machine.name });
  const offline = !ended && work.status !== "waiting_user" && connection;
  const quiet = work.status === "running" && work.quietSince && fmt(t.silent, { time: clock(work.quietSince) });
  const status = work.pausedAt ? botDesk.paused : t.status[work.status];
  const project = work.workspace ? t.workspace : work.projectLabel;
  const inspection = work.inspection && botWorkRunning(work) && (work.reportPending
    ? t.reviewQueued : fmt(t.reviewSent, { time: clock(work.inspection.at) }));
  const info = [
    otherChat && t.otherChat,
    project,
    connection,
    work.worker,
    work.status === "queued" && work.resumeAt ? fmt(t.resume, { time: clock(work.resumeAt) }) : ended && work.endedAt ? clock(work.endedAt) : status,
    quiet,
    work.backgroundAgents && fmt(t.backgroundAgents,{count:work.backgroundAgents}),
    inspection,
    work.delivery?.retained ? access.cleanupSkipped : work.delivery?.missing ? access.clearedMissing : work.delivery ? t[work.delivery.state] : work.worktree && work.change?.files ? `${fmt(work.change.files === 1 ? t.file : t.files, { count: work.change.files })} +${work.change.added} −${work.change.removed}` : null,
  ].filter(Boolean).join(" · ");
  const hint = connection || (quiet ? t.noUpdates : work.status === "checking" ? status : project);
  // Keep the origin legible on a phone. The full quiet time remains in the tooltip and expanded row.
  const brief = otherChat && quiet && !connection ? t.otherChat : [otherChat && t.otherChat, hint].filter(Boolean).join(" · ");
  const start = work.runAt ?? work.watchFrom ?? work.startedAt;
  return <>
    <span className="bot-task-line">
      <ProductStatusDot status={offline ? "offline" : DOTS[work.status]} title={offline || (quiet ? `${status} · ${quiet}` : status)} />
      <strong title={work.title}>{work.title}</strong>
      {compact && (otherChat || connection || !!quiet) && <span className="bot-work-signals">
        {otherChat && <span role="img" aria-label={t.otherChat} title={t.otherChat}><MessageSquare size={12} /></span>}
        {connection && <span role="img" aria-label={connection} title={connection}><WifiOff size={12} /></span>}
        {!!quiet && <span role="img" aria-label={quiet} title={quiet}><Clock3 size={12} /></span>}
      </span>}
      {compact && <small className="bot-work-hint" title={info}>{brief}</small>}
      {botWorkRunning(work) && start != null && <TaskElapsed start={start} bot={bot} work={work} />}
      {expandable && <ChevronRight size={13} />}
    </span>
    {!compact && <small title={info}><EngineIcon engine={work.engine} size={11} />{info}</small>}
  </>;
}
