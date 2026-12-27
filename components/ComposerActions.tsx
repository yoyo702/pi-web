"use client";

import { ChatTemplates } from "@/components/composer/ChatTemplates";
import { PageFeedback } from "@/components/composer/PageFeedback";
import { ReviewBoard } from "@/components/composer/ReviewBoard";
import { VoiceInput } from "./composer/VoiceInput";
import { QuickReplies } from "./composer/QuickReplies";
import { MessageSquareText, Mic, ListChecks, Scan, NotebookTabs } from "lucide-react";
import { ChatFiles, loadedOutputs, type Output } from "@/components/composer/ChatFiles";
import { ChatTransfer } from "@/components/composer/ChatTransfer";
import { ChatTab, chatPorts } from "@/components/composer/ChatBridge";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useContext, useEffectEvent } from "react";
import { Files, Forward } from "lucide-react";
import { copyText } from "@/lib/clipboard";
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { ConversationOutline, DraftShelf } from "@/components/composer/ConversationTools";
import { Archive, ListTree, Copy } from "lucide-react";
import { useAttachmentPicker } from "@/components/composer/AttachmentPicker";
import { SlashCommands } from "@/components/composer/SlashCommands";
import { type Saved, SavedMessages } from "@/components/composer/SavedMessages";
import { SentHistory } from "@/components/composer/SentHistory";
import "@/app/side-chat.css";
import { useMessageQuote } from "@/components/composer/MessageQuote";
import { SideChat, type SideStart } from "@/components/composer/SideChat";
import { ProjectFilePicker } from "@/components/composer/ProjectFilePicker";
import { createPortal, flushSync } from "react-dom";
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

const titles = { voice: "Dictation", replies: "Quick replies", review: "Review comments", templates: "Chat templates", files: "Conversation outputs", transfer: "Hand off to agent", outline: "Conversation outline", stash: "Stashed drafts", saved: "Saved messages", quote: "Quote message", main: "Add to chat", history: "Sent history", project: "Reference project file", commands: "Slash commands", side: "Ask in side chat", upload: "Upload to project" };
type View = keyof typeof titles;

