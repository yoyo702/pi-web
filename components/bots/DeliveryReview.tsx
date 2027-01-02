"use client";

import { useEffect, useMemo, useState } from "react";
import type { ConfirmRequest } from "@/lib/confirm-action";
import { formatMessage, type UiMessages } from "@/lib/ui-messages";
import { GitMerge } from "lucide-react";
import { BotEvidence } from "./BotEvidence";
import { MarkdownBody } from "@/components/MarkdownBody";
import { DiffView } from "@/components/DiffView";
import { GroupDialog } from "@/components/SessionGroups";
import { botsFor, useBots } from "@/hooks/useBots";
import { useUiLanguage } from "@/hooks/useUiLanguage";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { sameGrant, type BotQuestion, type BotReview, type BotWork } from "@/lib/bot-types";
import { remoteFilePatch, remoteReviewFiles } from "@/lib/bot-git-preview";
import type { BotWorktree } from "@/lib/bot-types";
import { fetchJsonFor } from "@/lib/fetch-json";

type Preview = Partial<BotReview> & { hasPrior?: boolean; changes?: boolean[]; readOnly?: boolean; base?: string; patch?: string; truncated?: boolean; result?: string; prompt?: string; error?: string };
type Props = { botId: string; work: BotWork; question?: BotQuestion; disabled?: boolean; compact?: boolean; onMergeBlock?: (reason: string) => void };

export function mergeBlockReason(review: Partial<BotReview>, access: UiMessages["access"]) {
  if (review.blocked) return review.blocked;
  return review.stagedOnly ? [access.separateIndex, ...(review.stagedFiles ?? [])].join("\n") : "";
}

function filesIn(patch: string) {
  return patch.split(/(?=^diff --git )/m).filter(Boolean).map(part => {
    const header = part.split(/^@@ /m, 1)[0];
    const path = /^(?:\+\+\+ b\/|rename to )([^\t\n]+)/m.exec(header)?.[1]
      ?? /^--- a\/([^\t\n]+)/m.exec(header)?.[1] ?? header.split("\n")[0].split(" b/").pop();
    return { path, part, hunks: header.length !== part.length };
  });
}

/** Direct merge displays the exact snapshot it will approve. Fetching a full patch stays opt-in. */
export function mergeConfirmation(work: BotWork, question: BotQuestion | undefined, messages: UiMessages, current: BotReview): ConfirmRequest {
  const { access: l, tasks: t } = messages;
  const { branch, base } = work.worktree!;
  const title = formatMessage(l.squashTitle, { target: base });
  const target = work.projectLabel + " / " + base;
  const route = branch + " → " + base;
  const change = current.change;
  const stats = change && formatMessage(change.files === 1 ? t.file : t.files, { count: change.files });
  const reason = question?.delivery?.manualReason;
  const explanation = reason && messages.botSettings[reason];
  const report = question?.delivery?.summary?.trim() || work.result?.trim();
  const checks = work.checks ?? [];
  const failures = checks.filter(check => !check.ok);
  const checksText = checks.length && !current.checksCurrent ? l.checksOutdated : failures.length ? [l.checksFailed, ...failures.map(check => check.command)].join(" · ")
    : checks.length ? [l.checksPassed, ...checks.map(check => check.command)].join(" · ") : null;
  return {
    title, destructive: failures.length > 0,
    confirmLabel: failures.length ? l.mergeAnyway : l.squashAction,
    message: [
      formatMessage(l.mergeInto, { task: work.title, target }), route,
      change && `${stats} +${change.added} −${change.removed}`, checksText,
      explanation, l.squashScope, l.mergeEffect, report,
    ].filter(Boolean).join("\n"),
    body: <div className="bot-merge-summary">
      <div className="bot-delivery-target"><GitMerge size={15} />{work.projectLabel} · {branch} → <b>{base}</b></div>
      <div className="bot-merge-commit">
        <small>{l.commitTitle}</small>
        <strong>{work.title}</strong>
        {change && <div>{stats} <span>+{change.added}</span> <span>−{change.removed}</span></div>}
      </div>
      {explanation && <strong>{explanation}</strong>}
      {report && report !== work.title && <MarkdownBody className="bot-delivery-report">{report}</MarkdownBody>}
      {checksText && <strong data-failed={failures.length > 0}>{checksText}</strong>}
      <div className="bot-merge-effect">{l.squashScope} {l.mergeEffect}</div>
    </div>,
  };
}

