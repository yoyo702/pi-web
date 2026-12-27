"use client";

import { copyText } from "@/lib/clipboard";
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { ConversationOutline, DraftShelf } from "@/components/composer/ConversationTools";
import { Archive, ListTree, Copy } from "lucide-react";
import { useAttachmentPicker } from "@/components/composer/AttachmentPicker";
import { SlashCommands } from "@/components/composer/SlashCommands";
import { SavedMessages } from "@/components/composer/SavedMessages";
import { SentHistory } from "@/components/composer/SentHistory";
import "@/app/side-chat.css";
import { useMessageQuote } from "@/components/composer/MessageQuote";
import { SideChat, type SideStart } from "@/components/composer/SideChat";
import { ProjectFilePicker } from "@/components/composer/ProjectFilePicker";
import { createPortal } from "react-dom";
import { ArrowLeft, Bookmark, ChevronRight, FolderSearch, History, Minus, Quote, MessageSquarePlus, Plus, SquareSlash, X } from "lucide-react";

export type BtwHandle = { ask: (question: string, mainImages?: boolean) => void };

function asQuote(text: string) {
  return "> " + text.trim().replace(/\r?\n/g, "\n> ") + "\n\n";
}

export function btwQuestion(text: string): string | null {
  const match = /^\/btw(?:\s+([\s\S]*))?$/i.exec(text.trim());
  return match ? match[1]?.trim() ?? "" : null;
}

interface Props {
  draftKey?: string;
  draftText: string;
  replaceText: (value: string) => void;
  cwd?: string | null;
  onImages: (files: File[]) => Promise<void>;
  imagesDisabled?: boolean;
  onInsert: (text: string, prepend?: boolean) => void;
  history: string[];
  commands: { name: string; description?: string }[];
  loadCommands?: () => unknown;
  loading?: boolean;
  btwRef: Ref<BtwHandle>;
  onOpen: () => void;
}

const titles = { outline: "Conversation outline", stash: "Stashed drafts", saved: "Saved messages", quote: "Quote message", main: "Add to chat", history: "Sent history", project: "Reference project file", commands: "Slash commands", side: "Ask in side chat", upload: "Upload to project" };
type View = keyof typeof titles;