export function ComposerActions({ draftText, replaceText, draftKey, cwd, onImages, imagesDisabled, onInsert, history, commands, loadCommands, loading, btwRef, onOpen }: Props) {
  const [feedback, setFeedback] = useState(false);
  const [side, setSide] = useState<SideStart | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [quote, setQuote] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const [savedOrigin, setSavedOrigin] = useState<Saved>();
  const [sourceId, setSourceId] = useState<string>();
  const root = () => trigger.current?.closest<HTMLElement>(".pi-chat, .codex-aui-thread");
  const ports = chatPorts(useWorkspaceScope());
  const tab = useContext(ChatTab);
  const [previewPath,previewFile]=useState("");
  const [files, setFiles] = useState<Output[]>([]);
  const append = useEffectEvent((text: string) => replaceText([draftText, text].filter(Boolean).join("\n\n")));
  const show = useEffectEvent((next: "files" | "side" | "review") => { onOpen(); open(next); });
  const go = useEffectEvent((id: string,quiet?:boolean) => locate(id,quiet));
  useEffect(() => {
    if (!draftKey || !cwd) return;
    const port = { cwd, draft: draftKey, show: (next: "files" | "side" | "review") => show(next), insert: (text: string) => append(text), locate: (id: string,quiet?:boolean) => go(id,quiet) };
    return ports.register(tab, port);
  }, [tab, cwd, draftKey, ports]);
  function jump(row: HTMLElement) {
    close();
    requestAnimationFrame(() => {
      row.scrollIntoView({ block: "start" });
      row.animate([{ backgroundColor: "var(--bg-hover)" }, { backgroundColor: "transparent" }], 1100);
    });
  }
  function locate(id: string,quiet=false) {
    const row = root()?.querySelector<HTMLElement>('[data-entry-id="' + CSS.escape(id) + '"]');
    if (row) { jump(row); return true; }
    if(!quiet){
      if(!view)open("files");
      setError("Message is outside the loaded history. Load earlier messages and try again.");
    }
    return false;
  }
  function adjacent(direction: number) {
    const rows = Array.from(root()?.querySelectorAll<HTMLElement>("[data-entry-id]") ?? []);
    const index = rows.findIndex(row => row.dataset.entryId === sourceId);
    if (index < 0) return setError("Message is no longer in the loaded history.");
    const row = (direction < 0 ? rows.slice(0, index).reverse() : rows.slice(index + 1)).find(el => el.hasAttribute("data-prompt"));
    if (row) jump(row);
    else setError(direction < 0 ? "No earlier loaded prompt." : "No later loaded prompt.");
  }
  useMessageQuote(trigger, (text, id) => {
    setSavedOrigin(undefined);
    setSourceId(id);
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
  const startVoice = useRef<() => void>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [view, setView] = useState<View | null>(null);
  const [error, setError] = useState("");
  const attachments = useAttachmentPicker({ cwd, onImages, imagesDisabled, onInsert, close, confirmUpload: () => open("upload"), setError });
  const { pending } = attachments;

  const [jumpNotice, setJumpNotice] = useState("");
  useEffect(() => {
    if (!jumpNotice) return;
    const timer = setTimeout(() => setJumpNotice(""), 2500);
    return () => clearTimeout(timer);
  }, [jumpNotice]);

  function open(next: View) {
    setJumpNotice("");
    previewFile("");
    if (next === "transfer" || next === "files") setFiles(loadedOutputs(root()));
    if (next === "side") setSide(current => current ?? {});
    setError(""); setView(next);
  }
  function close() {
    previewFile("");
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
    if(view!=="files")return;
    const sheet=dialog.current;
    sheet?.querySelector("strong")?.focus({preventScroll:true});
    sheet?.querySelector(".composer-actions-content")?.scrollTo(0,0);
  },[view,previewPath]);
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
    <button type="button" className="composer-actions-trigger" title="Dictate message" aria-label="Dictate message"
      data-hint="Dictate message" aria-haspopup="dialog" onClick={() => {
        onOpen();
        // Start from the user gesture so browsers can request microphone access.
        flushSync(() => open("voice"));
        startVoice.current?.();
      }}><Mic size={18} strokeWidth={1.8} /></button>
    {attachments.input}
    {feedback && cwd && <PageFeedback key={JSON.stringify([cwd,draftKey])} cwd={cwd} imagesDisabled={imagesDisabled} addImages={onImages}
      append={text=>replaceText([draftText,text].filter(Boolean).join("\n\n"))} close={()=>setFeedback(false)} />}
    {side && !view && <button type="button" aria-label="Restore side chat" className="btw-restore" data-hint="Restore side chat" onClick={() => open("side")}>
      <MessageSquarePlus size={16} />{waiting ? "…" : "BTW"}
    </button>}
    {jumpNotice && !view && createPortal(<div className="outline-jump-notice" role="status">{jumpNotice}</div>, document.body)}
    {(view || side) && createPortal(<dialog ref={dialog} className="composer-actions-sheet" data-view={view} data-outputs={view==="files"?(previewPath?"preview":"list"):undefined} aria-label={titles[view ?? "side"]}
      onCancel={event => { event.preventDefault(); if (!pending) {if(view==="files"&&previewPath)previewFile("");else close();} }}
      onKeyDown={event => event.stopPropagation()}
      onClick={event => { event.stopPropagation(); if (!pending && event.target === event.currentTarget) close(); }}>
      <div className="composer-actions-content">
        <header>
          {view !== "main" && view !== "voice" && <button type="button" aria-label={view==="files"&&previewPath?"Back to file list":"Back"} disabled={pending} onClick={() => { if(view==="files"&&previewPath)return previewFile(""); attachments.reset(); open("main"); }}><ArrowLeft />{view==="files"&&previewPath&&"Files"}</button>}
          <strong tabIndex={-1}>{titles[view ?? "side"]}</strong>
          {view === "side" && <button type="button" aria-label="Minimize side chat" title="Minimize" onClick={() => setView(null)}><Minus /></button>}
          <button type="button" aria-label="Close" disabled={pending} onClick={close}><X /></button>
        </header>
        {view === "main" && <>
          {attachments.media}
          <div className="chat-tool-grid">
          <button type="button" disabled={pending} onClick={() => open("outline")}><ListTree /><span><span>{titles.outline}</span><small aria-hidden="true">Jump to a prompt</small></span><ChevronRight /></button>
          {cwd && <button type="button" disabled={pending} aria-haspopup="dialog" onClick={() => open("files")}><Files /><span><span>{titles.files}</span><small aria-hidden="true">Preview files</small></span><ChevronRight /></button>}
          <button type="button" disabled={pending} onClick={() => open("replies")}><MessageSquareText/>{titles.replies}<ChevronRight/></button>
          <button type="button" disabled={pending} onClick={() => { open("side"); }}><MessageSquarePlus />{titles.side}<ChevronRight /></button>
          {cwd && draftKey && <button type="button" disabled={pending} onClick={() => { setSourceId(undefined); setQuote(draftText); open("transfer"); }}><Forward />{titles.transfer}<ChevronRight /></button>}
          {cwd && draftKey && <button type="button" disabled={pending} onClick={() => open("templates")}><NotebookTabs />{titles.templates}<ChevronRight /></button>}
          {draftKey && !draftKey.startsWith("new:") && <button type="button" disabled={pending} onClick={()=>open("review")}><ListChecks />{titles.review}<ChevronRight /></button>}
          {draftKey && <button type="button" disabled={pending} onClick={() => open("stash")}><Archive />{titles.stash}<ChevronRight /></button>}
          <button type="button" disabled={pending || !cwd} onClick={() => open("project")}><FolderSearch />{titles.project}<ChevronRight /></button>
          <button type="button" disabled={pending || (!commands.length && !loadCommands)} onClick={() => {
            open("commands");
            Promise.resolve(loadCommands?.()).catch(() => setError("Unable to load commands."));
          }}><SquareSlash />{titles.commands}<ChevronRight /></button>
          <button type="button" disabled={pending} onClick={() => open("history")}><History />Sent history<ChevronRight /></button>
          <button type="button" disabled={pending || !cwd} onClick={() => open("saved")}><Bookmark />{titles.saved}<ChevronRight /></button>
          {cwd && draftKey && <button type="button" disabled={pending} onClick={()=>{ close(); setFeedback(true); }}><Scan />Page feedback<ChevronRight /></button>}

          </div>
        </>}
        {view === "replies" && <QuickReplies insert={insert} />}
        {view === "voice" && <VoiceInput startRef={startVoice} insert={insert}/>}
        {view === "review" && draftKey && <ReviewBoard key={draftKey} draft={draftKey} line="" close={close} insert={text=>{
          replaceText([draftText,text].filter(Boolean).join("\n\n")); close(); return true;
        }}/>}
        {view === "templates" && cwd && draftKey && <ChatTemplates draft={draftKey} cwd={cwd} value={draftText} add={text => {
          replaceText([draftText, text].filter(Boolean).join("\n\n"));
          close();
        }} />}
        {view === "files" && cwd && <ChatFiles previewPath={previewPath} previewFile={previewFile} files={files} draft={draftKey} cwd={cwd} locate={locate} close={close} />}
        {view === "transfer" && cwd && draftKey && <ChatTransfer files={files} draft={draftKey} entry={sourceId} initial={quote} cwd={cwd} close={close} />}
        {view === "outline" && <ConversationOutline close={close} notify={setJumpNotice} />}
        {view === "stash" && draftKey && <DraftShelf draftKey={draftKey} value={draftText} replace={replaceText} close={close} />}
        {view === "saved" && cwd && <SavedMessages key={cwd} cwd={cwd} conversation={draftKey} locate={locate} select={item => {
          setSavedOrigin(item);
          setSourceId(item.conversation === draftKey ? item.entry : undefined);
          setQuote(item.text);
          open("quote");
        }} />}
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
          {cwd && draftKey && <button type="button" onClick={() => open("transfer")}><Forward />{titles.transfer}</button>}
          {sourceId && <div className="prompt-neighbors">
            <button type="button" onClick={() => adjacent(-1)}>↑ Previous prompt</button>
            <button type="button" onClick={() => adjacent(1)}>↓ Next prompt</button>
          </div>}
          {cwd && <SavedMessages key={cwd} cwd={cwd} conversation={savedOrigin ? savedOrigin.conversation : draftKey} sourceId={savedOrigin?.entry ?? sourceId} message={quote} />}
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
