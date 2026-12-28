"use client";

import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { ChevronRight, X } from "lucide-react";
import { botsFor, useBots } from "@/hooks/useBots";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { botStatus, parseBotMention, type BotEngine, type BotHandoff, type BotHandoffSource, type BotView } from "@/lib/bot-types";
import { draftStoreFor } from "@/lib/draft-store";
import { handoffChatsFor } from "@/lib/handoff-chats";
import { isComposingKeyEvent } from "@/lib/keyboard";
import { MarkdownBody } from "../MarkdownBody";
import { ProductStatusDot } from "../ProductStatus";
import { useWorkspaceActions } from "../workspace/WorkspaceActions";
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
  if (bot) return <BotState bot={bot} chatId={sessionId} />;
  const jobs = bots.flatMap((item) => (item.handoffs ?? []).filter((job) => !job.dismissed && job.from.engine === engine && job.from.cwd === cwd && [sessionId, draft].includes(job.from.sessionId || (chats[job.id] ?? null))).map((job) => ({ bot: item, job })))
    .sort((a, b) => a.job.createdAt - b.job.createdAt);
  return jobs.length ? <div className="bot-strip">{jobs.map(({ bot: owner, job }) => <HandedOver key={job.id} bot={owner} job={job} />)}</div> : null;
}

function BotState({ bot, chatId }: { bot: BotView; chatId: string | null }) {
  const { showBotPanel } = useWorkspaceActions();
  const { busy, error, change } = useBotChange(bot);
  const { state, text } = botStatus(bot), held = chatId ? bot.heldReports?.[chatId] : undefined;
  const questions = (bot.questions ?? []).filter((question) => question.chatId === chatId), asks = bot.works.filter((work) => work.status === "waiting_user" && work.ask && (!chatId || work.chatId === chatId));
  return <div className="bot-strip" role="region" aria-label={`${bot.name} state`}>
    {error && <p role="alert" className="bot-error">{error}</p>}
    {held && <p role="status">{held === "stopped" ? "Results are waiting because you pressed Stop. Send a message to go on." : `Woken ${bot.limits.maxRounds} times without you. Send a message to go on.`}</p>}
    {questions.map((question) => <div key={question.id} className="bot-question" role="group" aria-label="Question"><strong>{question.question}</strong>{question.detail && <pre>{question.detail}</pre>}
      <span className="bot-actions">{question.options.map((option, index) => <button key={option} type="button" className={`bot-button${index === 0 ? " is-primary" : ""}`} disabled={busy !== null} onClick={() => void change(question.id, { action: "answer-question", questionId: question.id, option })}>{option}</button>)}</span></div>)}
    {asks.map((work) => <div key={work.id} className="bot-question"><strong>{work.title}<small>{work.projectLabel}</small></strong><Ask text={work.ask!.text} answerable={work.ask!.answerable} title={work.title} disabled={busy !== null} onAnswer={(allow) => void change(work.id, { action: "answer-work", workId: work.id, askId: work.ask!.id, allow })} /></div>)}
    {(bot.paused || state !== "idle") && <button type="button" className="bot-strip-line" onClick={() => showBotPanel("tasks")}><ProductStatusDot status={state === "approval" ? "approval" : state === "working" ? "running" : state === "failed" ? "failed" : state === "completed" ? "completed" : "idle"} size={7} />{text}<ChevronRight size={13} /></button>}
  </div>;
}

