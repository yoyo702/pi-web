"use client";

import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { botChatLabels } from "@/lib/bot-chat-labels";
import { followWorkOrigins, rememberedOrigin, workOrigin } from "@/lib/bot-work-origin";
import { TaskSummary } from "./TaskSummary";
import { formatMessage as fmt } from "@/lib/ui-messages";
import { useUiLanguage } from "@/hooks/useUiLanguage";
import { OpenHubChat } from "@/components/hub/HubLaunch";
import { ArrowLeft, ChevronRight, ListChecks, X } from "lucide-react";
import { botsFor, useBots } from "@/hooks/useBots";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { DeliveryReview } from "./DeliveryReview";
import { botWorkRunning, type BotWork, botWorkToDecide, botStatus, parseBotMention, type BotEngine, type BotHandoff, type BotHandoffSource, type BotView } from "@/lib/bot-types";
import { draftStoreFor } from "@/lib/draft-store";
import { handoffChatsFor } from "@/lib/handoff-chats";
import { MarkdownBody } from "../MarkdownBody";
import { ProductStatusDot } from "../ProductStatus";
import { useWorkspaceActions } from "../workspace/WorkspaceActions";
import { BotDelegate } from "./BotTopics";
import { BotAvatar } from "./BotAvatar";
import { Ask, useBotChange } from "./BotPanel";

/** `draft` is the key of its draft, which tells new chats apart until they have an id. */
interface ChatPlace extends BotHandoffSource { draft: string }
/** The chat a composer belongs to, so that `@bot` can say where a job came from. */
export const ChatSource = createContext<ChatPlace | null>(null);

/** The value of ChatSource. When the chat gets its id, what it handed out before stays with it. */
export function useChatPlace({ engine, sessionId, cwd, title, draft }: ChatPlace): ChatPlace {
  const { move } = handoffChatsFor(useWorkspaceScope()), last = useRef({ sessionId, draft });
  useEffect(() => {
    const before = last.current;
    last.current = { sessionId, draft };
    if (sessionId && !before.sessionId) move(before.draft, sessionId);
  }, [draft, move, sessionId]);
  return useMemo(() => ({ engine, sessionId, cwd, title, draft }), [cwd, draft, engine, sessionId, title]);
}

/** Above every composer. In a Bot's chat: what waits for the user, and its state. Elsewhere: jobs given to Bots from here. */
export function BotStrip({ engine, sessionId, cwd, draft }: { engine: BotEngine; sessionId: string | null; cwd: string; draft: string }) {
  const { current, subscribe } = handoffChatsFor(useWorkspaceScope()), chats = useSyncExternalStore(subscribe, current, current);
  const bots = useBots(), bot = bots.find((item) => item.workspace === cwd);
  const machine = useWorkspaceScope().workspaceMachine(), openInHub = useContext(OpenHubChat);
  const { openSession } = useWorkspaceActions();
  const labels = botChatLabels(useUiLanguage().messages.chat);
  const remembered = useSyncExternalStore(followWorkOrigins, () => rememberedOrigin(machine, engine, sessionId), () => undefined);
  const source = workOrigin(machine, engine, sessionId, bots, remembered);

  const jobs = bots.flatMap((item) => (item.handoffs ?? []).filter((job) => !job.dismissed && job.from.engine === engine && job.from.cwd === cwd && [sessionId, draft].includes(job.from.sessionId || (chats[job.id] ?? null))).map((job) => ({ bot: item, job })))
    .sort((a, b) => a.job.createdAt - b.job.createdAt);
  const cards = jobs.map(({ bot: owner, job }) => <HandedOver key={job.id} bot={owner} job={job} />);
  if (source && (source.machine === machine || (source.machine && openInHub))) {
    const back = () => {
      const chat = { cwd: source.workspace, projectRoot: source.workspace, kind: source.engine, title: source.name };
      if (source.machine && source.machine !== machine) openInHub?.({ ...chat, machineId: source.machine, id: source.chatId, updatedAt: source.updatedAt });
      else openSession({ ...chat, sessionId: source.chatId });
    };
    return <div className="bot-strip">
      <button className="bot-strip-line bot-work-back" type="button" onClick={back} title={labels.backHint + " · " + source.title}
        aria-label={labels.backToChat(source.name)}>
        <ArrowLeft size={14} /><strong>{labels.backToChat(source.name)}</strong><span>{source.title}</span>
      </button>
      {cards}
    </div>;
  }
  if (bot) return <><BotState bot={bot} chatId={sessionId} />{cards}</>;
  return jobs.length ? <div className="bot-strip">{cards}</div> : null;
}

function ChatReviews({ bot, chatId }: { bot: BotView; chatId: string | null }) {
  if (!chatId) return null;
  const reviews = bot.works.flatMap(work => {
    const question = bot.questions?.find(q => q.delivery?.workId === work.id);
    if (question ? question.chatId !== chatId : work.chatId !== chatId || !botWorkToDecide(work)) return [];
    return [<DeliveryReview key={question?.id ?? work.id} compact botId={bot.id} work={work} question={question} />];
  });
  return reviews.length ? <div className="bot-chat-reviews">{reviews}</div> : null;
}

