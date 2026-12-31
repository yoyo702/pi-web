"use client";

import { useState, useEffect } from "react";
import { botChatLabels } from "@/lib/bot-chat-labels";
import { useUiLanguage } from "@/hooks/useUiLanguage";
import { confirmAction } from "@/lib/confirm-action";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { fetchJsonFor } from "@/lib/fetch-json";
import { botsFor, useBots, useBotMachines } from "@/hooks/useBots";
import { useWorkspaceActions } from "@/components/workspace/WorkspaceActions";
import { GroupDialog } from "@/components/SessionGroups";
import type { BotChat, BotHandoff, BotTopic, BotView } from "@/lib/bot-types";

export type TopicAction = { kind: "split" | "delegate"; source: BotChat } | { kind: "drafts" };

export function BotTopics({ bot, action, onClose }: { bot: BotView; action: TopicAction; onClose(): void }) {
  const labels = botChatLabels(useUiLanguage().messages.chat);
  const { changeBots } = botsFor(useWorkspaceScope()), { openSession } = useWorkspaceActions();
  const [draft, setDraft] = useState<BotTopic>(), [title, setTitle] = useState(""), [summary, edit] = useState("");
  const [error, setError] = useState(""), [busy, lock] = useState(false);
  const source = action.kind === "drafts" ? draft?.from : action.source;
  if (action.kind === "delegate") return <BotDelegate bot={bot} chat={action.source} onClose={onClose} />;

  async function submit(run: boolean) {
    setError(""); lock(true);
    try {
      const key = draft?.id ?? (await changeBots({ id: bot.id, action: "split-topic", targetId: action.kind === "split" ? action.source.id : undefined, title, text: summary })).id;
      if (run) {
        const { bots } = await changeBots({ id: bot.id, action: "start-topic", targetId: key, text: summary });
        const topic = bots.find(b => b.id === bot.id)?.topics?.find(t => t.id === key);
        if (topic?.chat) openSession({ kind: topic.chat.engine, sessionId: topic.chat.id, title: topic.title, cwd: bot.workspace, projectRoot: bot.workspace });
      }
      onClose();
    } catch (e) { setError(String(e)); }
    finally { lock(false); }
  }

  return <GroupDialog title={action.kind === "drafts" ? labels.drafts : labels.split} closeLabel={labels.closeTopic} onClose={onClose} busy={busy}>
    <div className="bot-topic bot-topic-form">
      {action.kind === "drafts" && <label>{labels.draft}
        <select data-autofocus disabled={busy} value={draft?.id ?? ""} onChange={event => {
          const topic = bot.topics?.find(t => t.id === event.target.value);
          setDraft(topic); setTitle(topic?.title ?? ""); edit(topic?.summary ?? "");
        }}>
          <option value="" disabled>{labels.choose}</option>
          {bot.topics?.filter(t => !t.chat).map(t => <option key={t.id} value={t.id}>{t.title}</option>)}
        </select>
      </label>}
      {source && <>
        <p>{labels.from} · {source.title}</p>
        {!draft && <label>{labels.title}<input data-autofocus value={title} onChange={e => setTitle(e.target.value)} /></label>}
        <label>{labels.summary}<textarea rows={5} placeholder={labels.placeholder} value={summary} onChange={e => edit(e.target.value)} /></label>
        {error && <p role="alert" className="bot-error">{error}</p>}
        <div className="bot-actions">
          {!draft && <button className="bot-button" disabled={busy || !title.trim()} onClick={() => void submit(false)}>{labels.save}</button>}
          <button className="bot-button is-primary" disabled={busy || !title.trim()} onClick={() => void submit(true)}>{labels.start}</button>
        </div>
      </>}
    </div>
  </GroupDialog>;
}

type DelegateProps = { bot: BotView } & ({ chat: BotChat; onClose(): void; previous?: never } | { previous: BotHandoff; chat?: never; onClose?: never });

