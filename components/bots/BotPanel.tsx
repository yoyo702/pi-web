"use client";

import { TaskMapping } from "./BotModelMappings";
import { workErrorText } from "@/lib/bot-work-error";
import { rememberWorkOrigin } from "@/lib/bot-work-origin";
import { formatMessage as fmt } from "@/lib/ui-messages";
import { botAccessLabels } from "@/lib/bot-access-labels";
import { useUiLanguage } from "@/hooks/useUiLanguage";
import { useCallback, useContext, useState } from "react";
import { ChevronRight, Folder, GitBranch, Settings, Terminal } from "lucide-react";
import { botsFor, useBots } from "@/hooks/useBots";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { goalGroups } from "@/lib/bot-goals";
import { controlStamp, sameGrant, BOT_ENGINES, workDependencies, BOT_ENGINE_LABELS, BOT_WORK_ENDED, archivedFailure, canArchiveWork, botWorkFailed, botWorkRunning, botWorkDeliverable, botPendingMerges, botWorkToDecide as toDecide, type BotReview, type BotView, type BotWork } from "@/lib/bot-types";
import { MarkdownBody } from "@/components/MarkdownBody";
import { BotEvidence } from "./BotEvidence";
import { DeliveryReview, mergeBlockReason, mergeConfirmation } from "./DeliveryReview";
import { WorkReview, useHistory } from "./WorkReview";
import { fetchJsonFor } from "@/lib/fetch-json";
import { confirmAction, promptAction } from "@/lib/confirm-action";
import { CopyTextButton } from "../CopyTextButton";
import { ProductStatusDot } from "../ProductStatus";
import { OpenHubChat } from "../hub/HubLaunch";
import { useWorkspaceActions } from "../workspace/WorkspaceActions";
import { TaskSummary } from "./TaskSummary";

