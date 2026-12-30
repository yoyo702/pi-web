"use client";

import { rememberWorkOrigin } from "@/lib/bot-work-origin";
import { formatMessage as fmt } from "@/lib/ui-messages";
import { botAccessLabels } from "@/lib/bot-access-labels";
import { useUiLanguage } from "@/hooks/useUiLanguage";
import { useCallback, useContext, useState } from "react";
import { ChevronRight, Settings } from "lucide-react";
import { botsFor, useBots } from "@/hooks/useBots";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { BOT_ENGINE_LABELS, BOT_WORK_ENDED, archivedFailure, canArchiveWork, botWorkFailed, botWorkRunning, botWorkDeliverable, botPendingMerges, botWorkToDecide as toDecide, type BotReview, type BotView, type BotWork } from "@/lib/bot-types";
import { MarkdownBody } from "@/components/MarkdownBody";
import { DeliveryReview, mergeConfirmation } from "./DeliveryReview";
import { WorkReview, useHistory } from "./WorkReview";
import { fetchJsonFor } from "@/lib/fetch-json";
import { confirmAction, promptAction } from "@/lib/confirm-action";
import { CopyTextButton } from "../CopyTextButton";
import { ProductStatusDot } from "../ProductStatus";
import { OpenHubChat } from "../hub/HubLaunch";
import { useWorkspaceActions } from "../workspace/WorkspaceActions";
import { TaskSummary } from "./TaskSummary";

const PANEL_TABS = ["tasks", "memory"] as const;
export type BotPanelTab = typeof PANEL_TABS[number];
/** The rest of the sentence tells the agent which tool to use. */
const forUser = (error: string) => error.split(/；(?:会话还在，)?可以用 bot_/)[0];
const failedCheck = (work: BotWork) => work.checks?.find((check) => !check.ok);
function took(from: number, to: number, language: string) {
  const minutes = Math.max(1, Math.round((to - from) / 60_000));
  const unit = (value: number, unit: string) => new Intl.NumberFormat(language, { style: "unit", unit, unitDisplay: "short" }).format(value);
  return minutes < 60 ? unit(minutes, "minute") : unit(Math.floor(minutes / 60), "hour") + " " + unit(minutes % 60, "minute");
}
const now = () => Date.now();
const dayOf = (at: number) => new Date(at).toDateString();

type Confirmation = Parameters<typeof confirmAction>[0];

/** Changes a Bot from a list of its work, keeping what is under way and what went wrong. */
export function useBotChange(bot: BotView | undefined) {
  const scope = useWorkspaceScope(), {changeBots} = botsFor(scope), { messages } = useUiLanguage();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const change = useCallback(async (key: string, body: Record<string, unknown>, question?: Confirmation | ((current: BotReview) => Confirmation)) => {
    if (!bot) return;
    setBusy(key); setError(null);
    try {
      if (typeof question === "function") {
        const {response, body: review} = await fetchJsonFor(scope).fetchJsonWithTimeout<Partial<BotReview> & {missing?:string; code?:string; error?:string}>(
          "/api/bots?" + new URLSearchParams({id:bot.id,work:key,review:"1"}),{cache:"no-store"},30000);
        const l = messages.access;
        if (response.ok && review.missing === key) {
          if (body.action !== "discard-work") throw new Error(l.remoteMissing);
          const message = fmt(l.confirmMissing, {title: body.title as string});
          if (await confirmAction({title:l.clearMissing, body:message, message, confirmLabel:l.clearMissing}))
            await changeBots({id:bot.id, action:"forget-missing-work", workId:key, endedAt:body.endedAt});
          return;
        }
        if (!response.ok || !review.version || !review.change) {
          if (review.code === "remote_review_unavailable" || /Unknown operation|还不支持「review」/.test(review.error ?? "") || response.ok) throw new Error(l.updateRemote);
          throw new Error(review.error || messages.tasks.reviewError);
        }
        if (body.version && body.version !== review.version) throw new Error(l.changedWork);
        if (review.stagedOnly && body.action !== "discard-work") throw new Error(l.separateIndex);
        question = question(review as BotReview);
        body = { ...body, version:review.version };
        delete body.title;
      }
      if (question && !await confirmAction(question)) return;
      await changeBots({ id: bot.id, ...body });
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : messages.tasks.changeError); }
    finally { setBusy(null); }
  }, [bot, changeBots, scope, messages]);
  return { busy, error, change };
}

