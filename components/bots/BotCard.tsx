"use client";

import { useState } from "react";
import { Bot as BotIcon, Settings } from "lucide-react";
import { botsFor, useBots } from "@/hooks/useBots";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { BOT_ENGINE_LABELS, BOT_WORK_ENDED, BOT_WORK_LABELS, botStatus, botWorkToDecide as toDecide, type BotWork } from "@/lib/bot-types";
import { confirmAction } from "@/lib/confirm-action";
import { ProductStatusDot } from "../ProductStatus";
import { useWorkspaceActions } from "../workspace/WorkspaceActions";

/** Ended work kept in the card besides what is open or waits for a decision; what went well is folded away. */
const RECENT = 5;
const DOTS = { queued: "idle", running: "running", waiting_user: "approval", checking: "running", done: "completed", failed: "failed", stopped: "idle", interrupted: "failed" } as const;
const SERVICES = { starting: "Starting", ready: "Running", external: "Running", failed: "Failed to start", exited: "Exited" } as const;

const failedCheck = (work: BotWork) => work.checks?.find((check) => !check.ok);
const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** A Bot's work above the composer of its chats: open a session, stop it, merge or discard its change. */
export function BotCard({ cwd, sessionId }: { cwd: string; sessionId: string | null }) {
  const bots = useBots();
  const { changeBots } = botsFor(useWorkspaceScope());
  const { openSession, manageBots } = useWorkspaceActions();
  const [expanded, setExpanded] = useState(true);
  const [showFinished, setShowFinished] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const bot = bots.find((item) => item.workspace === cwd);
  if (!bot) return null;

  // What waits for the user comes first: on a phone only the top of the list shows.
  const urgency = (work: BotWork) => work.status === "waiting_user" ? 0 : work.quietSince ? 1 : toDecide(work) ? 2 : work.status === "queued" ? 4 : 3;
  const open = bot.works.filter((work) => !BOT_WORK_ENDED.has(work.status) || toDecide(work)).sort((a, b) => urgency(a) - urgency(b));
  const recent = bot.works.filter((work) => !open.includes(work)).slice(0, RECENT);
  const failed = recent.filter((work) => work.status === "failed" || work.status === "interrupted"), finished = recent.filter((work) => !failed.includes(work));
  const held = sessionId ? bot.heldReports?.[sessionId] : undefined;

  async function change(key: string, body: Record<string, unknown>, question?: string) {
    if (question && !await confirmAction(question)) return;
    setBusy(key); setError(null);
    try { await changeBots({ id: bot!.id, ...body }); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not change this work"); }
    finally { setBusy(null); }
  }
  function merge(work: BotWork) {
    const broken = failedCheck(work);
    const checks = broken ? `The check “${broken.command}” FAILED.` : work.checks?.length ? "Its checks passed." : "No checks ran on it.";
    void change(work.id, { action: "merge-work", workId: work.id }, `Merge “${work.title}” into ${work.worktree!.base} of ${work.projectLabel} as one commit? ${checks} Nothing is pushed.`);
  }

  const row = (work: BotWork) => {
    const failed = failedCheck(work);
    return <li key={work.id} data-state={work.status}>
      <div className="bot-work-line">
        <ProductStatusDot status={work.quietSince ? "approval" : DOTS[work.status]} size={7} />
        <strong title={work.title}>{work.title}</strong>
        <span className="bot-work-actions">
          {work.sessionId && <button type="button" aria-label={`Open ${work.title}`} onClick={() => openSession({ kind: work.engine, sessionId: work.sessionId!, cwd: work.cwd ?? work.projectRoot, projectRoot: work.projectRoot, title: work.title })}>Open</button>}
          {!BOT_WORK_ENDED.has(work.status) && <button type="button" disabled={busy !== null} aria-label={`Stop ${work.title}`} onClick={() => void change(work.id, { action: "stop-work", workId: work.id })}>Stop</button>}
          {toDecide(work) && <>
            <button type="button" className={failed ? undefined : "is-primary"} disabled={busy !== null} aria-label={`Merge ${work.title}`} onClick={() => merge(work)}>{busy === work.id ? "Working…" : "Merge"}</button>
            <button type="button" disabled={busy !== null} aria-label={`Discard ${work.title}`} onClick={() => void change(work.id, { action: "discard-work", workId: work.id }, `Discard every change of “${work.title}”? Its worktree and branch are deleted.`)}>Discard</button>
          </>}
        </span>
      </div>
      <small>{[work.projectLabel, BOT_ENGINE_LABELS[work.engine], work.quietSince ? `Silent since ${clock(work.quietSince)}` : BOT_WORK_LABELS[work.status],
        work.access === "read" && "read-only", work.status === "queued" && work.resumeAt && `usage limit, goes on at ${clock(work.resumeAt)}`,
        work.delivery ? work.delivery.state : work.worktree && work.change?.files ? `${work.change.files} file${work.change.files === 1 ? "" : "s"} +${work.change.added} −${work.change.removed}` : null].filter(Boolean).join(" · ")}</small>
      {work.ask && <div className="bot-ask"><pre>{work.ask.text}</pre>{work.ask.answerable ? <span className="bot-work-actions">
        <button type="button" className="is-primary" disabled={busy !== null} aria-label={`Allow for ${work.title}`} onClick={() => void change(work.id, { action: "answer-work", workId: work.id, askId: work.ask!.id, allow: true })}>Allow</button>
        <button type="button" disabled={busy !== null} aria-label={`Deny for ${work.title}`} onClick={() => void change(work.id, { action: "answer-work", workId: work.id, askId: work.ask!.id, allow: false })}>Deny</button>
      </span> : <small>Open its chat to answer.</small>}</div>}
      {work.checks && work.checks.length > 0 && <div className="bot-checks">{work.checks.map((check) => check.ok
        ? <span key={check.command} data-ok="true">✓ {check.command}</span>
        : <details key={check.command} data-ok="false"><summary>✕ {check.command}</summary><pre>{check.output || "No output"}</pre></details>)}</div>}
      {work.error && !failed && <p>{work.error}</p>}
    </li>;
  };

  return <section className="bot-card" aria-label={`${bot.name} work`}>
    <div className="bot-card-header">
      <button type="button" className="bot-card-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <BotIcon size={14} aria-hidden="true" /><strong>{bot.name}</strong>
        <span>{botStatus(bot).text}</span>
      </button>
      <button type="button" className="bot-card-settings" aria-label={`${bot.name} settings`} title="Bot settings" onClick={() => manageBots(bot.id)}><Settings size={13} /></button>
    </div>
    {held && <p role="status">{held === "stopped" ? "Results are waiting because you pressed Stop. Send a message to go on." : `Woken ${bot.limits.maxRounds} times without you. Send a message to go on.`}</p>}
    {error && <p role="alert">{error}</p>}
    {expanded && !!bot.services?.length && <ul className="bot-services">{bot.services.map((service) => <li key={service.id}>
      <div className="bot-work-line"><ProductStatusDot status={service.state === "ready" ? "running" : service.state === "starting" ? "connecting" : "failed"} size={7} />
        <strong>{service.projectLabel} · {service.name}</strong>
        <span className="bot-work-actions"><button type="button" disabled={busy !== null} aria-label={`Stop service ${service.name}`} onClick={() => void change(service.id, { action: "stop-service", serviceId: service.id })}>{service.state === "ready" || service.state === "starting" ? "Stop" : "Clear"}</button></span></div>
      <small>{[SERVICES[service.state], service.url, service.workId && "with changes not merged yet"].filter(Boolean).join(" · ")}</small>
    </li>)}</ul>}
    {expanded && open.length + recent.length > 0 && <ul>{open.map(row)}{failed.map(row)}{showFinished && finished.map(row)}
      {finished.length > 0 && <li><button type="button" className="bot-finished" aria-expanded={showFinished} onClick={() => setShowFinished(!showFinished)}>{showFinished ? "Hide" : "Show"} {finished.length} finished</button></li>}</ul>}
  </section>;
}