function HandedOver({ bot, job }: { bot: BotView; job: BotHandoff }) {
  const { openSession, quoteInChat } = useWorkspaceActions();
  const { busy, error, change } = useBotChange(bot);
  const [open, setOpen] = useState(false);
  const works = bot.works.filter((work) => job.chatId && work.chatId === job.chatId), chat = job.chatId;
  const progress = botStatus({ ...bot, works, questions: (bot.questions ?? []).filter((question) => question.chatId === chat), description: "", grants: [] });
  const text = job.status === "running" ? works.length ? progress.text : "Working" : job.status === "done" ? "Handed back" : job.error || "It could not do this";
  return <section className="bot-handed" aria-label={`Handed to ${bot.name}`}>
    <header>
      <BotAvatar bot={bot} size={26} state={job.status === "running" ? progress.state === "approval" ? "approval" : "working" : job.status === "done" ? "completed" : "failed"} />
      <button type="button" aria-expanded={open} disabled={!job.result} onClick={() => setOpen(!open)}><strong>{bot.name}<small>{text}</small></strong><span>{job.text}</span></button>
      {chat && <button type="button" className="bot-button" aria-label={`Open the chat of ${bot.name}`} onClick={() => openSession({ kind: job.engine, sessionId: chat, cwd: bot.workspace, projectRoot: bot.workspace, title: job.text })}>Open</button>}
      {job.status !== "running" && <button type="button" className="bot-icon-button" aria-label="Dismiss" title="Dismiss" disabled={busy !== null} onClick={() => void change(job.id, { action: "dismiss-handoff", handoffId: job.id })}><X size={14} /></button>}
    </header>
    {error && <p role="alert" className="bot-error">{error}</p>}
    {open && job.result && <div className="bot-handed-result"><MarkdownBody>{job.result}</MarkdownBody><span className="bot-actions"><button type="button" className="bot-button" onClick={() => quoteInChat(job.result!)}>Put in the message box</button></span></div>}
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
  const [closed, setClosed] = useState<string | null>(null);
  useEffect(() => setClosed(null), [query]);
  const target = parseBotMention(value, others);
  const matches = query === undefined || target || closed === query ? [] : others.filter((bot) => bot.handle.startsWith(query) || bot.name.toLowerCase().includes(query)).slice(0, 6);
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
  /** Without the Bots, `@` names a file again. */
  const dismiss = () => setClosed(query ?? null);
  return { matches, query, target, send, dismiss, error: failure?.value === value ? failure.text : null };
}

/** The Bots a leading `@` can mean, above the composer, and whom the message goes to once one is named. */
export function BotMention({ mention, input, onPick }: { mention: ReturnType<typeof useBotMention>; input: RefObject<HTMLTextAreaElement | null>; onPick(text: string): void }) {
  const { matches, query, target, dismiss, error } = mention, shown = matches.length > 0;
  // Nothing is chosen by a bare `@`, so that Enter keeps its meaning for the file list.
  const [index, setIndex] = useState(-1);
  useEffect(() => setIndex(query ? 0 : -1), [query]);
  useEffect(() => {
    const element = input.current;
    if (!shown || !element) return;
    const keys = (event: KeyboardEvent) => {
      if (isComposingKeyEvent(event)) return;
      const chosen = matches[index];
      if (event.key === "ArrowUp") setIndex((current) => current <= 0 ? matches.length - 1 : current - 1);
      else if (event.key === "ArrowDown" && index >= 0 && index < matches.length - 1) setIndex(index + 1);
      else if ((event.key === "Enter" || event.key === "Tab") && chosen && !event.shiftKey) onPick(`@${chosen.handle} `);
      else if (event.key === "Escape") dismiss();
      else return;
      event.preventDefault(); event.stopPropagation();
    };
    element.addEventListener("keydown", keys, true);
    return () => element.removeEventListener("keydown", keys, true);
  }, [dismiss, index, input, matches, onPick, shown]);
  if (error) return <p role="alert" className="bot-mention-note is-error">{error}</p>;
  if (target) return <p role="status" className="bot-mention-note"><BotAvatar bot={target.bot} size={18} />Goes to {target.bot.name}, not to this chat. The result comes back here.</p>;
  if (!shown) return null;
  return <div className="bot-mentions" role="listbox" aria-label="Bots"><small>Hand to a Bot</small>{matches.map((bot, at) => <button key={bot.id} type="button" role="option" aria-selected={at === index} onMouseDown={(event) => { event.preventDefault(); onPick(`@${bot.handle} `); }} onMouseEnter={() => setIndex(at)}><BotAvatar bot={bot} size={22} /><strong>{bot.name}</strong><small>@{bot.handle}</small></button>)}</div>;
}