const PANEL_TABS = ["tasks", "memory", "desk"] as const;
export type BotPanelTab = typeof PANEL_TABS[number];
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
  const change = useCallback(async (key: string, body: Record<string, unknown>, question?: Confirmation | ((current: BotReview) => Confirmation | null)) => {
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
        const confirmation = question(review as BotReview);
        if (!confirmation) return;
        question = confirmation;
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
export function BotPanel({ workspace, tab, onTab, files, terminal, folder }: { files():void; terminal():void; folder:string; workspace: string; tab: BotPanelTab; onTab(tab: BotPanelTab): void }) {
  const bot = useBots().find((item) => item.workspace === workspace);
  const { manageBots } = useWorkspaceActions();
  const { messages: { tasks: t, chat, botDesk:d } } = useUiLanguage();
  if (!bot) return null;
  const waiting = bot.works.filter((work) => work.status === "waiting_user").length + (bot.questions?.length ?? 0), decide = botPendingMerges(bot);
  return <section className="bot-side" aria-label={fmt(t.panelOf, { name: bot.name })}>
    <header><div role="tablist" aria-label={t.panel}>{PANEL_TABS.map((id) => {
      const count = id === "tasks" ? waiting + decide : id==="memory"? bot.memories.length:0;
      return <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => onTab(id)}>{id==="desk"?d.desk:t.tabs[id]}{count > 0 && <small data-waiting={id === "tasks" && waiting > 0 || undefined}>{count}</small>}</button>;
    })}</div><button type="button" className="bot-icon-button" aria-label={fmt(t.settingsOf, { name: bot.name })} title={chat.settings} onClick={() => manageBots(bot.id)}><Settings size={15} /></button></header>
    <div className="bot-side-body" role="tabpanel" aria-label={tab==="desk"?d.desk:t.tabs[tab]}>
      {tab==="desk" && <Workbench key={bot.id} bot={bot} files={files} folder={folder} terminal={terminal} />}
      {tab === "tasks" && <Tasks key={bot.id} bot={bot} />}
      {tab === "memory" && <MemoryList bot={bot} onEdit={() => manageBots(bot.id, "memory")} />}
    </div>
  </section>;
}

function Workbench({bot,files,terminal,folder}:{bot:BotView;files():void;terminal():void;folder:string}) {
  const {toggleGitReview,showBotPanel}=useWorkspaceActions();
  const {messages:{botDesk:d,review:r,tasks:t,access:l}}=useUiLanguage();
  const [group,setGroup]=useState(bot.group??"");
  const groups=[...new Set(useBots().map(b=>b.group).filter(Boolean))];
  const {busy,change,error}=useBotChange(bot);
  const update=(patch:object)=>void change(bot.id,{action:"update",revision:bot.revision,bot:patch});
  const ready = bot.services?.filter(s => s.state === "ready" && !bot.works.some(w=>w.id===s.workId && w.machine) && /^https?:\/\//i.test(s.url ?? "")) ?? [];
  const deliveries = bot.works.filter(toDecide);
  return <div className="bot-desk">
    <strong>{bot.name}</strong><small>{folder}</small>
    <div className="bot-actions">
      <button className="bot-button" onClick={files}><Folder size={13} />{d.files}</button>
      <button className="bot-button" onClick={terminal}><Terminal size={13} />{d.terminal}</button>
      <button className="bot-button" onClick={toggleGitReview}><GitBranch size={13} />{d.git}</button>
    </div>
    <label>{d.group}<input list="bot-group-options" maxLength={48} value={group} placeholder={d.others} onChange={e=>setGroup(e.target.value)}/></label>
    <datalist id="bot-group-options">{groups.map(g=><option key={g} value={g}/>)}</datalist>
    <div className="bot-actions">
      <button className="bot-button" disabled={!!busy || (bot.group??"")===group.trim()} onClick={()=>update({group:group.trim()})}>{l.save}</button>
      <button className="bot-button" aria-pressed={!!bot.pinned} disabled={!!busy} onClick={()=>update({pinned:!bot.pinned})}>{bot.pinned?d.unpin:d.pin}</button>
    </div>
    {error && <span role="alert">{error}</span>}
    {(ready.length > 0 || deliveries.length > 0) && <strong>{r.preview}</strong>}
    {ready.map(s=>
      <a className="bot-button" key={s.id} href={s.url} target="_blank" rel="noopener noreferrer">{s.name} · {r.open} ↗</a>)}
    {deliveries.map(w=><div key={w.id}><small>{w.title}</small>
      <DeliveryReview botId={bot.id} work={w} question={bot.questions?.find(q=>q.delivery?.workId===w.id)}/></div>)}
    <button type="button" className="bot-button" onClick={()=>showBotPanel("tasks")}>{t.tabs.tasks}</button>
  </div>;
}

function Goals({bot, works}:{bot:BotView;works:BotWork[]}) {
  const {botDesk:d, clipboard}=useUiLanguage().messages;
  const jobs=useBots().flatMap(b=>(b.handoffs??[]).filter(h=>h.delegatedBy===bot.id && h.goal).map(job=>({job,name:b.name})));
  const goals=goalGroups(works,jobs).filter(g=>g.items.some(i=>!jobs.find(j=>j.job.id===i.id)?.job.dismissed));
  return <>{goals.map(g=><details className="bot-goal" key={g.key}>
    <summary>{g.goal}<small>{fmt(d.progress,{done:g.done,total:g.total})}{g.failed ? " · "+fmt(d.failed,{count:g.failed}):""}</small></summary>
    <progress value={g.done} max={g.total} />
    {g.items.map(i=><div key={i.id}>{i.failed?"✕":i.done?"✓":"…"} {i.name}</div>)}
    {g.summary?<><h4>{d.summary}</h4><pre>{g.summary}</pre><CopyTextButton labels={clipboard} text={g.summary} label={d.copy} /></>:<small>{d.pending}</small>}
  </details>)}</>;
}

function Tasks({ bot }: { bot: BotView }) {
  const { messages: { tasks: t, access: l, botDesk } } = useUiLanguage();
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
    { title: botDesk.paused, works: open(work => !!work.pausedAt) },
    { title: t.status.queued, works: open(work => work.status === "queued" && !work.pausedAt) },
    { title: t.notDone, works: ended.filter((work) => botWorkFailed(work) && dayOf(work.endedAt ?? 0) === today) },
    { title: t.today, works: ended.filter((work) => !botWorkFailed(work) && dayOf(work.endedAt ?? work.createdAt) === today) },
    ...(showOld || filtered ? [{ title: t.earlier, works: old }] : []),
  ].filter((group) => group.works.length);
  const scheduled = bot.schedules.filter((schedule) => schedule.enabled && schedule.nextAt);
  return <>
    {controls}
    {!filtered && <Goals bot={bot} works={bot.works} />}
    {error && <p role="alert" className="bot-error">{error}</p>}
    {!groups.length && !scheduled.length && !bot.services?.length && <p className="bot-empty">{fmt(t.empty, { name: bot.name })}</p>}
    {!!bot.services?.length && <div className="bot-task-group"><h3>{t.services}</h3><ul>{bot.services.map((service) => <li key={(service.workId??"")+service.id}><div className="bot-task-line"><ProductStatusDot status={service.state === "ready" ? "running" : service.state === "starting" ? "connecting" : "failed"} size={7} /><strong>{service.projectLabel} · {service.name}</strong><button type="button" className="bot-button" disabled={busy !== null} aria-label={fmt(t.stopService, { name: service.name })} onClick={() => void change(service.id, { action: "stop-service", workId:service.workId, serviceId: service.id })}>{service.state === "ready" || service.state === "starting" ? l.stopWork : t.clear}</button></div><small>{[t.service[service.state], service.url, service.workId && t.unmerged].filter(Boolean).join(" · ")}</small></li>)}</ul></div>}
    {groups.map((group) => <div key={group.title} className="bot-task-group" aria-label={group.title} role="group"><h3>{group.title}<small>{group.works.length}</small></h3><ul>{group.works.map((work) => <Task key={work.id} bot={bot} work={work} busy={busy} change={change} />)}</ul></div>)}
    {scheduled.length > 0 && <div className="bot-task-group"><h3>{t.scheduled}<small>{scheduled.length}</small></h3><ul>{scheduled.map((schedule) => <li key={schedule.id}><div className="bot-task-line"><ProductStatusDot status="idle" size={7} /><strong>{schedule.title}</strong></div><small>{t.next} {new Date(schedule.nextAt!).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</small></li>)}</ul></div>}
    {!showOld && !filtered && old.length > 0 && <button type="button" className="bot-more" onClick={() => setShowOld(true)}>{fmt(t.showEarlier, { count: old.length })}</button>}
  </>;
}

function Task({ bot, work, busy, change }: { bot: BotView; work: BotWork; busy: string | null; change: ReturnType<typeof useBotChange>["change"] }) {
  const { openSession } = useWorkspaceActions(), openInHub = useContext(OpenHubChat);
  const [open, setOpen] = useState(false);
  const [version, reviewed] = useState<string>();
  const [mergeBlock, setMergeBlock] = useState("");
  const { language, messages } = useUiLanguage();
  const { tasks: t, access, chat } = messages;
  const l = botAccessLabels(access);
  const { machine } = work, scope = useWorkspaceScope();
  // Pi's chats are read without their folder; Claude and Codex have none without it.
  const closed = machine && !openInHub ? fmt(t.openInHub, { name: machine.name }) : machine?.offline ? fmt(t.offline, { name: machine.name })
    : work.engine !== "pi" && work.worktree && work.delivery && !work.delivery.retained ? fmt(t.worktreeRemoved, { engine: BOT_ENGINE_LABELS[work.engine] }) : undefined;
  const show = (work: BotWork) => {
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
  const dependencies = workDependencies(work);
  const related = (id: string) => bot.works.find(other => other.id === id);
  const waiting = work.status === "queued" ? dependencies.filter(id => related(id)?.status !== "done") : [];
  const names = (ids: string[]) => ids.map(id => related(id)?.title ?? id).join(" · ");
  const activity = messages.botActivity, desk=messages.botDesk;
  const modelSource = work.modelSource && { chat: desk.modelFromChat, worker: desk.modelFromWorker, machine: desk.modelFromMachine, override: desk.modelOverride, relay: desk.modelRelay, mapping: work.mappedFrom ? fmt(desk.modelMappedFrom, { model: work.mappedFrom.provider + "/" + work.mappedFrom.modelId }) : "" }[work.modelSource];
  const canControl=!work.takeover && !work.once && !work.adopted && !work.delivery && !question;
  const resumable=!!work.pausedAt || work.status==="interrupted";
  const control=(verb:"pause"|"resume"|"switch",engine?:typeof work.engine)=>{
    const hint=verb==="pause"?fmt(desk.pauseHint,{title:work.title}):engine?fmt(desk.switchHint,{title:work.title,engine:BOT_ENGINE_LABELS[engine]}):undefined;
    void change(work.id,{action:verb+"-work",workId:work.id,stamp:controlStamp(work),engine,confirm:!!engine},hint);
  };
  const target = work.projectLabel + " / " + work.worktree?.base;
  const merge = () => {
    void change(work.id, question?.delivery
      ? { action: "answer-question", questionId: question.id, option: "merge", version: question.delivery.version }
      : { action: "merge-work", workId: work.id, endedAt: work.endedAt }, current => {
        const reason = mergeBlockReason(current, access);
        setMergeBlock(reason);
        return reason ? null : mergeConfirmation(work, question, messages, current);
      });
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
      <TaskSummary bot={bot} work={work} />
      {work.preflight === "checking" && work.status === "running" && <small>{desk.preflightChecking}</small>}
      {work.of && <small>{fmt(activity.reviewOf, { title: names([work.of]) })}</small>}
      {waiting.length > 0 ? <small>{dependencies.length > 1 && fmt(activity.progress, { done: dependencies.length - waiting.length, total: dependencies.length }) + " · "}{fmt(activity.waitingFor, { title: names(waiting) })}</small>
        : dependencies.length > 0 && <small>{fmt(activity.after, { title: names(dependencies) })}</small>}
      {botWorkRunning(work) && !!work.checkRounds && <small>{fmt(activity.sentBack, {count:work.checkRounds})}</small>}
    </button>
    {work.interruptedRequest && <p>{messages.tasks.requestExpired}</p>}
    {work.ask && <Ask onReply={work.ask?.question ? (text) => void change(work.id, { action: "reply-work", workId: work.id, askId: work.ask!.id, text }) : undefined} text={work.ask.text} answerable={work.ask.answerable} title={work.title} disabled={locked} onAnswer={(allow) => void change(work.id, { action: "answer-work", workId: work.id, askId: work.ask!.id, allow })} />}
    {!!work.checks?.length && <div className="bot-checks">{work.checks.map((check) => check.ok ? <span key={check.command} data-ok="true">✓ {check.command}</span> : <details key={check.command} data-ok="false"><summary>✕ {check.command}</summary><pre>{check.output || t.noOutput}</pre></details>)}</div>}
    {!!work.missingSkills?.length && <p>{l.missingRemote} {work.missingSkills.join(", ")}</p>}
    {work.error && !failed && <p>{authError ?? workErrorText(work,desk)}</p>}
    {work.status === "failed" && machine && work.engine === "pi" && work.model && !work.once && !work.adopted &&
      !archived && !work.takeover && !["override", "relay", "machine"].includes(work.modelSource ?? "") &&
      (work.issue?.code === "modelUnavailable" || work.error?.startsWith("Model not found:")) &&
      <TaskMapping bot={bot} machine={machine} model={work.mappedFrom ?? work.model}/>}
    {open && <div className="bot-task-detail">
      {!work.once && !work.takeover && <BotEvidence botId={bot.id} work={work.id}
        revision={JSON.stringify([work.endedAt, work.assessment, work.retrospective, work.inspection?.correctionRequested, work.reportPending])} />}
      {authError && <pre>{work.error}</pre>}
      {work.assessment && <p><strong>{t.finding}</strong> · {work.assessment.text}</p>}
      {work.retrospective && <p><strong>{t.retrospective}</strong> · {work.retrospective.text}</p>}
      {work.expectedMinutes && <small>{fmt(t.estimate, { minutes: work.expectedMinutes })}</small>}
      {work.inspection && <small>{fmt(t.reviewCount, { count: work.inspection.count })}</small>}
      <small>{work.id} · {fmt(t.from, { id: work.chatId })}{work.retryOf && " · " + fmt(t.retryOf, { id: work.retryOf })}</small>
      {work.takeover && <p>{work.takeover === "user" ? t.taken : t.taking}</p>}
      {work.autoMerged && <p>{messages.botSettings.autoMerged} · {work.delivery?.commitSha?.slice(0, 8)}</p>}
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
      <dl>{work.preflight && work.preflight !== "checking" && <><dt>{desk.preflight}</dt>
        <dd>{work.preflight === "passed" ? desk.preflightPassed : desk.preflightFailed}</dd></>}
        <dt>{access.sections.agent}</dt><dd>{BOT_ENGINE_LABELS[work.engine]}{work.model?.modelId && <> · {work.model.provider && work.model.provider + "/"}{work.model.modelId}{modelSource && ` (${modelSource})`}</>}{work.effort || work.model?.thinkingLevel ? ` · ${work.effort || work.model?.thinkingLevel}` : ""}{work.relayUsage && <> · {fmt(desk.relayUsage, work.relayUsage)}</>}</dd><dt>{t.access}</dt><dd>{work.access === "read" ? chat.read : work.worktree ? fmt(t.writeBranch, { branch: work.worktree.branch }) : t.writeFolder}</dd>{work.startedAt && <><dt>{t.took}</dt><dd>{took(work.startedAt, work.endedAt ?? now(), language)}</dd></>}</dl>
    </div>}
    <span className="bot-actions">
      {canControl && (!ended || resumable) && <button type="button" className="bot-button" disabled={locked || (resumable && bot.paused)}
        onClick={()=>control(resumable?"resume":"pause")}>{resumable?desk.resume:desk.pause}</button>}
      {canControl && resumable && work.sessionId && <select aria-label={desk.switch} className="bot-button" value="" disabled={locked||bot.paused}
        onChange={e=>control("switch",e.target.value as typeof work.engine)}>
        <option value="" disabled>{desk.switch}</option>
        {BOT_ENGINES.filter(engine=>engine!==work.engine).map(engine=><option value={engine} key={engine}>{BOT_ENGINE_LABELS[engine]}</option>)}
      </select>}
      {quickRetry && <button type="button" className="bot-button" disabled={locked || retrying} aria-label={l.retryRun + " " + work.title}
        onClick={() => void change(work.id, { action: "redo-work", workId: work.id, endedAt: work.endedAt }, [authError, l.retryWork(work.title)].filter(Boolean).join("\n"))}>{l.retryRun}</button>}
      {canArchiveWork(work) && <button type="button" className="bot-button" disabled={locked} aria-label={archiveLabel + " " + work.title}
        onClick={() => void change(work.id, { action: archived ? "restore-work" : "archive-work", workId: work.id, endedAt: work.endedAt })}>{archiveLabel}</button>}
      {work.privateChat && <WorkReview work={work} mode="read" />}
      {work.sessionId && !work.privateChat && <button type="button" className="bot-button" aria-label={fmt(t.open, { title: work.title })} disabled={!!closed} title={closed} onClick={()=>show(work)}>{t.openSession}</button>}
      {!work.privateChat && work.previousSessions?.map(({id,engine})=><button type="button" key={id} className="bot-button" disabled={!!closed} title={closed} onClick={()=>show({...work,sessionId:id,engine})}>{fmt(desk.previousSession,{engine:BOT_ENGINE_LABELS[engine]})}</button>)}
      {!ended && <button type="button" className="bot-button" disabled={locked} aria-label={l.stopWork + " " + work.title}
        onClick={() => void change(work.id, { action: "stop-work", workId: work.id }, l.confirmStopWork(work.title))}>{l.stopWork}</button>}
      {work.autoMerge && !work.delivery && !question && !work.takeover &&
        bot.grants.some(g => sameGrant(g, work) && g.autoMerge === work.autoMerge) &&
        <button type="button" className="bot-button" disabled={locked}
          title={messages.botSettings.holdHint}
          onClick={() => void change(work.id, {action:work.mergeHeld ? "resume-merge" : "hold-merge", workId:work.id, stamp:controlStamp(work)})}>
          {work.mergeHeld ? messages.botSettings.resumeMerge : messages.botSettings.holdMerge}
        </button>}
      {(toDecide(work) || question) && <span className="bot-delivery-actions">
        <DeliveryReview key={question?.id ?? work.id} botId={bot.id} work={work} question={question} disabled={locked} onMergeBlock={setMergeBlock} />
        {mergeBlock && question?.delivery?.action !== "discard" && <small role="alert">{mergeBlock}</small>}
        {!mergeBlock && toDecide(work) && question?.delivery?.action !== "discard" &&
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
  const { tasks:t, access } = useUiLanguage().messages;
  return <>
    {!bot.memories.length && <p className="bot-empty">{t.emptyMemory}</p>}
    {bot.memories.map((memory) => <details key={memory.id} className="bot-fold is-row"><summary><ChevronRight size={13} /><span>{memory.title}</span>
      {memory.check && <small>{memory.check.state === "stale" ? access.staleNote : access.verifiedNote}</small>}</summary><div className="bot-fold-body"><p>{memory.body || t.noDetails}</p></div></details>)}
    <button type="button" className="bot-more" onClick={onEdit}>{bot.memories.length ? t.editMemory : t.addMemory}</button>
  </>;
}

/** Where a Bot's own files are on the disk. */
export function BotFolder({ path }: { path: string }) {
  const { chat, clipboard } = useUiLanguage().messages;
  return <div className="bot-folder"><span>{path}</span><CopyTextButton labels={clipboard} text={path} ariaLabel={chat.copy} /></div>;
}