export function DeliveryReview(props: Props) {
  const { work, question, disabled, compact } = props;
  const [open, setOpen] = useState(false);
  const l = useUiLanguage().messages.review;
  const title = question?.delivery?.action === "discard" ? l.discard : l.review;
  const button = <button type="button" className={compact ? "bot-button is-primary" : "bot-button"} disabled={disabled} aria-label={title + " " + work.title} onClick={() => setOpen(true)}>{title}</button>;
  return <>
    {compact ? <div className="bot-delivery-card"><GitMerge size={16} /><div>
      <strong>{work.title}</strong>
      <span>{question?.delivery?.summary || work.result || work.projectLabel}</span>
      <small>{work.worktree?.branch} → {work.worktree?.base} {work.change && " · +" + work.change.added + " −" + work.change.removed}</small>
    </div>{button}</div> : button}
    {open && <ReviewDialog key={[work.id,work.endedAt,question?.id].join("/")} {...props} title={title} close={() => setOpen(false)} />}
  </>;
}

function CheckResults({ work }: { work: BotWork }) {
  const { botActivity: a } = useUiLanguage().messages;
  return <>
    {work.checks?.map((check, i) => {
      const result = <>{check.ok ? "✓ " : "✕ "}{check.command} <small>· {formatMessage(a.seconds, { seconds: check.seconds })}</small></>;
      return check.output ? <details key={i} data-ok={check.ok}><summary>{result}</summary><pre>{check.output}</pre></details>
        : <div key={i} data-ok={check.ok}>{result}</div>;
    })}
    {work.skippedChecks?.map((command, i) => <div key={i}>{a.skipped} · {command}</div>)}
  </>;
}