function RunningTasks({ works, chatId }: { works: BotWork[]; chatId: string | null }) {
  const { tasks: t } = useUiLanguage().messages;
  const other = (work: BotWork) => !!chatId && !!work.chatId && work.chatId !== chatId;
  const running = works.filter(botWorkRunning).sort((a, b) => Number(other(a)) - Number(other(b)));
  return <ul className="bot-running" aria-label={t.working}>{running.map(work =>
    <RunningTask key={work.id} work={work} otherChat={other(work)} />
  )}</ul>;
}

function RunningTask({ work, otherChat }: { work: BotWork; otherChat: boolean }) {
  const [open, setOpen] = useState(false);
  const detail = work.prompt?.trim();
  const row = <TaskSummary compact={!open} work={work} otherChat={otherChat} expandable={!!detail} />;
  return <li>
    {detail ? <button type="button" className="bot-task-open" aria-expanded={open} onClick={() => setOpen(!open)}>{row}</button> : <div className="bot-running-row">{row}</div>}
    {open && detail && <MarkdownBody className="bot-running-detail">{detail}</MarkdownBody>}
  </li>;
}

function BotState({ bot, chatId }: { bot: BotView; chatId: string | null }) {
  const { showBotPanel } = useWorkspaceActions();
  const { busy, error, change } = useBotChange(bot);
  const { tasks: t } = useUiLanguage().messages;
  const { state, text, running, onlyRunning } = botStatus(bot, undefined, t.summary), held = chatId ? bot.heldReports?.[chatId] : undefined;
  const questions = (bot.questions ?? []).filter((question) => question.chatId === chatId), asks = bot.works.filter((work) => work.status === "waiting_user" && work.ask && (!chatId || work.chatId === chatId));
  return <div className="bot-strip" role="region" aria-label={fmt(t.stateOf, { name: bot.name })}>
    {error && <p role="alert" className="bot-error">{error}</p>}
    {held && <p role="status">{held === "stopped" ? "Results are waiting because you pressed Stop. Send a message to go on." : `Woken ${bot.limits.maxRounds} times without you. Send a message to go on.`}</p>}
    <ChatReviews bot={bot} chatId={chatId} />
    {questions.filter(q => !q.delivery || !bot.works.some(w => w.id === q.delivery?.workId)).map((question) => <div key={question.id} className="bot-question" role="group" aria-label="Question"><strong>{question.question}</strong>{question.detail && <pre>{question.detail}</pre>}
      <span className="bot-actions">{question.options.filter(option => !question.delivery || option === "reject").map((option, index) => <button key={option} type="button" className={`bot-button${index === 0 ? " is-primary" : ""}`} disabled={busy !== null} onClick={() => void change(question.id, { action: "answer-question", questionId: question.id, option })}>{option}</button>)}</span></div>)}
    {asks.map((work) => <div key={work.id} className="bot-question"><strong>{work.title}<small>{work.projectLabel}</small></strong><Ask onReply={work.ask?.question ? (text) => void change(work.id, { action: "reply-work", workId: work.id, askId: work.ask!.id, text }) : undefined} text={work.ask!.text} answerable={work.ask!.answerable} title={work.title} disabled={busy !== null} onAnswer={(allow) => void change(work.id, { action: "answer-work", workId: work.id, askId: work.ask!.id, allow })} /></div>)}
    {(bot.paused || state !== "idle") && <div className="bot-progress">
      {onlyRunning ? <button type="button" className="bot-running-tasks" title={t.tabs.tasks} aria-label={t.tabs.tasks + " · " + text} onClick={() => showBotPanel("tasks")}>
        <ListChecks size={15} />
      </button> : <button type="button" className="bot-strip-line" title={t.tabs.tasks} onClick={() => showBotPanel("tasks")}>
        <ProductStatusDot status={state === "approval" ? "approval" : state === "working" ? "running" : state === "failed" ? "failed" : state === "completed" ? "completed" : "idle"} title={text} />
        {text}<ChevronRight size={13} />
      </button>}
      {running > 0 && <RunningTasks works={bot.works} chatId={chatId} />}
    </div>}
  </div>;
}