export function BotDelegate({ bot, chat, previous, onClose }: DelegateProps) {
  const labels = botChatLabels(useUiLanguage().messages.chat);
  const { changeBots } = botsFor(useWorkspaceScope());
  const desk=useUiLanguage().messages.botDesk;
  const [goal,setGoal]=useState(previous?.goal??"");
  const [target, setTarget] = useState(""), [text, edit] = useState(previous?.result ?? "");
  const scope = useWorkspaceScope(), bots = useBots(), machines = useBotMachines();
  type Recipient = {id:string; handle:string; name:string; revision:number; projects:number; write:boolean; mcp:number; approval:string};
  const [machine,setMachine] = useState(""), [remote,setRemote] = useState<Recipient[]>();
  const peer = machines.find(m=>m.id === machine);
  const choices:Recipient[] = machine ? remote ?? [] : bots.filter(b=>!b.paused && b.id !== (previous?.delegatedBy ?? bot.id))
    .map(b=>({id:b.id,handle:b.handle,name:b.name,revision:b.revision,projects:b.grants.length,write:b.grants.some(g=>g.access==="write"),mcp:b.mcp?.length ?? 0,approval:b.approvals}));
  const query = target.trim().toLowerCase().replace(/^@/,"");
  const selected = choices.find(b=>b.handle===query);
  const address = (peer ? peer.name + "/" : "") + "@" + query;
  const preview = selected && [selected.name, labels.projects + " · " + selected.projects, selected.write ? labels.write : labels.read, "MCP · " + selected.mcp, selected.approval].join(" / ");
  const reply = labels.reply + " · " + (chat?.title ?? previous?.from.title);
  useEffect(()=>{
    if (!machine) return;
    const controller = new AbortController();
    void fetchJsonFor(scope).fetchJsonWithTimeout<Recipient[]>("/api/bots/manage",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({action:"recipients",id:bot.id,machine}),signal:controller.signal},15000)
      .then(({body})=>{ if (!controller.signal.aborted) setRemote(Array.isArray(body)?body:[]); })
      .catch(()=>{if(!controller.signal.aborted) setRemote([]);});
    return ()=>controller.abort();
  },[bot.id,scope,machine]);
  const [busy, lock] = useState(false), [message, show] = useState("");
  async function send() {
    lock(true);
    try {
      if (!selected || (machine && !peer)) { show(labels.recipientError); return; }
      if (!await confirmAction([labels.confirm(address),preview,reply,labels.taskHint,"",text].join("\n"))) return;
      await changeBots({ id: bot.id, action: "delegate", ...(goal.trim() && {goal:goal.trim()}), targetId: chat?.id, handoffId: previous?.id, name: address, recipient:{id:selected.id,machine,revision:selected.revision}, text });
      if (onClose) onClose();
      else { edit(""); setTarget(""); show(labels.sent); }
    } catch (error) { show(String(error)); }
    finally { lock(false); }
  }
  const form = <div className="bot-topic bot-topic-form">
    {chat && <p>{labels.from} · {chat.title}</p>}
    {!!machines.length && <select aria-label="Hub" value={machine} disabled={busy} onChange={e=>{setTarget("");setMachine(e.target.value);setRemote(undefined);}}>
      <option value="">{labels.local}</option>{machines.map(m=><option key={m.id} value={m.id} disabled={m.state!=="online"}>{m.name}{machines.some(other=>other!==m && other.name===m.name) ? " · "+m.id.slice(-6) : ""}</option>)}
    </select>}
    <label>{labels.recipient}<input data-autofocus placeholder="@handle" value={target} onChange={e => setTarget(e.target.value)} /></label>
    {machine && !remote ? <p>{labels.loading}</p> : !selected && <div className="bot-choices">{choices.filter(b=>(b.name+" "+b.handle).toLowerCase().includes(query)).map(b=>
      <button key={b.id} type="button" className="bot-button" onClick={()=>setTarget("@"+b.handle)}>{b.name} · @{b.handle}</button>)}</div>}
    {preview && <p>{preview}</p>}<p>{reply}</p>
    <label>{desk.goal}<input value={goal} maxLength={120} onChange={e=>setGoal(e.target.value)} placeholder={desk.goalHint} /></label>
    <label>{labels.task}<textarea rows={5} placeholder={labels.taskHint} value={text} onChange={e => edit(e.target.value)} /></label>
    {message && <p role="status">{message}</p>}
    <div className="bot-actions"><button type="button" className="bot-button is-primary" disabled={busy || !target.trim() || !text.trim()} onClick={() => void send()}>{labels.review}</button></div>
  </div>;
  return onClose ? <GroupDialog title={labels.delegate} closeLabel={labels.closeDelegate} onClose={onClose} busy={busy}>{form}</GroupDialog>
    : <details><summary>{labels.forward}</summary>{form}</details>;
}
