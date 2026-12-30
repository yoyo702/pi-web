"use client";

import { forwardRef, memo, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ArrowUp, CircleX, Cpu, History, Square, X } from "lucide-react";
import { BotAvatar } from "@/components/bots/BotAvatar";
import { BotMention, useBotMention } from "@/components/bots/BotStrip";
import { ComposerActions, btwQuestion, insertComposerText, type BtwHandle } from "@/components/ComposerActions";
import { FolderIcon, getFileIcon } from "@/components/FileIcons";
import { ModelList, Popover, type ModelEntry } from "@/components/ModelMenu";
import { useUiLanguage } from "@/hooks/useUiLanguage";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { matchCommands, commandQuery, type ComposerCommand } from "@/lib/composer-commands";
import { draftStoreFor, type ChatDraft, type ChatDraftImage } from "@/lib/draft-store";
import { isBase64ImageWithinLimits } from "@/lib/image-attachments";
import { isComposingKeyEvent } from "@/lib/keyboard";
import { ComposerControls, type ComposerControl } from "./ComposerControls";
import { DraftSync } from "./DraftSync";
import { RunningSend } from "./RunningSend";
import { useFileMention } from "./useFileMention";

/** Whether a message was taken; a text says why not. Either way nothing that was written is lost. */
export type SendResult = boolean | string;
type Send = (text: string, images: ChatDraftImage[]) => Promise<SendResult>;

export interface ComposerModel {
  label: string;
  /** A second line, and a shorter one where there is little room. */
  detail?: string; shortDetail?: string;
  title?: string;
  value: string | null;
  models: ModelEntry[];
  none?: string; note?: string; custom?: { value: string; pattern: string; placeholder: string };
  disabled?: boolean;
  onPick(key: string): void;
}

export interface ComposerHandle {
  /** At the caret, as a word of its own. */
  insertText(text: string): void;
  insertIfEmpty(text: string): void;
  prependText(text: string): void;
  setText(change: (current: string) => string, focus?: boolean): void;
  addFiles(files: File[]): void;
  openModels(): void;
}

interface Props {
  draftKey?: string;
  cwd?: string | null;
  running: boolean;
  /** Sent messages, oldest first. */
  history: string[];
  commands: ComposerCommand[];
  commandsLoading?: boolean;
  /** Called once a command is being typed. */
  loadCommands?: () => unknown;
  images: { max: number; bytes: number; /** Can be sent during a turn. */ whileRunning: boolean };
  model: ComposerModel | null;
  controls: ComposerControl[];
  status?: string;
  /** Beside the add button. */
  tools?: (value: string, closeLists: () => void) => ReactNode;
  above?: ReactNode;
  /** A line under the message about what is written. */
  noteFor?: (value: string, images: number) => { text: string; quiet?: boolean } | null;
  onSend: Send;
  /** During a turn: into it, or after it. Without either, a message has to wait. */
  onSteer?: Send;
  onQueue?: Send;
  /** Commands wait for the end of the turn. */
  queueCommands?: boolean;
  /** Runs a command here instead of sending it; false when it is none of these. */
  onCommand?: (text: string) => Promise<false | "done" | "failed">;
  onStop(): void;
  /** Another thing to stop. */
  stopOther?: { label: string; onStop(): void };
  /** From a click or key, which lets the browser play sounds later. */
  onGesture?: () => void;
}

/** Text from a table or a document comes with a picture of itself; a copied file only with its name. */
const onlyNames = (text: string, files: File[]) => text.split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean).every((line) => files.some(({ name }) => line === name || line.endsWith(`/${name}`)));
const EMPTY: ChatDraft = { value: "", images: [] };
const HEIGHT = 200, HISTORY = 50, NARROW = 680, TEXT_FILE = 1024 * 1024;
/** Safari ends the composition just before the Enter that did it. */
const COMPOSED_MS = 100;
const megabytes = (bytes: number) => `${Math.floor(bytes / 1024 / 102.4) / 10} MiB`;

const readImage = (file: File) => new Promise<ChatDraftImage>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve({ mimeType: file.type, data: String(reader.result).split(",", 2)[1] ?? "" });
  reader.onerror = () => reject(new Error(`${file.name} could not be read`));
  reader.readAsDataURL(file);
});
async function readText(file: File): Promise<string> {
  const refused = new Error(`${file.name} is not a text file of at most 1 MiB. Use + to upload it to the project.`);
  if (file.size > TEXT_FILE) throw refused;
  const text = await file.arrayBuffer().then((data) => new TextDecoder("utf-8", { fatal: true }).decode(data)).catch(() => { throw refused; });
  if (text.includes("\0")) throw refused;
  return `<file name=${JSON.stringify(file.name)}>\n${text}\n</file>`;
}