function ReviewDialog({ botId, work, question, title, close, onMergeBlock }: Props & { title: string; close(): void }) {
  const { review: l, access, botActivity: a, botDesk: desk, botSettings, dialog } = useUiLanguage().messages, scope = useWorkspaceScope();
  const [data, setData] = useState<Preview>(), [error, fail] = useState(""), [busy, setBusy] = useState(false);
  const [revision, reload] = useState(0), [index, select] = useState(0);
  const request = question?.delivery, discard = request?.action === "discard";
  const bot = useBots().find(b => b.id === botId);
  const [editing, edit] = useState(false), [feedback, setFeedback] = useState("");
  const [since, compare] = useState(false), [comments, annotate] = useState<string[]>([]);
  const [removed, markRemoved] = useState(false);
  const [attach, setAttach] = useState(false), [line, setLine] = useState("");
  const [previewError, setPreviewError] = useState("");
  const previews = discard ? [] : (bot?.grants.find(g => sameGrant(g,work) && (!work.machine || g.access==="write" && g.worktree))?.services ?? [])
    .filter(config => config.url).map(config => ({
      config, service: bot?.services?.find(s => s.workId === work.id && s.name === config.name && s.url === config.url && (s.state === "starting" || s.state === "ready")),
    }));
  const previewActive = previews.some(p => p.service);
  const stale = !!(request && data?.version && data.version !== request.version);
  const mergeBlock = data && !discard ? mergeBlockReason(data, access) : "";
  const outdated = !!work.checks?.length && !data?.checksCurrent;
  const failed = !outdated && work.checks?.some(c => !c.ok);
  const report = request?.summary || data?.result || work.result;
  const files = useMemo(() => filesIn(data?.patch ?? ""), [data]);
  const file = files[index];
  const currentNote = feedback.trim() ? (attach && file?.path ? file.path + (line ? ":" + (removed ? "-" : "") + line : "") + "\n" : "") + feedback.trim() : "";
  const notes = [...comments, currentNote].filter(Boolean).join("\n\n");
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ id: botId, work: work.id, diff: "1", ...(since && {since:"1"}) });
    void fetchJsonFor(scope).fetchJsonWithTimeout<Preview>("/api/bots?" + query, { signal: controller.signal, cache: "no-store" }, 30000)
      .then(({ response, body }) => {
        if (controller.signal.aborted) return;
        if (!response.ok || (!body?.readOnly && (!body?.version || typeof body.patch !== "string"))) throw new Error(body?.error || l.error);
        setData(body);
        if (!discard) onMergeBlock?.(mergeBlockReason(body, access));
      }).catch(cause => { if (!controller.signal.aborted) fail(cause instanceof Error ? cause.message : l.error); });
    return () => controller.abort();
  }, [botId, work.id, scope, revision, l.error, since, discard, onMergeBlock, access]);

  function refresh() {
    fail(""); setPreviewError(""); compare(false); annotate([]); setFeedback(""); setData(undefined); select(0); reload(n => n + 1);
  }

  async function togglePreview(name: string, serviceId?: string) {
    setBusy(true); setPreviewError("");
    try {
      const { bots } = await botsFor(scope).changeBots(serviceId
        ? { action: "stop-service", id: botId, workId:work.id, serviceId }
        : { action: "start-service", id: botId, projectRoot: work.projectRoot, workId: work.id, name });
      if (serviceId) refresh();
      else {
        const services = bots.find(b => b.id === botId)?.services?.filter(s => s.workId === work.id && s.name === name);
        if (!services?.some(s => s.state === "ready")) setPreviewError(services?.length ? l.unavailable : l.occupied);
      }
    } catch (cause) { setPreviewError(cause instanceof Error ? cause.message : l.unavailable); }
    finally { setBusy(false); }
  }

  async function requestChanges() {
    if (busy || error || bot?.paused || !notes || previewActive || stale || !data?.version) return;
    setBusy(true);

    try {
      await botsFor(scope).changeBots({ action: "request-changes", id: botId, workId: work.id, endedAt: work.endedAt,
        version: data.version, questionId: question?.id, text: notes });
      close();
    } catch (cause) { fail(cause instanceof Error ? cause.message : l.error); }
    finally { setBusy(false); }
  }

  async function decide(reject = false) {
    if (busy || (!reject && (previewActive || !data?.version || stale || (!discard && (!(since ? data.change?.files : files.length) || data.stagedOnly || data.blocked))))) return;
    setBusy(true);
    try {
      await botsFor(scope).changeBots(question && request
        ? { action: "answer-question", id: botId, questionId: question.id, option: reject ? "reject" : request.action, version: data?.version }
        : { action: "merge-work", id: botId, workId: work.id, endedAt: work.endedAt, version: data?.version });
      close();
    } catch (cause) { fail(cause instanceof Error ? cause.message : l.error); }
    finally { setBusy(false); }
  }

  return <GroupDialog wide title={title} closeLabel={l.close} busy={busy} onClose={close}>
    <div className="bot-delivery-body">
      <h2 tabIndex={-1} data-autofocus>{work.title}</h2>
      <div className="bot-delivery-target"><GitMerge size={15} />{[work.machine?.name, work.projectLabel, work.worktree?.branch].filter(Boolean).join(" · ")} → <b>{work.worktree?.base}</b></div>
      {request?.manualReason && <p>{botSettings[request.manualReason]}</p>}
      <h3>{report ? a.report : l.task}</h3>
      <MarkdownBody className="bot-delivery-report">{report || data?.prompt || work.prompt || work.title}</MarkdownBody>
      {request?.verify && <><h3>{l.verify}</h3><MarkdownBody className="bot-delivery-report">{request.verify}</MarkdownBody></>}
      {!!previews.length && <>
        <h3>{l.preview}</h3>
        {previews.map(({ config, service }) => <div className="bot-preview" key={config.name}>
          <div><strong>{config.name}</strong> · {work.machine && work.machine.name+" · "}{config.url}<code>{config.command}</code></div>
          {service?.state === "starting" && <span>{l.starting}</span>}
          {service?.state === "ready" && !work.machine && <a className="bot-button" href={service.url} target="_blank" rel="noopener noreferrer">{l.open} ↗</a>}
          <button className="bot-button" type="button" disabled={editing || busy || (!service && (!data || stale || !!error))}
            onClick={() => void togglePreview(config.name, service?.id)}>{service ? l.stop : l.start}</button>
        </div>)}
        {previewError && <strong role="alert">{previewError}</strong>}
      </>}
      <h3>{data?.checksCurrent && work.checks?.length ? a.currentChecks : l.checks}</h3>
      <div className="bot-checks">
        {!work.checks?.length ? l.none : !data ? (!error && l.loading) : outdated ?
          <details><summary>{access.checksOutdated}</summary><CheckResults work={work} /></details> : <CheckResults work={work} />}
      </div>
      {!work.once && !work.takeover && <BotEvidence botId={botId} work={work.id} version={!stale && !error && !discard ? data?.version : undefined} />}
      {(data?.hasPrior || since) && <div className="bot-actions">
        <button type="button" disabled={busy || editing || comments.length>0} className="bot-button" aria-pressed={since}
          onClick={()=>{fail(""); setData(undefined); select(0); compare(!since);}}>{since?desk.total:desk.since}</button>
        <small>{since ? desk.since : desk.total}</small>
      </div>}
      <h3>{l.files}{data && !data.readOnly && " · " + files.length}</h3>
      {data?.readOnly && work.machine && work.worktree ? <RemoteComparison machine={work.machine.id} tree={work.worktree} />
        : file ? <div className="bot-delivery-files">
        <nav aria-label={l.files}>{files.map(({ path }, i) => <button key={i} type="button" title={path} aria-current={i === index} disabled={editing && !!feedback.trim()} onClick={() => {select(i);setAttach(false);setLine("");markRemoved(false);}}>{path}{data?.changes?.[i] && <small className="bot-revised">{a.revised}</small>}</button>)}</nav>
        <div key={index} className="bot-delivery-patch">{file.hunks && file.part.length < 100_000 ? <DiffView patch={file.part} quoteLabel={desk.add} quoteReady={!busy && !feedback.trim() && !stale && !previewActive && !error}
          quote={discard || work.takeover || work.adopted || work.once || !work.sessionId || !data?.version || data.blocked || bot?.paused ? undefined : row=>{
            setAttach(true); edit(true); setLine(String(row.newLineNo ?? row.oldLineNo)); markRemoved(row.newLineNo===null);
          }} /> : <pre>{file.part}</pre>}</div>
      </div> : !error && <p role="status">{data ? l.empty : l.loading}</p>}
    </div>
    <div className="bot-delivery-footer">
      {(error || stale || data?.truncated) && <strong role="alert">{error || (stale ? l.stale : l.partial)}</strong>}
      {mergeBlock && <strong role="alert">{mergeBlock}</strong>}
      {discard && data?.stagedOnly && <strong role="alert">{access.discardIndex}</strong>}
      {data?.readOnly && <span role="status">{l.legacy}</span>}
      {!editing && data?.version && !stale && !error && !mergeBlock && <span>{failed && !discard && <strong>{l.failed} · </strong>}{previewActive ? l.running : discard ? l.loss : l.effect}</span>}
      {editing ? <form className="bot-feedback" onSubmit={event => { event.preventDefault(); void requestChanges(); }}>
        {comments.map((note,i)=><div className="bot-note" key={i}><span>{note}</span><button type="button" className="bot-button" onClick={()=>annotate(comments.filter((_,n)=>n!==i))}>{desk.remove}</button></div>)}
        {file?.path && <label><input type="checkbox" checked={attach} onChange={e => setAttach(e.target.checked)} /> {a.file} · {file.path}</label>}
        {attach && <input type="number" min={1} max={99999999} aria-label={a.line} placeholder={a.line} value={line} onChange={e => {setLine(e.target.value);markRemoved(false);}} />}
        <textarea autoFocus aria-label={a.feedback} placeholder={a.feedback} value={feedback} maxLength={16000} rows={3} onChange={e => setFeedback(e.target.value)} />
        <div className="bot-actions">
          <button type="button" className="bot-button" disabled={busy} onClick={() => {edit(false); annotate([]);setFeedback("");}}>{dialog.cancel}</button>
          <button type="button" className="bot-button" disabled={busy || !currentNote || comments.length>=30} onClick={()=>{
            annotate([...comments,currentNote]);setFeedback("");setAttach(false);setLine("");markRemoved(false);
          }}>{desk.add}</button>
          <button type="submit" className="bot-button is-primary" disabled={busy || !notes || stale || previewActive || !!error || bot?.paused}>{a.send}</button>
        </div>
      </form> : <>
      {!discard && !work.takeover && !work.adopted && !work.once && work.sessionId && data?.version && !data.blocked &&
        <button type="button" className="bot-button" disabled={busy || previewActive || stale || !!error || bot?.paused}
          onClick={() => {
            markRemoved(false); setLine(""); setAttach(false);
            if (data.stagedOnly && !feedback && !comments.length) setFeedback(access.indexFeedback);
            edit(true);
          }}>{a.fix}</button>}
      <button type="button" className="bot-button" disabled={busy} onClick={refresh}>{l.refresh}</button>
      {request && <button className="bot-button" type="button" disabled={busy} onClick={() => void decide(true)}>{l.reject}</button>}
      {!mergeBlock && <button type="button" className={"bot-button " + (discard || failed ? "is-danger" : "is-primary")}
        disabled={busy || previewActive || !!error || !data?.version || stale || (!discard && (!(since ? data.change?.files : files.length) || data.stagedOnly || !!data.blocked))} onClick={() => void decide()}>
        {discard ? l.remove : l.merge + " " + work.worktree?.base}
      </button>}
      </>}
    </div>
  </GroupDialog>;
}