export function ComposerActions({ draftText, replaceText, draftKey, cwd, onImages, imagesDisabled, onInsert, history, commands, loadCommands, loading, btwRef, onOpen }: Props) {
  const [side, setSide] = useState<SideStart | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [quote, setQuote] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  useMessageQuote(trigger, text => {
    onOpen();
    setQuote(text.trim());
    open("quote");
  });
  const quoted = asQuote(quote);
  useImperativeHandle(btwRef, () => ({
    ask(question, mainImages) {
      onOpen();
      if (question) setSide({ question, mainImages });
      open("side");
    },
  }));
  const dialog = useRef<HTMLDialogElement>(null);
  const [view, setView] = useState<View | null>(null);
  const [error, setError] = useState("");
  const attachments = useAttachmentPicker({ cwd, onImages, imagesDisabled, onInsert, close, confirmUpload: () => open("upload"), setError });
  const { pending } = attachments;

  function open(next: View) {
    if (next === "side") setSide(current => current ?? {});
    setError(""); setView(next);
  }
  function close() {
    dialog.current?.close();
    if (view === "side") { setSide(null); setWaiting(false); }
    setView(null); attachments.reset(); setError("");
  }
  function insert(text: string, prepend = false) {
    if (prepend && btwQuestion(text) !== null) { open("side"); return; }
    close();
    onInsert(text, prepend);
  }
  const showing = !!view;
  useEffect(() => {
    if (!showing) return;
    const el = dialog.current!;
    el.showModal();
    el.querySelector("strong")?.focus({ preventScroll: true });
    return () => el.close();
  }, [showing]);

  return <>
    <button ref={trigger} type="button" className="composer-actions-trigger" data-hint="Add to chat · Attach files, use commands or ask in side chat" aria-label="Add to chat" title="Add to chat" aria-haspopup="dialog"
      aria-expanded={showing} onClick={() => { onOpen(); open("main"); }}><Plus size={17} strokeWidth={1.8} /></button>
    {attachments.input}
    {side && !view && <button type="button" aria-label="Restore side chat" className="btw-restore" data-hint="Restore side chat" onClick={() => open("side")}>
      <MessageSquarePlus size={16} />{waiting ? "…" : "BTW"}
    </button>}
    {(view || side) && createPortal(<dialog ref={dialog} className="composer-actions-sheet" aria-label={titles[view ?? "side"]}
      onCancel={event => { event.preventDefault(); if (!pending) close(); }}
      onKeyDown={event => event.stopPropagation()}
      onClick={event => { event.stopPropagation(); if (!pending && event.target === event.currentTarget) close(); }}>
      <div className="composer-actions-content">
        <header>
          {view !== "main" && <button type="button" aria-label="Back" disabled={pending} onClick={() => { attachments.reset(); open("main"); }}><ArrowLeft /></button>}
          <strong tabIndex={-1}>{titles[view ?? "side"]}</strong>
          {view === "side" && <button type="button" aria-label="Minimize side chat" title="Minimize" onClick={() => setView(null)}><Minus /></button>}
          <button type="button" aria-label="Close" disabled={pending} onClick={close}><X /></button>
        </header>
        {view === "main" && <>
          {attachments.media}
          <button type="button" disabled={pending} onClick={() => open("outline")}><ListTree />{titles.outline}<ChevronRight /></button>
          {draftKey && <button type="button" disabled={pending} onClick={() => open("stash")}><Archive />{titles.stash}<ChevronRight /></button>}
          <button type="button" disabled={pending || !cwd} onClick={() => open("project")}><FolderSearch />{titles.project}<ChevronRight /></button>
          <button type="button" disabled={pending || (!commands.length && !loadCommands)} onClick={() => {
            open("commands");
            Promise.resolve(loadCommands?.()).catch(() => setError("Unable to load commands."));
          }}><SquareSlash />{titles.commands}<ChevronRight /></button>
          <button type="button" disabled={pending} onClick={() => open("history")}><History />Sent history<ChevronRight /></button>
          <button type="button" disabled={pending || !cwd} onClick={() => open("saved")}><Bookmark />{titles.saved}<ChevronRight /></button>
          <button type="button" disabled={pending} onClick={() => { open("side"); }}><MessageSquarePlus />{titles.side}<ChevronRight /></button>

        </>}
        {view === "outline" && <ConversationOutline close={close} />}
        {view === "stash" && draftKey && <DraftShelf draftKey={draftKey} value={draftText} replace={replaceText} close={close} />}
        {view === "saved" && cwd && <SavedMessages key={cwd} cwd={cwd} select={text => { setQuote(text); open("quote"); }} />}
        {view === "history" && <SentHistory key={cwd} cwd={cwd} history={history} select={insert} />}
        {view === "project" && cwd && <ProjectFilePicker cwd={cwd} select={insert} />}
        {view === "commands" && <SlashCommands commands={commands} loading={loading} insert={insert} />}
        {view === "quote" && <>
          <blockquote className="btw-question">{quote}</blockquote>
          <button type="button" onClick={async () => {
            try { await copyText(quote); close(); }
            catch { setError("Could not copy. Select the text above."); }
          }}><Copy />Copy message</button>
          <button type="button" onClick={() => insert(quoted, true)}><Quote />Quote in main chat</button>
          <button type="button" onClick={() => { setSide({ quote: quoted }); open("side"); }}><MessageSquarePlus />Ask in side chat</button>
          {cwd && <SavedMessages key={cwd} cwd={cwd} message={quote} select={setQuote} />}
        </>}
        {side && <div className="btw-panel" hidden={view !== "side"}>
          <SideChat draftKey={draftKey} cwd={cwd} start={side} visible={view === "side"} waiting={waiting} setWaiting={setWaiting}
            onInsert={answer => { setView(null); onInsert(asQuote(answer), true); }} />
        </div>}
        {view === "upload" && attachments.confirmation}
        {pending && <p role="status">Adding files…</p>}
        {error && <p role="alert">{error}</p>}
      </div>
    </dialog>, document.body)}
  </>;
}

// Commands go first. Insert a reference at the caret without discarding a draft.
export function insertComposerText(input: HTMLTextAreaElement | null, text: string, prepend = false) {
  const value = input?.value ?? "";
  const start = prepend ? 0 : input?.selectionStart ?? value.length;
  const end = prepend ? 0 : input?.selectionEnd ?? value.length;
  const before = value.slice(0, start);
  const after = value.slice(end);
  const separator = text.startsWith("<file ") ? "\n\n" : " ";
  const prefix = before && !/\s$/.test(before) ? before + separator : before;
  const suffix = after && !/^\s/.test(after) && !/\s$/.test(text) ? separator + after : after;
  const next = prefix + text + suffix;
  requestAnimationFrame(() => {
    if (!input?.isConnected || input.value !== next) return;
    input.focus();
    const caret = prepend ? next.length : prefix.length + text.length;
    input.setSelectionRange(caret, caret);
  });
  return next;
}