/**
 * The message box of every chat: text and images with their draft, `/` for commands, `@` for files and Bots,
 * earlier messages, sending, and a toolbar. What an agent offers besides comes in as `model` and `controls`.
 * Memoized for Pi, whose chat renders again for every streamed update with the same props.
 */
export const Composer = memo(forwardRef<ComposerHandle, Props>(function Composer({ draftKey, cwd, running, history, commands, commandsLoading, loadCommands, images: limit, model, controls, status, tools, above, noteFor, onSend, onSteer, onQueue, queueCommands, onCommand, onStop, stopOther, onGesture }, ref) {
  const { getDraft, setDraft, beginSend } = draftStoreFor(useWorkspaceScope());
  const { chat } = useUiLanguage().messages;
  const phone = useIsMobile(), [narrow, setNarrow] = useState(false), compact = phone || narrow;
  const [draft, setShown] = useState<ChatDraft>(() => restored(draftKey ? getDraft(draftKey) : null)), { value, images } = draft;
  // Several changes can come before the next render.
  const latest = useRef(draft), owner = useRef(draftKey), reading = useRef(0);
  const [error, setError] = useState<string | null>(null), [modelOpen, setModelOpen] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null), box = useRef<HTMLFormElement>(null), btw = useRef<BtwHandle>(null);

  const show = useCallback((next: ChatDraft) => { latest.current = next; setShown(next); }, []);
  const change = useCallback((patch: Partial<ChatDraft>) => { const next = { ...latest.current, ...patch }; show(next); if (draftKey) setDraft(draftKey, next); }, [draftKey, setDraft, show]);
  // Another chat, or this one shown again: a message that was refused while it was hidden is only in the store.
  useEffect(() => {
    const other = owner.current !== draftKey;
    owner.current = draftKey;
    if (!other && !draftKey) return;
    const saved = restored(draftKey ? getDraft(draftKey) : null);
    if (other || saved.value !== latest.current.value || saved.images.length !== latest.current.images.length) show(saved);
    if (other) setError(null);
  }, [draftKey, getDraft, show]);

  const fit = useCallback(() => {
    const element = input.current;
    // Hidden, it has no height to take.
    if (!element?.offsetParent) return;
    element.style.height = "auto";
    if (element.value) element.style.height = `${Math.min(element.scrollHeight, HEIGHT)}px`;
  }, []);
  // A second stop action shares the input row on narrow screens. Refit wrapped drafts as it comes and goes.
  const stopInRow = compact && !!stopOther;
  useLayoutEffect(fit, [fit, value, stopInRow]);
  useEffect(() => {
    if (!box.current || typeof ResizeObserver === "undefined") return;
    // Also where the window is wide but a panel leaves the chat little room.
    const observer = new ResizeObserver(([entry]) => { if (entry.contentRect.width) { setNarrow(entry.contentRect.width < NARROW); fit(); } });
    observer.observe(box.current);
    return () => observer.disconnect();
  }, [fit]);

  // One list at a time: earlier messages, commands or files.
  // ↑ and ↓ step through what was sent while the box still shows it; once edited they move the caret.
  const [step, setStep] = useState(-1), sent = (index: number) => history[history.length - 1 - index], browsing = step >= 0 && value === sent(step);
  const files = useFileMention(cwd), { look: lookForFile, clear: noFile, close: closeFiles } = files;
  const [historyOpen, setHistoryOpen] = useState(false), [botsClosed, setBotsClosed] = useState(false), [slashClosed, setSlashClosed] = useState(false), [active, setActive] = useState(0);
  const slash = commandQuery(value);
  useEffect(() => { setSlashClosed(false); setActive(0); }, [slash]);
  const closeLists = useCallback(() => { setHistoryOpen(false); setSlashClosed(true); setBotsClosed(true); closeFiles(); }, [closeFiles]);

  /** Puts `next` in the box with the caret at `caret`, ready to be written on. */
  const place = useCallback((next: string, caret = next.length) => {
    change({ value: next });
    setHistoryOpen(false);
    requestAnimationFrame(() => { const element = input.current; if (!element) return; element.focus(); element.setSelectionRange(caret, caret); element.scrollTop = element.scrollHeight; });
  }, [change]);
  const write = useCallback((next: string, caret?: number) => { noFile(); place(next, caret); }, [noFile, place]);

  const attach = useCallback(async (added: File[]) => {
    const key = owner.current, pictures = added.filter((file) => file.type.startsWith("image/")), others = added.filter((file) => !pictures.includes(file));
    if (pictures.length && running && !limit.whileRunning) throw new Error("Wait for the current turn to finish before attaching images.");
    if (pictures.length + latest.current.images.length + reading.current > limit.max || pictures.some((file) => file.size > limit.bytes)) throw new Error(`Attach up to ${limit.max} images, each no larger than ${megabytes(limit.bytes)}.`);
    reading.current += pictures.length;
    try {
      const [read, texts] = await Promise.all([Promise.all(pictures.map(readImage)), Promise.all(others.map(readText))]);
      if (key !== owner.current || !input.current) return;
      change({ images: [...latest.current.images, ...read], ...(texts.length && { value: [latest.current.value, ...texts].filter(Boolean).join("\n\n") }) });
    } finally { reading.current -= pictures.length; }
  }, [change, limit.bytes, limit.max, limit.whileRunning, running]);
  const addFiles = useCallback((added: File[]) => { if (added.length) attach(added).then(() => setError(null), (cause: Error) => setError(cause.message)); }, [attach]);

  useImperativeHandle(ref, () => ({
    insertText(text) {
      const element = input.current, start = element?.selectionStart ?? latest.current.value.length, end = element?.selectionEnd ?? start;
      const before = latest.current.value.slice(0, start), gap = before && !/\s$/.test(before) ? " " : "";
      write(before + gap + text + latest.current.value.slice(end), before.length + gap.length + text.length);
    },
    insertIfEmpty(text) { if (!latest.current.value.trim()) write(text); },
    prependText(text) { if (text.trim()) write([text, latest.current.value].filter((part) => part.trim()).join("\n\n")); },
    setText(next, focus) { const text = next(latest.current.value); if (focus) write(text); else change({ value: text }); },
    addFiles,
    openModels: () => setModelOpen(true),
  }), [addFiles, change, write]);

  const mention = useBotMention({ value, images: images.length, onSent: (text) => { if (latest.current.value === text) change({ value: "" }); } });
  const toBot = useRef(mention.send);
  useEffect(() => { toBot.current = mention.send; });
  /** `@` names a file, and at the start of a message a Bot too. */
  const named = !browsing && !mention.target, bots = named && !botsClosed ? mention.matches : [], paths = named && files.open ? files.matches : [];
  useEffect(() => setBotsClosed(false), [mention.query]);
  // A bare `@` marks the first file, so that Enter hands nothing to a Bot by mistake.
  const first = mention.query ? 0 : bots.length;
  useEffect(() => setActive(historyOpen ? 0 : first), [files.token, first, historyOpen]);

  const earlier = useMemo(() => {
    const seen = new Set<string>(), entries: { text: string; step: number }[] = [];
    for (let index = 0; index < history.length && entries.length < HISTORY; index++) {
      const text = history[history.length - 1 - index];
      if (text.trim() && !seen.has(text)) { seen.add(text); entries.push({ text, step: index }); }
    }
    return entries;
  }, [history]);

  /** Takes a message out of the box, and leaves what was written while it was being dealt with. */
  const take = useCallback(({ value: written, images: attached }: ChatDraft) => {
    const { value: now, images: kept } = latest.current;
    change({ value: now.startsWith(written) ? now.slice(written.length).trimStart() : now, images: kept.filter((image) => !attached.includes(image)) });
  }, [change]);
  const commanding = useRef(false);
  const submit = useCallback(async (how: "send" | "steer" | "queue") => {
    const { value: written, images: attached } = latest.current, text = written.trim(), question = btwQuestion(text);
    if (question !== null) { btw.current?.ask(question, attached.length > 0); change({ value: "" }); return; }
    if (commanding.current || toBot.current() || (!text && !attached.length)) return;
    const send = how === "send" ? onSend : how === "steer" ? onSteer : onQueue;
    if (!send || (how === "send") === running || (running && attached.length && !limit.whileRunning)) return;
    onGesture?.();
    setError(null); closeLists(); setStep(-1);
    if (!running && !attached.length && text.startsWith("/") && onCommand) {
      commanding.current = true;
      const done = await onCommand(text).finally(() => { commanding.current = false; });
      if (done === "done") take({ value: written, images: attached });
      if (done) return;
    }
    const pending = draftKey ? beginSend(draftKey, { value: written, images: attached }) : null;
    take({ value: written, images: attached });
    let result: SendResult;
    try { await pending?.committed; result = await send(text, attached); }
    catch (cause) { result = cause instanceof Error ? cause.message : "the message could not be sent"; }
    // It comes back in front of what was written meanwhile.
    pending?.finish(result === true);
    if (result !== true && !pending) change({ value: [written, latest.current.value].filter(Boolean).join("\n\n"), images: [...attached, ...latest.current.images] });
    if (typeof result === "string") setError(`Not sent: ${result}`);
  }, [beginSend, change, closeLists, draftKey, limit.whileRunning, onCommand, onGesture, onQueue, onSend, onSteer, running, take]);
  const steers = !!onSteer && !(queueCommands && value.trimStart().startsWith("/"));
  const send = () => void submit(!running ? "send" : steers ? "steer" : "queue");

  const all = useMemo(() => [...commands.filter((command) => command.name !== "btw"), BTW], [commands]);
  const asked = useRef(false);
  useEffect(() => {
    if (slash === null) { asked.current = false; return; }
    // It can start a session, which a new chat only gets with its first message: "/btw" needs none.
    if (asked.current || !loadCommands || slash === "btw" || (draftKey?.startsWith("new:") && "btw".startsWith(slash))) return;
    asked.current = true;
    Promise.resolve(loadCommands()).catch(() => { asked.current = false; });
  }, [draftKey, loadCommands, slash]);
  const found = useMemo(() => slash === null || slashClosed || browsing ? null : matchCommands(all, slash), [all, browsing, slash, slashClosed]);

  const list: Suggestions | null = historyOpen && earlier.length ? {
    label: "Input history",
    items: earlier.map((entry) => ({ key: String(entry.step), label: entry.text })),
    pick: (index) => { write(earlier[index].text); setStep(earlier[index].step); },
    close: () => setHistoryOpen(false),
  } : found ? {
    label: "Commands", note: commandsLoading ? "Loading commands…" : found.length ? undefined : "No matching command",
    items: found.map((command) => ({ key: `${command.group ?? ""}:${command.name}`, label: `/${command.name}`, hint: command.hint, detail: command.description, group: command.group })),
    pick: (index) => { const { name } = found[index]; if (name === "btw") { btw.current?.ask(""); change({ value: "" }); } else write(`/${name} `); },
    close: () => setSlashClosed(true),
  } : bots.length || (named && files.open) ? {
    label: bots.length ? "Bots and files" : "Files", note: files.open ? files.note ?? (paths.length || bots.length ? undefined : "No matching file") : undefined,
    items: [...bots.map((bot) => ({ key: bot.id, label: bot.name, detail: `@${bot.handle}`, icon: <BotAvatar bot={bot} size={20} />, group: "Hand to a Bot" })), ...paths.map((entry) => {
      const path = entry.path.replace(/\/$/, ""), at = path.lastIndexOf("/") + 1;
      return { key: `${entry.isDir ? "d" : "f"}:${entry.path}`, label: path.slice(at) + (entry.isDir ? "/" : ""), detail: path.slice(0, at) || undefined, icon: entry.isDir ? <FolderIcon size={14} /> : getFileIcon(path.slice(at), 14), group: bots.length ? "Files" : undefined };
    })],
    pick: (index) => { if (index < bots.length) return write(`@${bots[index].handle} `); const next = files.complete(paths[index - bots.length], latest.current.value, input.current?.selectionStart ?? latest.current.value.length); if (next) place(next.value, next.caret); },
    close: closeLists,
  } : null;

  // What it lists can get shorter while one further down is marked.
  const marked = list ? Math.min(active, Math.max(0, list.items.length - 1)) : 0, listId = useId();
  const composing = useRef(false), composedAt = useRef(0);
  const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const plainEnter = event.key === "Enter" && !event.shiftKey;
    if (composing.current || isComposingKeyEvent(event)) return;
    if (plainEnter && Date.now() - composedAt.current < COMPOSED_MS) return event.preventDefault();
    if (list) {
      const count = list.items.length;
      if (event.key === "Escape") { event.preventDefault(); return list.close(); }
      if (count && (event.key === "ArrowDown" || event.key === "ArrowUp")) { event.preventDefault(); return setActive((marked + (event.key === "ArrowDown" ? 1 : count - 1)) % count); }
      // A marked command that is written out in full is sent, not completed.
      const chosen = found && !historyOpen ? found[marked] : undefined, whole = plainEnter && !!chosen && chosen.name.toLowerCase() === slash && !chosen.hint;
      if (count && !whole && (event.key === "Tab" || plainEnter)) { event.preventDefault(); return list.pick(marked); }
    }
    if (event.key === "Escape" && running && !event.repeat) { event.preventDefault(); return onStop(); }
    if (plainEnter) { event.preventDefault(); return send(); }
    if (event.key === "ArrowUp" && history.length && (!value || browsing)) {
      event.preventDefault();
      const next = Math.min((browsing ? step : -1) + 1, history.length - 1);
      write(sent(next)); setStep(next);
    } else if (event.key === "ArrowDown" && browsing) {
      event.preventDefault();
      write(step ? sent(step - 1) : ""); setStep(step - 1);
    }
  };

  const historyButton = useRef<HTMLButtonElement>(null), floating = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!historyOpen) return;
    const outside = (event: PointerEvent) => { const target = event.target as Node; if (!floating.current?.contains(target) && !historyButton.current?.contains(target) && !input.current?.contains(target)) setHistoryOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [historyOpen]);

  const note = noteFor?.(value, images.length), filled = !!value.trim() || images.length > 0;
  const placeholder = stopInRow
    ? !running ? chat.messagePlaceholder : onSteer ? chat.steerOrQueue : onQueue ? chat.queuePlaceholder : chat.messagePlaceholder
    : !running ? `Message… Type / for commands${cwd ? ", @ for files" : ""}` : onSteer ? "Add to this turn, or queue for the next…" : onQueue ? "Queue a message for the next turn…" : "Working…";
  return <form ref={box} className="composer" data-compact={compact || undefined} data-running={running || undefined} data-note={note ? note.quiet ? "quiet" : "on" : undefined} onSubmit={(event) => { event.preventDefault(); send(); }}>
    <DraftSync key={draftKey} draftKey={draftKey} onValue={(next) => show({ ...latest.current, value: next })} onRestore={(next) => show(restored(next))} />
    {above}
    {error && <p className="composer-error" role="alert">{error}</p>}
    <div className="composer-box">
      {list && <SuggestionList ref={floating} id={listId} list={list} active={marked} onActive={setActive} />}
      <BotMention mention={mention} />
      {images.length > 0 && <div className="composer-images">{images.map((image, index) => <span key={index}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={`data:${image.mimeType};base64,${image.data}`} alt={`Attachment ${index + 1}`} />
        <button type="button" title="Remove image" aria-label={`Remove attachment ${index + 1}`} onClick={() => change({ images: images.filter((_, at) => at !== index) })}><X size={10} aria-hidden="true" /></button>
      </span>)}</div>}
      <div className="composer-row">
        <textarea ref={input} value={value} rows={1} placeholder={placeholder} aria-autocomplete="list" aria-controls={list ? listId : undefined} aria-activedescendant={list?.items.length ? `${listId}-${marked}` : undefined}
          onChange={(event) => { change({ value: event.target.value }); setError(null); setHistoryOpen(false); lookForFile(event.target.value, event.target.selectionStart); }}
          onSelect={(event) => lookForFile(event.currentTarget.value, event.currentTarget.selectionStart)}
          onKeyDown={keys}
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={(event) => { composing.current = false; composedAt.current = Date.now(); lookForFile(event.currentTarget.value, event.currentTarget.selectionStart); }}
          onPaste={(event) => { const pasted = Array.from(event.clipboardData.files); if (!pasted.length || !onlyNames(event.clipboardData.getData("text/plain"), pasted)) return; event.preventDefault(); addFiles(pasted); }} />
        {stopInRow && <button type="button" className="composer-button is-stop is-icon" title={stopOther.label} aria-label={stopOther.label} onClick={stopOther.onStop}>
          <CircleX size={19} aria-hidden="true" />
        </button>}
        {running ? <RunningSend disabled={!filled || (images.length > 0 && !limit.whileRunning)} reason={images.length && !limit.whileRunning ? "Images cannot be sent during a turn" : undefined}
          steer={steers ? () => void submit("steer") : undefined} queue={onQueue && (() => void submit("queue"))} />
          : <button type="submit" className="composer-send" aria-label="Send" disabled={!filled}><ArrowUp size={phone ? 18 : 15} aria-hidden="true" />{!phone && "Send"}</button>}
      </div>
      {note && <p className="composer-note">{note.text}</p>}
      <div className="composer-toolbar">
        <ComposerActions key={draftKey} draftKey={draftKey} cwd={cwd} btwRef={btw} draftText={value} replaceText={(next) => change({ value: next })} history={history} imagesDisabled={running && !limit.whileRunning}
          commands={all} loadCommands={loadCommands} loading={commandsLoading} onOpen={closeLists} onImages={attach}
          onInsert={(text, prepend) => { noFile(); change({ value: insertComposerText(input.current, text, prepend) }); }} />
        {tools?.(value, closeLists)}
        {earlier.length > 0 && <button ref={historyButton} type="button" className="composer-button is-icon" title="Input history" aria-label="Input history" aria-haspopup="listbox" aria-expanded={historyOpen}
          onClick={() => { closeLists(); setHistoryOpen(!historyOpen); if (!phone) input.current?.focus(); }}><History size={16} aria-hidden="true" /></button>}
        {model && <ModelButton model={model} compact={compact} phone={phone} open={modelOpen} onOpen={setModelOpen} />}
        <span className="composer-space" />
        <ComposerControls controls={controls} compact={compact} status={status} />
        {!compact && stopOther && <button type="button" className="composer-button is-stop" onClick={stopOther.onStop}>{stopOther.label}</button>}
        {running && <button type="button" className="composer-button is-stop" title={chat.stopAgent} onClick={onStop}><Square size={compact ? 14 : 10} fill="currentColor" aria-hidden="true" /><span>{chat.stop}</span></button>}
      </div>
    </div>
  </form>;
}));