/** Beside a Bot's chats: its tasks and memory. */
export function BotPanel({ workspace, tab, onTab }: { workspace: string; tab: BotPanelTab; onTab(tab: BotPanelTab): void }) {
  const bot = useBots().find((item) => item.workspace === workspace);
  const { manageBots } = useWorkspaceActions();
  const { messages: { tasks: t, chat } } = useUiLanguage();
  if (!bot) return null;
  const waiting = bot.works.filter((work) => work.status === "waiting_user").length + (bot.questions?.length ?? 0), decide = botPendingMerges(bot);
  return <section className="bot-side" aria-label={fmt(t.panelOf, { name: bot.name })}>
    <header><div role="tablist" aria-label={t.panel}>{PANEL_TABS.map((id) => {
      const count = id === "tasks" ? waiting + decide : bot.memories.length;
      return <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => onTab(id)}>{t.tabs[id]}{count > 0 && <small data-waiting={id === "tasks" && waiting > 0 || undefined}>{count}</small>}</button>;
    })}</div><button type="button" className="bot-icon-button" aria-label={fmt(t.settingsOf, { name: bot.name })} title={chat.settings} onClick={() => manageBots(bot.id)}><Settings size={15} /></button></header>
    <div className="bot-side-body" role="tabpanel" aria-label={t.tabs[tab]}>
      {tab === "tasks" && <Tasks key={bot.id} bot={bot} />}
      {tab === "memory" && <MemoryList bot={bot} onEdit={() => manageBots(bot.id, "memory")} />}
    </div>
  </section>;
}

