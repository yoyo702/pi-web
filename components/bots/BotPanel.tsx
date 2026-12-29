"use client";

import { useCallback, useContext, useEffect, useState } from "react";
import { ArrowUp, ChevronRight, File, Folder, Settings } from "lucide-react";
import { botsFor, useBots } from "@/hooks/useBots";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { BOT_ENGINE_LABELS, BOT_WORK_ENDED, BOT_WORK_LABELS, botWorkDeliverable, botWorkToDecide as toDecide, type BotView, type BotWork } from "@/lib/bot-types";
import { confirmAction } from "@/lib/confirm-action";
import { encodeFilePathForApi } from "@/lib/file-paths";
import { CopyTextButton } from "../CopyTextButton";
import { ProductStatusDot } from "../ProductStatus";
import { OpenHubChat } from "../hub/HubLaunch";
import { useWorkspaceActions } from "../workspace/WorkspaceActions";
import { EngineIcon } from "../EngineIcon";

const PANEL_TABS = ["tasks", "memory", "files"] as const;
export type BotPanelTab = typeof PANEL_TABS[number];
const LABELS: Record<BotPanelTab, string> = { tasks: "Tasks", memory: "Memory", files: "Files" };
const DOTS = { queued: "idle", running: "running", waiting_user: "approval", checking: "running", done: "completed", failed: "failed", stopped: "idle", interrupted: "failed" } as const;
const SERVICES = { starting: "Starting", ready: "Running", external: "Running", failed: "Failed to start", exited: "Exited" } as const;
/** The rest of the sentence tells the agent which tool to use. */
const forUser = (error: string) => error.split(/；(?:会话还在，)?可以用 bot_/)[0];
const failedCheck = (work: BotWork) => work.checks?.find((check) => !check.ok);
const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const took = (from: number, to: number) => { const minutes = Math.max(1, Math.round((to - from) / 60_000)); return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`; };
const now = () => Date.now();
const dayOf = (at: number) => new Date(at).toDateString();

/** Changes a Bot from a list of its work, keeping what is under way and what went wrong. */
export function useBotChange(bot: BotView | undefined) {
  const { changeBots } = botsFor(useWorkspaceScope());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const change = useCallback(async (key: string, body: Record<string, unknown>, question?: string) => {
    if (!bot || (question && !await confirmAction(question))) return;
    setBusy(key); setError(null);
    try { await changeBots({ id: bot.id, ...body }); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not change this work"); }
    finally { setBusy(null); }
  }, [bot, changeBots]);
  return { busy, error, change };
}

/** Beside a Bot's chats: its tasks, memory and files. */
export function BotPanel({ workspace, tab, onTab }: { workspace: string; tab: BotPanelTab; onTab(tab: BotPanelTab): void }) {
  const bot = useBots().find((item) => item.workspace === workspace);
  const { manageBots } = useWorkspaceActions();
  if (!bot) return null;
  const waiting = bot.works.filter((work) => work.status === "waiting_user").length + (bot.questions?.length ?? 0), decide = bot.works.filter(toDecide).length;
  return <section className="bot-side" aria-label={`${bot.name} panel`}>
    <header><div role="tablist" aria-label="Bot panel">{PANEL_TABS.map((id) => {
      const count = id === "tasks" ? waiting + decide : id === "memory" ? bot.memories.length : 0;
      return <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => onTab(id)}>{LABELS[id]}{count > 0 && <small data-waiting={id === "tasks" && waiting > 0 || undefined}>{count}</small>}</button>;
    })}</div><button type="button" className="bot-icon-button" aria-label={`Settings of ${bot.name}`} title="Bot settings" onClick={() => manageBots(bot.id)}><Settings size={15} /></button></header>
    <div className="bot-side-body" role="tabpanel" aria-label={LABELS[tab]}>
      {tab === "tasks" && <Tasks bot={bot} />}
      {tab === "memory" && <MemoryList bot={bot} onEdit={() => manageBots(bot.id, "memory")} />}
      {tab === "files" && <BotFiles root={bot.workspace} />}
    </div>
  </section>;
}

function Tasks({ bot }: { bot: BotView }) {
  const { busy, error, change } = useBotChange(bot);
  const [showOld, setShowOld] = useState(false);
  const today = dayOf(now()), ended = bot.works.filter((work) => BOT_WORK_ENDED.has(work.status) && !toDecide(work));
  const open = (test: (work: BotWork) => boolean) => bot.works.filter((work) => !BOT_WORK_ENDED.has(work.status) && test(work));
  const old = ended.filter((work) => dayOf(work.endedAt ?? work.createdAt) !== today);
  const groups: { title: string; works: BotWork[] }[] = [
    { title: "Waits for you", works: open((work) => work.status === "waiting_user") },
    { title: "To merge", works: bot.works.filter(toDecide) },
    { title: "Working", works: open((work) => work.status === "running" || work.status === "checking") },
    { title: "Queued", works: open((work) => work.status === "queued") },
    { title: "Not done", works: ended.filter((work) => (work.status === "failed" || work.status === "interrupted") && dayOf(work.endedAt ?? 0) === today) },
    { title: "Today", works: ended.filter((work) => work.status !== "failed" && work.status !== "interrupted" && dayOf(work.endedAt ?? work.createdAt) === today) },
    ...(showOld ? [{ title: "Earlier", works: old }] : []),
  ].filter((group) => group.works.length);
  const scheduled = bot.schedules.filter((schedule) => schedule.enabled && schedule.nextAt);
  return <>
    {error && <p role="alert" className="bot-error">{error}</p>}
    {!groups.length && !scheduled.length && !bot.services?.length && <p className="bot-empty">Nothing is waiting and nothing is running. Tell {bot.name} what to do in the chat.</p>}
    {!!bot.services?.length && <div className="bot-task-group"><h3>Services</h3><ul>{bot.services.map((service) => <li key={service.id}><div className="bot-task-line"><ProductStatusDot status={service.state === "ready" ? "running" : service.state === "starting" ? "connecting" : "failed"} size={7} /><strong>{service.projectLabel} · {service.name}</strong><button type="button" className="bot-button" disabled={busy !== null} aria-label={`Stop service ${service.name}`} onClick={() => void change(service.id, { action: "stop-service", serviceId: service.id })}>{service.state === "ready" || service.state === "starting" ? "Stop" : "Clear"}</button></div><small>{[SERVICES[service.state], service.url, service.workId && "with changes not merged yet"].filter(Boolean).join(" · ")}</small></li>)}</ul></div>}
    {groups.map((group) => <div key={group.title} className="bot-task-group" aria-label={group.title} role="group"><h3>{group.title}<small>{group.works.length}</small></h3><ul>{group.works.map((work) => <Task key={work.id} work={work} busy={busy} change={change} />)}</ul></div>)}
    {scheduled.length > 0 && <div className="bot-task-group"><h3>Scheduled<small>{scheduled.length}</small></h3><ul>{scheduled.map((schedule) => <li key={schedule.id}><div className="bot-task-line"><ProductStatusDot status="idle" size={7} /><strong>{schedule.title}</strong></div><small>next {new Date(schedule.nextAt!).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</small></li>)}</ul></div>}
    {!showOld && old.length > 0 && <button type="button" className="bot-more" onClick={() => setShowOld(true)}>Show {old.length} earlier</button>}
  </>;
}

function Task({ work, busy, change }: { work: BotWork; busy: string | null; change: ReturnType<typeof useBotChange>["change"] }) {
  const { openSession } = useWorkspaceActions(), openInHub = useContext(OpenHubChat);
  const [open, setOpen] = useState(false);
  const { machine } = work;
  // Pi's chats are read without their folder; Claude and Codex have none without it.
  const closed = machine && !openInHub ? `It is on ${machine.name}. Open TianForge from the Hub to go there.` : machine?.offline ? `${machine.name} is offline`
    : work.engine !== "pi" && work.worktree && work.delivery ? `Its worktree is gone, and ${BOT_ENGINE_LABELS[work.engine]} opens a chat only in its folder. What it reported is under the title.` : undefined;
  const show = () => {
    const chat = { title: work.title, cwd: work.cwd ?? work.projectRoot, projectRoot: work.projectRoot };
    if (machine) openInHub?.({ ...chat, machineId: machine.id, kind: work.engine, id: work.sessionId!, updatedAt: work.endedAt ?? work.startedAt ?? work.createdAt });
    else openSession({ ...chat, kind: work.engine, sessionId: work.sessionId! });
  };
  const failed = failedCheck(work), ended = BOT_WORK_ENDED.has(work.status), locked = busy !== null;
  const merge = () => void change(work.id, { action: "merge-work", workId: work.id, endedAt: work.endedAt }, `Merge “${work.title}” into ${work.worktree!.base} of ${work.projectLabel} as one commit? ${failed ? `The check “${failed.command}” FAILED.` : work.checks?.length ? "Its checks passed." : "No checks ran on it."} Nothing is pushed.`);
  return <li data-state={work.status}>
    <button type="button" className="bot-task-open" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className="bot-task-line"><ProductStatusDot status={work.quietSince ? "approval" : DOTS[work.status]} size={7} /><strong title={work.title}>{work.title}</strong><ChevronRight size={13} /></span>
      <small><EngineIcon engine={work.engine} size={11} />{[work.projectLabel, machine?.offline && (ended || work.dispatched ? `${machine.name} is offline` : `waits for ${machine.name}`), work.worker, work.quietSince ? `silent since ${clock(work.quietSince)}` : work.status === "queued" && work.resumeAt ? `usage limit, goes on at ${clock(work.resumeAt)}` : ended && work.endedAt ? clock(work.endedAt) : BOT_WORK_LABELS[work.status],
        work.delivery ? work.delivery.state : work.worktree && work.change?.files ? `${work.change.files} file${work.change.files === 1 ? "" : "s"} +${work.change.added} −${work.change.removed}` : null].filter(Boolean).join(" · ")}</small>
    </button>
    {work.ask && <Ask text={work.ask.text} answerable={work.ask.answerable} title={work.title} disabled={locked} onAnswer={(allow) => void change(work.id, { action: "answer-work", workId: work.id, askId: work.ask!.id, allow })} />}
    {!!work.checks?.length && <div className="bot-checks">{work.checks.map((check) => check.ok ? <span key={check.command} data-ok="true">✓ {check.command}</span> : <details key={check.command} data-ok="false"><summary>✕ {check.command}</summary><pre>{check.output || "No output"}</pre></details>)}</div>}
    {work.error && !failed && <p>{forUser(work.error)}</p>}
    {open && <div className="bot-task-detail">
      {work.result && <pre>{work.result}</pre>}
      <dl><dt>Agent</dt><dd>{BOT_ENGINE_LABELS[work.engine]}{work.model?.modelId ? ` · ${work.model.modelId}` : ""}{work.effort || work.model?.thinkingLevel ? ` · ${work.effort || work.model?.thinkingLevel}` : ""}</dd><dt>Access</dt><dd>{work.access === "read" ? "Read" : work.worktree ? `Write, on ${work.worktree.branch}` : "Write, in the folder itself"}</dd>{work.startedAt && <><dt>Took</dt><dd>{took(work.startedAt, work.endedAt ?? now())}</dd></>}</dl>
    </div>}
    <span className="bot-actions">
      {work.sessionId && <button type="button" className="bot-button" aria-label={`Open ${work.title}`} disabled={!!closed} title={closed} onClick={show}>Open session</button>}
      {!ended && <button type="button" className="bot-button" disabled={locked} aria-label={`Stop ${work.title}`} onClick={() => void change(work.id, { action: "stop-work", workId: work.id })}>Stop</button>}
      {toDecide(work) && <button type="button" className={`bot-button${failed ? "" : " is-primary"}`} disabled={locked} aria-label={`Merge ${work.title}`} onClick={merge}>{busy === work.id ? "Working…" : "Merge"}</button>}
      {/* Also without a change to merge: its worktree is still there. */}
      {botWorkDeliverable(work) && <button type="button" className="bot-button" disabled={locked} aria-label={`Discard ${work.title}`} onClick={() => void change(work.id, { action: "discard-work", workId: work.id, endedAt: work.endedAt }, `Discard ${toDecide(work) ? "every change" : "the worktree"} of “${work.title}”? ${work.change?.files === 0 ? "It changed no files. " : work.change ? "" : "What it changed could not be read. "}Its worktree and branch are deleted.`)}>Discard</button>}
    </span>
  </li>;
}

export function Ask({ text, answerable, title, disabled, onAnswer }: { text: string; answerable: boolean; title: string; disabled: boolean; onAnswer(allow: boolean): void }) {
  return <div className="bot-ask"><pre>{text}</pre>{answerable ? <span className="bot-actions"><button type="button" className="bot-button is-primary" disabled={disabled} aria-label={`Allow for ${title}`} onClick={() => onAnswer(true)}>Allow</button><button type="button" className="bot-button" disabled={disabled} aria-label={`Deny for ${title}`} onClick={() => onAnswer(false)}>Deny</button></span> : <small>Open its session to answer.</small>}</div>;
}

function MemoryList({ bot, onEdit }: { bot: BotView; onEdit(): void }) {
  return <>
    {!bot.memories.length && <p className="bot-empty">Nothing noted yet. What it learns about your projects and preferences collects here.</p>}
    {bot.memories.map((memory) => <details key={memory.id} className="bot-fold is-row"><summary><ChevronRight size={13} /><span>{memory.title}</span></summary><div className="bot-fold-body"><p>{memory.body || "No details"}</p></div></details>)}
    <button type="button" className="bot-more" onClick={onEdit}>{bot.memories.length ? "Edit memory" : "Note something"}</button>
  </>;
}

/** Where a Bot's own files are on the disk. */
export const BotFolder = ({ path }: { path: string }) => <div className="bot-folder"><span>{path}</span><CopyTextButton text={path} ariaLabel="Copy folder path" /></div>;

/** The Bot's own folder, a level at a time: notes and files its chats keep. */
function BotFiles({ root }: { root: string }) {
  const { fetch } = useWorkspaceScope();
  const { openFile } = useWorkspaceActions();
  const [folder, setFolder] = useState(root);
  const [entries, setEntries] = useState<{ name: string; isDir: boolean }[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setEntries(null); setError(null);
    fetch(`/api/files/${encodeFilePathForApi(folder)}?type=list&hideHidden=1`, { signal: controller.signal, cache: "no-store" }).then(async (response) => {
      const body = await response.json() as { entries?: { name: string; isDir: boolean }[]; error?: string };
      if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
      setEntries(body.entries ?? []);
    }).catch((cause) => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not read the folder"); });
    return () => controller.abort();
  }, [fetch, folder]);
  return <>
    <BotFolder path={folder} />
    {folder !== root && <button type="button" className="bot-file" onClick={() => setFolder(folder.slice(0, folder.lastIndexOf("/")))}><ArrowUp size={14} />{folder.slice(root.length + 1)}</button>}
    {error && <p role="alert" className="bot-error">{error}</p>}
    {entries && !entries.length && <p className="bot-empty">No files yet. Notes and files that its chats keep show here.</p>}
    {entries?.map((entry) => <button key={entry.name} type="button" className="bot-file" onClick={() => entry.isDir ? setFolder(`${folder}/${entry.name}`) : openFile(`${folder}/${entry.name}`)}>{entry.isDir ? <Folder size={14} /> : <File size={14} />}{entry.name}</button>)}
  </>;
}