const BTW: ComposerCommand = { name: "btw", description: "Ask a separate question without interrupting this chat", group: "Built-in" };
const restored = (draft: ChatDraft | null | undefined): ChatDraft => draft ? { value: draft.value, images: draft.images.filter(isBase64ImageWithinLimits) } : EMPTY;

function ModelButton({ model, compact, phone, open, onOpen: setOpen }: { model: ComposerModel; compact: boolean; phone: boolean; open: boolean; onOpen(open: boolean): void }) {
  const button = useRef<HTMLButtonElement>(null), detail = compact ? model.shortDetail ?? model.detail : model.detail;
  return <>
    <button ref={button} type="button" className="composer-button composer-model" aria-label={model.label} title={model.title ?? `Model: ${model.label}`} aria-haspopup="dialog" aria-expanded={open} disabled={model.disabled} onClick={() => setOpen(!open)}>
      <Cpu size={13} aria-hidden="true" /><span><span>{model.label}</span>{detail && <small>{detail}</small>}</span>
    </button>
    {open && <Popover anchor={button} label="Model" className="is-models" onClose={() => setOpen(false)}>
      <ModelList label="models" models={model.models} value={model.value} none={model.none} note={model.note} custom={model.custom} autoFocus={!phone} onPick={(key) => { setOpen(false); model.onPick(key); }} />
    </Popover>}
  </>;
}