function RemoteComparison({ machine, tree }: { machine: string; tree: BotWorktree }) {
  const l = useUiLanguage().messages.review, scope = useWorkspaceScope();
  const { path, repoRoot, baseSha, branch, base } = tree;
  const checkout = useMemo(() => ({ path, repoRoot, baseSha, branch, base }), [path, repoRoot, baseSha, branch, base]);
  const [files, setFiles] = useState<Awaited<ReturnType<typeof remoteReviewFiles>>>();
  const [index, select] = useState(0);
  const [patch, setPatch] = useState<string>();
  const file = files?.[index];
  useEffect(() => {
    const controller = new AbortController();
    void remoteReviewFiles(scope, machine, checkout, controller.signal).catch(() => []).then(items => {
      if (!controller.signal.aborted) setFiles(items);
    });
    return () => controller.abort();
  }, [machine, checkout, scope]);
  useEffect(() => {
    if (!file || file.dirty) return;
    const controller = new AbortController();
    void remoteFilePatch(scope, machine, checkout, file.name, controller.signal).catch(() => "").then(value => {
      if (!controller.signal.aborted) setPatch(value);
    });
    return () => controller.abort();
  }, [machine, checkout, scope, file]);
  if (!file) return <p role="status">{files ? l.mismatch : l.loading}</p>;
  return <>
    <p>{l.candidate}</p>
    <div className="bot-delivery-files">
      <nav aria-label={l.files}>{files?.map(({ name }, i) => <button key={name} type="button" title={name} aria-current={i === index}
        onClick={() => { if (index !== i) { setPatch(undefined); select(i); } }}>{name}</button>)}</nav>
      <div key={index} className="bot-delivery-patch">
        {file.dirty ? <p>{l.dirty}</p> : patch === undefined ? <p>{l.loading}</p> : !patch ? <p>{l.unsupported}</p>
          : patch.length < 100_000 ? <DiffView patch={patch} /> : <pre>{patch}</pre>}
      </div>
    </div>
  </>;
}