function HandedOver({ bot, job }: { bot: BotView; job: BotHandoff }) {
  const { openSession, quoteInChat } = useWorkspaceActions();
  const { busy, error, change } = useBotChange(bot);
  const [open, setOpen] = useState(false);
  const works = bot.works.filter((work) => job.chatId && work.chatId === job.chatId), chat = job.chatId;
  const { summary } = useUiLanguage().messages.tasks;
  const progress = botStatus({ ...bot, works, questions: (bot.questions ?? []).filter((question) => question.chatId === chat), description: "", grants: [] }, undefined, summary);
  const name = job.remote ? job.remote.machine.name + "/@" + job.remote.handle : bot.name;
  const text = job.status === "running" ? job.remote ? ({ pending: "Awaiting approval", started: "Awaiting result", offline: "Offline" } as Record<string,string>)[job.remote.state ?? ""] ?? "Sending" : works.length ? progress.text : "Working" : job.status === "done" ? "Handed back" : job.error || "It could not do this";
  return <section className="bot-handed" aria-label={`Handed to ${name}`}>
    <header>
      <BotAvatar bot={bot} size={26} state={job.status === "running" ? progress.state === "approval" ? "approval" : "working" : job.status === "done" ? "completed" : "failed"} />
      <button type="button" aria-expanded={open} disabled={!job.result} onClick={() => setOpen(!open)}><strong>{name}<small>{text}</small></strong><span>{job.text}</span></button>
      {chat && <button type="button" className="bot-button" aria-label={`Open the chat of ${bot.name}`} onClick={() => openSession({ kind: job.engine, sessionId: chat, cwd: bot.workspace, projectRoot: bot.workspace, title: job.text })}>Open</button>}
      {job.delegatedBy && job.status === "running" && <button className="bot-button" disabled={!!busy} onClick={() => void change(job.id, { action: "cancel-handoff", handoffId: job.id }, "Cancel this delegation and stop its outstanding work?")}>Cancel</button>}
      {job.status !== "running" && <button type="button" className="bot-icon-button" aria-label="Dismiss" title="Dismiss" disabled={busy !== null} onClick={() => void change(job.id, { action: "dismiss-handoff", handoffId: job.id })}><X size={14} /></button>}
    </header>
    {error && <p role="alert" className="bot-error">{error}</p>}
    <ChatReviews bot={bot} chatId={chat || null} />
    {job.status === "running" && progress.running > 0 && <RunningTasks works={works} chatId={chat || null} />}
    {open && job.result && <div className="bot-handed-result"><MarkdownBody>{job.result}</MarkdownBody><span className="bot-actions"><button type="button" className="bot-button" onClick={() => quoteInChat(job.result!)}>Put in the message box</button></span>{job.delegatedBy && (job.trail?.length ?? 1) < 4 && <div className="bot-topic"><BotDelegate bot={bot} previous={job} /></div>}</div>}
  </section>;
}

/**
 * `@handle` at the start of a message. `target` is set while the message goes to a Bot; `send` sends it there and
 * says so, and is false when the message is an ordinary one. The text stays in the box until the Bot has it.
 */
export function useBotMention({ value, images, onSent }: { value: string; images: number; onSent(text: string): void }) {
  const source = useContext(ChatSource), bots = useBots(), scope = useWorkspaceScope(), { changeBots } = botsFor(scope), { getDraft, setDraft } = draftStoreFor(scope);
  const here = useRef(source);
  useEffect(() => { here.current = source; }, [source]);
  const [failure, setFailure] = useState<{ value: string; text: string } | null>(null), busy = useRef(false);
  const others = useMemo(() => source ? bots.filter((bot) => bot.workspace !== source.cwd) : [], [bots, source]);
  // Names are in any script, handles are not.
  const query = /^\s*@([^\s@/]*)$/.exec(value)?.[1]?.toLowerCase();
  const target = parseBotMention(value, others);
  const matches = query === undefined || target ? [] : others.filter((bot) => bot.handle.startsWith(query) || bot.name.toLowerCase().includes(query)).slice(0, 6);
  const send = (): boolean => {
    if (!target || !source) return false;
    const refuse = (text: string) => { setFailure({ value, text }); return true; };
    if (images) return refuse("Images cannot be handed to a Bot. Remove them first.");
    if (!target.text) return refuse(`Write what ${target.bot.name} should do`);
    if (busy.current) return true;
    busy.current = true; setFailure(null);
    const { draft, ...from } = source;
    void changeBots({ action: "handoff", id: target.bot.id, text: target.text, from })
      .then(({ id }) => {
        if (id && !from.sessionId) handoffChatsFor(scope).note(id, here.current?.sessionId || draft);
        // Also when the user has gone to another chat meanwhile.
        const saved = getDraft(draft);
        if (saved?.value === value) setDraft(draft, { ...saved, value: "" });
        onSent(value);
      }, (cause) => { refuse(cause instanceof Error ? cause.message : "The Bot did not take this"); })
      .finally(() => { busy.current = false; });
    return true;
  };
  return { matches, query, target, send, error: failure?.value === value ? failure.text : null };
}

/** Whom the message goes to once a Bot is named, or why it did not. */
export function BotMention({ mention: { target, error } }: { mention: ReturnType<typeof useBotMention> }) {
  if (error) return <p role="alert" className="bot-mention-note is-error">{error}</p>;
  return target ? <p role="status" className="bot-mention-note"><BotAvatar bot={target.bot} size={18} />Goes to {target.bot.name}, not to this chat. The result comes back here.</p> : null;
}