interface Suggestions {
  label: string;
  items: { key: string; label: string; hint?: string; detail?: string; group?: string; icon?: ReactNode }[];
  note?: string;
  pick(index: number): void;
  close(): void;
}
/** Above the box; the keys stay in the text. */
const SuggestionList = forwardRef<HTMLDivElement, { id: string; list: Suggestions; active: number; onActive(index: number): void }>(function SuggestionList({ id, list, active, onActive }, ref) {
  const options = useRef<HTMLDivElement>(null);
  useEffect(() => { options.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" }); }, [active, list.items.length]);
  return <div ref={ref} className="composer-suggestions" data-kind={list.label}>
    <div ref={options} id={id} role="listbox" aria-label={list.label}>
      {list.items.map((item, index) => [item.group && item.group !== list.items[index - 1]?.group && <h4 key={`group:${item.group}`}>{item.group}</h4>,
        <button key={item.key} id={`${id}-${index}`} type="button" role="option" aria-selected={index === active} title={item.label} onPointerMove={() => { if (index !== active) onActive(index); }} onPointerDown={(event) => event.preventDefault()} onClick={() => list.pick(index)}>
          {item.icon}<strong>{item.label}{item.hint && <em> {item.hint}</em>}</strong>{item.detail && <small>{item.detail}</small>}
        </button>])}
    </div>
    {list.note && <p>{list.note}</p>}
  </div>;
});