function Tasks({ bot }: { bot: BotView }) {
  const { messages: { tasks: t, access: l } } = useUiLanguage();
  const { busy, error, change: apply } = useBotChange(bot);
  const [showOld, setShowOld] = useState(false);
  const { works, archived, controls, filtered, reloadHistory } = useHistory(bot.id, bot.works);
  const change: typeof apply = async (key, body, question) => {
    await apply(key, body, question);
    // Older tasks aren't included in the recent snapshot returned by PATCH.
    if (body.workId && !bot.works.some((work) => work.id === key)) await reloadHistory();
  };
  const today = dayOf(now()), ended = works.filter((work) => BOT_WORK_ENDED.has(work.status) && !toDecide(work));
  const open = (test: (work: BotWork) => boolean) => works.filter((work) => !BOT_WORK_ENDED.has(work.status) && test(work));
  const old = ended.filter((work) => dayOf(work.endedAt ?? work.createdAt) !== today);
  const groups: { title: string; works: BotWork[] }[] = [
    { title: l.archivedFailures, works: archived },
    { title: t.waiting, works: open((work) => work.status === "waiting_user") },
    { title: t.toMerge, works: works.filter(toDecide) },
    { title: t.working, works: open(botWorkRunning) },
    { title: t.status.queued, works: open((work) => work.status === "queued") },
    { title: t.notDone, works: ended.filter((work) => botWorkFailed(work) && dayOf(work.endedAt ?? 0) === today) },
    { title: t.today, works: ended.filter((work) => !botWorkFailed(work) && dayOf(work.endedAt ?? work.createdAt) === today) },
    ...(showOld || filtered ? [{ title: t.earlier, works: old }] : []),
  ].filter((group) => group.works.length);
  const scheduled = bot.schedules.filter((schedule) => schedule.enabled && schedule.nextAt);
  return <>
    {controls}
    {error && <p role="alert" className="bot-error">{error}</p>}
    {!groups.length && !scheduled.length && !bot.services?.length && <p className="bot-empty">{fmt(t.empty, { name: bot.name })}</p>}
    {!!bot.services?.length && <div className="bot-task-group"><h3>{t.services}</h3><ul>{bot.services.map((service) => <li key={service.id}><div className="bot-task-line"><ProductStatusDot status={service.state === "ready" ? "running" : service.state === "starting" ? "connecting" : "failed"} size={7} /><strong>{service.projectLabel} · {service.name}</strong><button type="button" className="bot-button" disabled={busy !== null} aria-label={fmt(t.stopService, { name: service.name })} onClick={() => void change(service.id, { action: "stop-service", serviceId: service.id })}>{service.state === "ready" || service.state === "starting" ? l.stopWork : t.clear}</button></div><small>{[t.service[service.state], service.url, service.workId && t.unmerged].filter(Boolean).join(" · ")}</small></li>)}</ul></div>}
    {groups.map((group) => <div key={group.title} className="bot-task-group" aria-label={group.title} role="group"><h3>{group.title}<small>{group.works.length}</small></h3><ul>{group.works.map((work) => <Task key={work.id} bot={bot} work={work} busy={busy} change={change} />)}</ul></div>)}
    {scheduled.length > 0 && <div className="bot-task-group"><h3>{t.scheduled}<small>{scheduled.length}</small></h3><ul>{scheduled.map((schedule) => <li key={schedule.id}><div className="bot-task-line"><ProductStatusDot status="idle" size={7} /><strong>{schedule.title}</strong></div><small>{t.next} {new Date(schedule.nextAt!).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</small></li>)}</ul></div>}
    {!showOld && !filtered && old.length > 0 && <button type="button" className="bot-more" onClick={() => setShowOld(true)}>{fmt(t.showEarlier, { count: old.length })}</button>}
  </>;
}

function Task({ bot, work, busy, change }: { bot: BotView; work: BotWork; busy: string | null; change: ReturnType<typeof useBotChange>["change"] }) {
  const { openSession } = useWorkspaceActions(), openInHub = useContext(OpenHubChat);
  const [open, setOpen] = useState(false);
  const [version, reviewed] = useState<string>();
  const { language, messages } = useUiLanguage();
  const { tasks: t, access, chat } = messages;
  const l = botAccessLabels(access);
  const { machine } = work, scope = useWorkspaceScope();
  // Pi's chats are read without their folder; Claude and Codex have none without it.
  const closed = machine && !openInHub ? fmt(t.openInHub, { name: machine.name }) : machine?.offline ? fmt(t.offline, { name: machine.name })
    : work.engine !== "pi" && work.worktree && work.delivery && !work.delivery.retained ? fmt(t.worktreeRemoved, { engine: BOT_ENGINE_LABELS[work.engine] }) : undefined;
  const show = () => {
    rememberWorkOrigin(scope.workspaceMachine(), bot, work);
    const chat = { title: work.title, cwd: work.cwd ?? work.projectRoot, projectRoot: work.projectRoot };
    if (machine) openInHub?.({ ...chat, machineId: machine.id, kind: work.engine, id: work.sessionId!, updatedAt: work.endedAt ?? work.startedAt ?? work.createdAt });
    else openSession({ ...chat, kind: work.engine, sessionId: work.sessionId! });
  };
  const failed = failedCheck(work), ended = BOT_WORK_ENDED.has(work.status), locked = busy !== null;
  const archived = archivedFailure(work);
  const archiveLabel = archived ? l.restoreWork : l.archiveWork;
  const quickRetry = canArchiveWork(work) && !work.once && !work.takeover;
  const retrying = bot.works.some((item) => item.retryOf === work.id && !BOT_WORK_ENDED.has(item.status));
  const authError = work.status === "failed" && /\b401 Unauthorized\b|Missing bearer or basic authentication|status[: ]+401\b/i.test(work.error ?? "")
    ? l.authFailure(BOT_ENGINE_LABELS[work.engine], machine?.name ?? l.localMachine) : null;
  const question = bot.questions?.find(q => q.delivery?.workId === work.id);
  const preview = bot.services?.some(service => service.workId === work.id && (service.state === "starting" || service.state === "ready"));
  const target = work.projectLabel + " / " + work.worktree?.base;
  const merge = () => {
    void change(work.id, question?.delivery
      ? { action: "answer-question", questionId: question.id, option: "merge", version: question.delivery.version }
      : { action: "merge-work", workId: work.id, endedAt: work.endedAt }, current => mergeConfirmation(work, question, messages, current));
  };
  const discard = () => void change(work.id, { action: "discard-work", title: work.title, version, workId: work.id, endedAt: work.endedAt }, current => {
    const {files, added, removed} = current.change;
    const title = fmt(files || current.stagedOnly ? t.discardAll : t.discardTree, {title:work.title});
    const stats = files ? fmt(files === 1 ? t.file : t.files, {count:files}) + ` +${added} −${removed}` : !current.stagedOnly && t.noFiles;
    const message = [stats, current.stagedOnly && l.discardIndex, t.discardEffect].filter(Boolean).join(" ");
    return {title, message: title + " " + message, body:message, destructive:true, confirmLabel:t.discard};
  });
  return <li data-state={work.status}>
    <button type="button" className="bot-task-open" aria-expanded={open} onClick={() => setOpen(!open)}>
      <TaskSummary work={work} />
    </button>
    {work.ask && <Ask onReply={work.ask?.question ? (text) => void change(work.id, { action: "reply-work", workId: work.id, askId: work.ask!.id, text }) : undefined} text={work.ask.text} answerable={work.ask.answerable} title={work.title} disabled={locked} onAnswer={(allow) => void change(work.id, { action: "answer-work", workId: work.id, askId: work.ask!.id, allow })} />}
    {!!work.checks?.length && <div className="bot-checks">{work.checks.map((check) => check.ok ? <span key={check.command} data-ok="true">✓ {check.command}</span> : <details key={check.command} data-ok="false"><summary>✕ {check.command}</summary><pre>{check.output || t.noOutput}</pre></details>)}</div>}
    {!!work.missingSkills?.length && <p>{l.missingRemote} {work.missingSkills.join(", ")}</p>}
    {work.error && !failed && <p>{authError ?? forUser(work.error)}</p>}
    {open && <div className="bot-task-detail">
      {authError && <pre>{work.error}</pre>}
      <small>{work.id} · {fmt(t.from, { id: work.chatId })}{work.retryOf && " · " + fmt(t.retryOf, { id: work.retryOf })}</small>
      {work.takeover && <p>{work.takeover === "user" ? t.taken : t.taking}</p>}
      {work.delivery && <p>{work.delivery.retained ? l.cleanupSkipped + " · " + work.worktree?.path : work.delivery.missing ? l.clearedMissing : t.removed + " · " + t[work.delivery.state]}</p>}
      <div className="bot-actions">
        {!question && !toDecide(work) && !machine && work.cwd && !work.delivery && work.access === "write" && <WorkReview key={work.id} work={work} mode="diff" reviewed={reviewed} />}
        {work.sessionId && !machine && !work.delivery && !work.workspace && !work.adopted && work.takeover !== "user" && <>
          {!work.takeover && <button className="bot-button" disabled={locked} onClick={() => void change(work.id, { action: "visibility", workId: work.id, hide: !work.privateChat })}>{work.privateChat ? t.show : t.private}</button>}
          {!work.takeover && <button className="bot-button" disabled={locked} onClick={() => void change(work.id, { action: "takeover", workId: work.id }, t.takeHint)}>{t.take}</button>}
          {!ended && <button className="bot-button" disabled={locked} onClick={() => void change(work.id, { action: "takeover", workId: work.id, stop: true }, t.stopTakeHint)}>{t.stopTake}</button>}
        </>}
        {ended && !work.once && !work.takeover && <>
          {!!work.sessionId && !work.delivery && <button className="bot-button" disabled={locked} onClick={async () => {
            const text = await promptAction(t.continueHint);
            if (text?.trim()) void change(work.id, { action: "continue-work", workId: work.id, endedAt: work.endedAt, text });
          }}>{t.continue}</button>}
          {!quickRetry && <button className="bot-button" disabled={locked || retrying} onClick={() => void change(work.id, { action: "redo-work", workId: work.id, endedAt: work.endedAt }, t.againHint)}>{t.again}</button>}
        </>}
      </div>
      {work.result && <MarkdownBody className="bot-delivery-report">{work.result}</MarkdownBody>}
      <dl><dt>{access.sections.agent}</dt><dd>{BOT_ENGINE_LABELS[work.engine]}{work.model?.modelId ? ` · ${work.model.modelId}` : ""}{work.effort || work.model?.thinkingLevel ? ` · ${work.effort || work.model?.thinkingLevel}` : ""}</dd><dt>{t.access}</dt><dd>{work.access === "read" ? chat.read : work.worktree ? fmt(t.writeBranch, { branch: work.worktree.branch }) : t.writeFolder}</dd>{work.startedAt && <><dt>{t.took}</dt><dd>{took(work.startedAt, work.endedAt ?? now(), language)}</dd></>}</dl>
    </div>}
    <span className="bot-actions">
      {quickRetry && <button type="button" className="bot-button" disabled={locked || retrying} aria-label={l.retryRun + " " + work.title}
        onClick={() => void change(work.id, { action: "redo-work", workId: work.id, endedAt: work.endedAt }, [authError, l.retryWork(work.title)].filter(Boolean).join("\n"))}>{l.retryRun}</button>}
      {canArchiveWork(work) && <button type="button" className="bot-button" disabled={locked} aria-label={archiveLabel + " " + work.title}
        onClick={() => void change(work.id, { action: archived ? "restore-work" : "archive-work", workId: work.id, endedAt: work.endedAt })}>{archiveLabel}</button>}
      {work.privateChat && <WorkReview work={work} mode="read" />}
      {work.sessionId && !work.privateChat && <button type="button" className="bot-button" aria-label={fmt(t.open, { title: work.title })} disabled={!!closed} title={closed} onClick={show}>{t.openSession}</button>}
      {!ended && <button type="button" className="bot-button" disabled={locked} aria-label={l.stopWork + " " + work.title}
        onClick={() => void change(work.id, { action: "stop-work", workId: work.id }, l.confirmStopWork(work.title))}>{l.stopWork}</button>}
      {(toDecide(work) || question) && <span className="bot-delivery-actions">
        <DeliveryReview key={question?.id ?? work.id} botId={bot.id} work={work} question={question} disabled={locked} />
        {toDecide(work) && question?.delivery?.action !== "discard" &&
          <button type="button" className={failed ? "bot-button is-danger" : "bot-button is-primary"} disabled={locked || preview || machine?.offline}
            aria-label={l.merge + " " + work.title} title={preview ? l.stopPreview : l.mergeInto(work.title, target)} onClick={merge}>{l.merge}</button>}
      </span>}
      {/* Also without a change to merge: its worktree is still there. */}
      {!question && botWorkDeliverable(work) && <button type="button" className="bot-button" disabled={locked} aria-label={t.discard + " " + work.title} onClick={discard}>{t.discard}</button>}
    </span>
  </li>;
}

export function Ask({ text, answerable, title, disabled, onReply, onAnswer }: { onReply?(text: string): void; text: string; answerable: boolean; title: string; disabled: boolean; onAnswer(allow: boolean): void }) {
  const t = useUiLanguage().messages.tasks;
  return <div className="bot-ask"><pre>{text}</pre>{onReply ? <button className="bot-button" disabled={disabled} onClick={async () => { const reply = await promptAction(text); if (reply?.trim()) onReply(reply); }}>{t.reply}</button> : answerable ? <span className="bot-actions"><button type="button" className="bot-button is-primary" disabled={disabled} aria-label={fmt(t.allowFor, { title })} onClick={() => onAnswer(true)}>{t.allow}</button><button type="button" className="bot-button" disabled={disabled} aria-label={fmt(t.denyFor, { title })} onClick={() => onAnswer(false)}>{t.deny}</button></span> : <small>{t.answerInSession}</small>}</div>;
}

function MemoryList({ bot, onEdit }: { bot: BotView; onEdit(): void }) {
  const t = useUiLanguage().messages.tasks;
  return <>
    {!bot.memories.length && <p className="bot-empty">{t.emptyMemory}</p>}
    {bot.memories.map((memory) => <details key={memory.id} className="bot-fold is-row"><summary><ChevronRight size={13} /><span>{memory.title}</span></summary><div className="bot-fold-body"><p>{memory.body || t.noDetails}</p></div></details>)}
    <button type="button" className="bot-more" onClick={onEdit}>{bot.memories.length ? t.editMemory : t.addMemory}</button>
  </>;
}

/** Where a Bot's own files are on the disk. */
export const BotFolder = ({ path }: { path: string }) => <div className="bot-folder"><span>{path}</span><CopyTextButton text={path} ariaLabel={useUiLanguage().messages.chat.copy} /></div>;
