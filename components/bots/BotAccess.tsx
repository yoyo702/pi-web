"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useUiLanguage } from "@/hooks/useUiLanguage";
import { DiffView } from "@/components/DiffView";
import { createTwoFilesPatch } from "diff";
import { memoryProject, grantName, type BotMemory, type BotView } from "@/lib/bot-types";
import type { MemoryProposal } from "@/lib/bot-memory";
import { waitingForPrevious } from "@/lib/bot-channel-order";
import type { Receipt } from "@/lib/bot-webhook";
import { botsFor } from "@/hooks/useBots";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { fetchJsonFor } from "@/lib/fetch-json";
import { confirmAction } from "@/lib/confirm-action";
import { CopyTextButton } from "@/components/CopyTextButton";

import { Download, Plug, RefreshCw, Upload } from "lucide-react";
import { BotSkills } from "./BotSkills";
import { Group, Row, useUnsaved } from "./BotSettingRows";
import { Switch } from "@/components/Switch";
import { noteConfirmation, type botAccessLabels } from "@/lib/bot-access-labels";

export type AccessPage = keyof ReturnType<typeof botAccessLabels>["pages"];

type Inbox = { enabled: boolean; generation: string; receipts: Receipt[] };
type ToolSpec = { name:string; description?:string; inputSchema?:object };
type Info = { hub: Inbox; mcp: string[]; servers?: {name: string; version: string; specs?:ToolSpec[]; managed: boolean}[];
  revisions?: {key:string;title:string;session:string;at:number;project?:string;workId?:string;skill?:string}[]; proposals?: MemoryProposal[]; notes: (BotMemory & {effective:boolean;scope:string})[]; inbox: Inbox };
type Preview = { skills:string[]; references:string[]; skipped:number; name: string; conflict: boolean; files: number; memories: number; role: boolean; config: boolean };
const parts = ["config", "role", "memory", "chats", "workspace","skills"] as const;
const toggle = (items: string[], value: string) => items.includes(value) ? items.filter(i => i !== value) : [...items, value];

export function BotAccess({ bot, save, page, children, labels: l }: {
  bot: BotView; save(patch: Record<string, unknown>): Promise<boolean>;
  children?:React.ReactNode; page: AccessPage | "memory"; labels: ReturnType<typeof botAccessLabels>;
}) {
  const { botSettings:ui, clipboard }=useUiLanguage().messages;
  const desk=useUiLanguage().messages.botDesk;
  const { fetchJsonWithTimeout } = fetchJsonFor(useWorkspaceScope());
  const { changeBots } = botsFor(useWorkspaceScope());
  const [remote,setRemote] = useState(false);
  const [url,setUrl] = useState("");
  const [oauth,setOauth] = useState(false);
  const [clientId,setClientId] = useState("");
  const [clientSecret,setSecret] = useState("");
  const [issuer,setIssuer] = useState("");
  const [scope,setScope] = useState("");
  const [adding, add] = useState(false);
  const [server, setServer] = useState(""), [command, setCommand] = useState(""), [args, setArgs] = useState("");
  const [probe, setProbe] = useState<{name: string; tools: string[]; specs?:ToolSpec[]; version: string}>();
  const [data, setData] = useState<Info>();
  const fileInput = useRef<HTMLInputElement>(null);
  const [project, pick] = useState("");
  const [draft, setDraft] = useState<{title:string;body:string;expected:number|null}>();
  useUnsaved(!!draft);
  const projectLabel = (key:string) => {
    const grant = bot.grants.find(g=>memoryProject(g)===key);
    return grant ? grantName(grant)+" · "+grant.projectRoot : key;
  };
  const scopeLabel = project ? projectLabel(project) : l.globalScope;
  const [error, fail] = useState(""), [key, reveal] = useState(""), [busy, lock] = useState(false);
  const [bundle, setBundle] = useState<unknown>(), [preview, setPreview] = useState<Preview>();
  const [selected, select] = useState(["config", "role"]), [status, show] = useState("");
  const request = useCallback(async <T,>(action: string, args: object = {}) => {
    const res = await fetchJsonWithTimeout<T & { error?: string }>("/api/bots/manage", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: bot.id, action, ...args }),
    }, 60000);
    if (!res.response.ok) throw new Error(res.body.error || "Request failed");
    return res.body;
  }, [bot.id, fetchJsonWithTimeout]);
  const memoryVersion = page === "memory" ? JSON.stringify([bot.memories,bot.memoryChanges,bot.grants]) : "";
  useEffect(() => {
    if (page !== "channels" && page !== "mcp" && page !== "memory") return;
    let live = true;
    request<Info>("info", { project }).then(info => { if (live) setData(info); }).catch(() => { if (live) fail(l.failedRequest); });
    return () => { live = false; };
  }, [request, project, page, memoryVersion, l.failedRequest]);
  async function run(fn: () => Promise<void>) {
    fail(""); lock(true);
    try { await fn(); if (page !== "transfer") setData(await request<Info>("info", { project })); }
    catch (error) {
      const msg = error instanceof Error ? error.message : "";
      fail(page === "mcp" ? l.connectionFailed : msg.includes("Remove credentials") ? l.memorySecret
        : msg.includes("Memory title already exists") ? l.memoryConflict : msg.includes("Memory changed") ? l.memoryStale : l.failedRequest);
    }
    finally { lock(false); }
  }
  async function configure(patch: Record<string, unknown>) {
    lock(true);
    try { await save(patch); } finally { lock(false); }
  }
  const notice = error && <p role="alert" className="bot-error">{error}</p>;
  const reviews = data?.proposals?.filter(item=>item.handling!=="candidate") ?? [];
  const learning = data?.proposals?.filter(item=>item.handling==="candidate") ?? [];
  const suggestion = (item:MemoryProposal) => (
      <details className="bot-request" key={item.key}><summary>{item.check ? item.check.state==="verified" ? l.verifiedNote : l.staleNote : item.action === "delete" ? l.remove : l.save} · {item.title}</summary>
        <div className="bot-note-source">{item.skill ? desk.skillScope : item.project ? l.projectScope+" · "+projectLabel(item.project) : desk.memoryScope}
          {item.workId && <> · {l.sourceTask} {bot.works.find(w=>w.id===item.workId)?.title ?? item.workId}</>}
          {" · "}{desk.source} {item.session}</div>
        {item.waitingForSpace && <p>{l.waitingForSpace}</p>}
        {item.check ? <><pre>{item.body}</pre><p>{item.check.evidence}</p></> : <DiffView patch={createTwoFilesPatch("before","after",item.before?[item.before.title,item.before.summary,item.before.body].filter(Boolean).join("\n"):"",item.action==="delete"?"":[item.title,item.summary,item.body].filter(Boolean).join("\n"))} />}
        <div className="bot-actions">{[false,true].map(accept => <button className="bot-button" key={String(accept)} disabled={busy || (accept && item.waitingForSpace)}
          onClick={() => void run(async () => { await request("review-memory", { key:item.key, accept }); })}>{accept ? desk.apply : l.decline}</button>)}</div>
      </details>);
  if (page === "memory") return <>{notice}
    {!!reviews.length && <Group title={l.proposals}>{reviews.map(suggestion)}</Group>}
    {children}
    {!!learning.length && <details className="bot-note-history">
      <summary>{l.learningQueue} · {learning.length}</summary>
      <Group note={l.learningHint}>{learning.map(suggestion)}</Group>
    </details>}
    {!!data?.revisions?.length && <details className="bot-note-history"><summary>{desk.revisions} · {data.revisions.length}</summary>
      <Group>{data.revisions.map(item=>
      <details key={item.key} className="bot-request"><summary>{item.title} · {new Date(item.at).toLocaleString()}</summary>
        <div className="bot-note-source">{item.skill ? desk.skillScope : item.project ? l.projectScope+" · "+projectLabel(item.project) : desk.memoryScope}
          {item.workId && <> · {l.sourceTask} {bot.works.find(w=>w.id===item.workId)?.title ?? item.workId}</>}
          {" · "}{desk.source} {item.session}</div>
        <button className="bot-button" disabled={busy} onClick={async()=>{if(await confirmAction(noteConfirmation(l.confirmUndoNote, desk.undo, item.title, item.project)))await run(()=>request("undo-revision",{key:item.key}));}}>{desk.undo}</button>
      </details>)}</Group></details>}
    <Group title={l.memSources} note={l.memHint} action={!draft && <button className="bot-button" disabled={busy || !data}
      onClick={()=>setDraft({title:"",body:"",expected:null})}>{l.newSharedNote}</button>}>
      <div className="bot-access-field"><select aria-label={l.memSources} disabled={busy || !!draft} value={project} onChange={e => { setData(undefined); pick(e.target.value); }}>
        <option value="">{l.globalScope}</option>{bot.grants.map(g => <option key={memoryProject(g)} value={memoryProject(g)}>{grantName(g)} · {g.projectRoot}</option>)}
      </select></div>
      {draft && <form className="bot-memory-form" onSubmit={e=>{
        e.preventDefault();
        if (!draft.title.trim() || !draft.body.trim()) return;
        void run(async()=>{
          if (!await confirmAction(noteConfirmation(l.confirmSaveShared, l.save, draft.title, scopeLabel))) return;
          await request("note",{project,title:draft.title,text:draft.body,expected:draft.expected});
          setDraft(undefined);
        });
      }}>
        <input autoFocus disabled={draft.expected !== null} aria-label={l.memTitle} placeholder={l.memTitle} maxLength={100}
          value={draft.title} onChange={e=>setDraft({...draft,title:e.target.value})}/>
        <textarea rows={4} aria-label={l.memBody} placeholder={l.memBody} maxLength={3000}
          value={draft.body} onChange={e=>setDraft({...draft,body:e.target.value})}/>
        <footer><button className="bot-button" type="button" disabled={busy} onClick={()=>setDraft(undefined)}>{l.cancel}</button>
          <button className="bot-button is-primary" disabled={busy || !draft.title.trim() || !draft.body.trim()}>{l.save}</button></footer>
      </form>}
      {data?.notes.filter(n=>n.scope!=="bot" || !n.effective || data.notes.some(other=>other.scope!=="bot" && other.title===n.title)).map(n =>
        <details className="bot-request" key={n.scope+n.id}>
          <summary>{n.scope === "bot" ? l.memory : n.scope === "global" ? l.globalScope : l.projectScope} · {n.title}
            <small>{n.effective ? l.effective : l.shadowed}</small></summary>
          {n.source && <div className="bot-note-source">{[n.source.engine,n.source.session,n.source.workId].filter(Boolean).join(" · ")}</div>}
          {n.check && <div className="bot-note-source">{n.check.state==="verified" ? l.verifiedNote : l.staleNote} · {new Date(n.check.at).toLocaleString()} · {n.check.evidence}</div>}
          <pre>{n.body}</pre>
          {n.scope === (project ? "project" : "global") && <div className="bot-actions">
            <button className="bot-button" disabled={busy || !!draft} onClick={()=>setDraft({title:n.title,body:n.body,expected:n.updatedAt})}>{l.edit}</button>
            <button className="bot-button is-danger" disabled={busy || !!draft} onClick={()=>void run(async()=>{
              if (await confirmAction(noteConfirmation(l.confirmRemoveShared, l.remove, n.title, scopeLabel, true)))
                await request("note",{project,title:n.title,text:"",expected:n.updatedAt});
            })}>{l.remove}</button>
          </div>}
        </details>)}
    </Group></>;

  const disabled = bot.disabledTools ?? [];
  const permission = (id: string, label: string, hint: string) =>
    <Row key={id} title={label} hint={hint}>
      <Switch label={label} checked={!disabled.includes(id)} disabled={busy}
        onChange={() => void configure({ disabledTools: toggle(disabled, id) })} />
    </Row>;

  if (page === "access") return <>{l.groups.map(group => {
    const enabled = group.tools.filter(([id]) => !disabled.includes(id)).length;
    return <Group key={group.title} title={group.title} action={<span className="bot-tally">{enabled} / {group.tools.length}</span>}>
      {group.tools.map(([id, label, hint]) => permission(id, label, hint))}
    </Group>;
  })}</>;

  if (page === "skills") return <BotSkills key={bot.id} bot={bot} save={save} labels={l} />;

  if (page === "mcp") {
    const servers = new Map<string, string[]>();
    for (const tool of data?.mcp ?? []) {
      const server = tool.split("/")[0];
      if (!servers.has(server)) servers.set(server, []);
      servers.get(server)!.push(tool);
    }
    const refresh = <button className="bot-button" disabled={busy} onClick={() => void run(async () => {})}><RefreshCw size={14} />{l.refresh}</button>;
    const definition = remote ? {url:url.trim(), ...(oauth && {oauth:{
      expectedIssuer:issuer.trim(), clientId:clientId.trim(), clientSecret, scope:scope.trim()}})} : { command:command.trim(), args:args.split("\n").filter(Boolean) };
    const testConnection = (name: string, custom: boolean) => run(async () => {
      setProbe(undefined);
      const result = await request<{tools:string[]; version:string}>("mcp-probe", {name, ...(custom ? {definition} : {})});
      setProbe({name,...result});
    });
    return <>{notice}
      <Group title="MCP" note={l.mcpScope} action={!adding && <button className="bot-button is-primary" onClick={()=>{ add(true); setProbe(undefined); }}>{l.newServer}</button>}>
        {permission("bot_mcp", l.useMcp, l.mcpHint)}
        {adding && <div className="bot-skill-add">
          <div className="bot-actions">{[false,true].map(http =>
            <button key={String(http)} type="button" disabled={busy} aria-pressed={remote===http}
              onClick={()=>{setRemote(http);setProbe(undefined);setSecret("");}}>{http ? "Streamable HTTP" : "stdio"}</button>)}</div>
          <label>{l.serverName}<input disabled={busy} placeholder="docs" value={server} onChange={e=>{setServer(e.target.value); setProbe(undefined);}} /></label>
          {remote ? <>
            <label>{l.endpoint}<input disabled={busy} type="url" placeholder="https://example.com/mcp" value={url}
              onChange={e=>{setUrl(e.target.value);setProbe(undefined);}} /></label>
            <Row title={l.oauth}><Switch label={l.oauth} checked={oauth} disabled={busy}
              onChange={()=>{setOauth(!oauth);setSecret("");setProbe(undefined);}} /></Row>
            {oauth && <>
              <label>{l.issuer}<input type="url" disabled={busy} autoComplete="off" value={issuer} onChange={e=>{setIssuer(e.target.value);setProbe(undefined);}} /></label>
              <label>{l.clientId}<input disabled={busy} autoComplete="off" value={clientId} onChange={e=>{setClientId(e.target.value);setProbe(undefined);}} /></label>
              <label>{l.clientSecret}<input type="password" disabled={busy} autoComplete="new-password" value={clientSecret} onChange={e=>{setSecret(e.target.value);setProbe(undefined);}} /></label>
              <label>{l.oauthScope}<input disabled={busy} value={scope} onChange={e=>{setScope(e.target.value);setProbe(undefined);}} /></label>
              <small>{l.oauthHint}</small>
            </>}
          </> : <>
          <label>{l.executable}<input disabled={busy} placeholder="/path/to/server" value={command} onChange={e=>{setCommand(e.target.value); setProbe(undefined);}} /></label>
          <label>{l.argumentsHint}<textarea disabled={busy} value={args} onChange={e=>{setArgs(e.target.value); setProbe(undefined);}} /></label>
          <small>{l.mcpRun}</small></>}
          {probe?.name === server && <p role="status">{l.connected} · {probe.tools.join(", ") || l.noMcp}</p>}
          <div className="bot-actions">
            <button className="bot-button" disabled={busy} onClick={()=>{add(false);setSecret("");setProbe(undefined);}}>{l.cancel}</button>
            <button className="bot-button" disabled={busy || !server || (remote ? !url.trim() || (oauth && (!clientId || !clientSecret || !issuer)) : !command.trim())} onClick={()=>void testConnection(server,true)}>{l.testServer}</button>
            <button className="bot-button is-primary" disabled={busy || probe?.name !== server || !probe.tools.length} onClick={()=>void run(async()=>{
              await request("mcp-add",{name:server,definition,version:probe?.version});
              setProbe(undefined); setCommand(""); setServer(""); setArgs(""); setSecret(""); setClientId(""); setUrl(""); setIssuer(""); setScope(""); setOauth(false); add(false);
            })}>{l.save}</button>
          </div>
        </div>}
      </Group>
      {!servers.size && !error && !adding && <section className="bot-mcp-empty">
        <Plug size={24} />
        <h2>{data ? l.noMcp : l.loading}</h2>
        {data && <><p>{l.setup}</p>
          <details><summary>{l.example}</summary>
            <pre>{JSON.stringify({ docs: { command: "/path/to/server", args: [], tools: ["lookup"] } }, null, 2)}</pre>
          </details>{refresh}</>}
      </section>}
      {[...servers].map(([server, tools]) => <Group key={server} title={server} action={<div className="bot-actions">
        <button className="bot-button" disabled={busy || adding} onClick={()=>void testConnection(server,false)}>{l.testServer}</button>
        {data?.servers?.find(s=>s.name===server)?.managed && <button className="bot-button is-danger" disabled={busy} onClick={()=>void run(async()=>{
          if (await confirmAction(l.removeServer)) await request("mcp-disconnect",{name:server,version:data.servers?.find(s=>s.name===server)?.version});
          setProbe(undefined);
        })}>{l.disconnect}</button>}
      </div>}>
        {!adding && probe?.name === server && <p className="bot-access-field" role="status">{l.connected} · {probe.tools.join(", ") || l.noMcp}</p>}
        {tools.map(id => {
          const name = id.slice(server.length + 1);
          const connection = data?.servers?.find(s=>s.name===server);
          const spec = connection?.specs?.find(s=>s.name===name);
          const trusted = !!bot.trustedMcp?.some(g=>g.key===id && g.version===connection?.version);
          return <Row key={id} title={name} hint={spec?.description}>
          {spec && bot.mcp?.includes(id) && <button className="bot-button" disabled={busy || disabled.includes("bot_mcp")}
            aria-pressed={trusted} title={l.trustHint} onClick={()=>void run(async()=>{
              if (!trusted && !await confirmAction(noteConfirmation(l.trustAsk,l.trust,id,bot.name+" · "+l.trustHint))) return;
              await changeBots({action:"mcp-trust",id:bot.id,targetId:id,version:connection?.version,revision:bot.revision,allow:!trusted});
            })}>{trusted ? l.revokeTrust : l.trust}</button>}
          <Switch label={id} disabled={busy || disabled.includes("bot_mcp")} checked={!!bot.mcp?.includes(id)} onChange={() => void configure({ mcp: toggle(bot.mcp ?? [], id) })} />
        </Row>;
        })}
        {data?.servers?.find(s=>s.name===server)?.specs?.filter(s=>s.inputSchema).map(s=>
          <details className="bot-request" key={s.name}><summary>{s.name} · {l.toolInputs}</summary>
            <pre>{JSON.stringify(s.inputSchema,null,2)}</pre>
          </details>)}
      </Group>)}
      {(!!servers.size || error) && <div className="bot-actions">{refresh}</div>}
    </>;
  }

  if (page === "channels") {
    const hook = data?.inbox, hub = data?.hub;
    const rotate = (enable: boolean) => run(async () => {
      if (hook?.enabled && !await confirmAction(l.revoke)) return;
      reveal((await request<{ key: string }>("rotate", { enable })).key);
    });
    const channels = [hook, hub].filter((channel): channel is Inbox => !!channel?.enabled);
    return <>{notice}
      <Group>
        <Row title="Webhook" hint={l.webhook}>
          <Switch label="Webhook" checked={!!hook?.enabled} disabled={busy || !hook} onChange={enable => void rotate(enable)} />
        </Row>
        {key && <div className="bot-hook-secret"><p>{l.copy}</p><div><code>{key}</code><CopyTextButton labels={clipboard} text={key} /></div></div>}
        {hook?.enabled && <div className="bot-hook-setup">
          <details><summary>{ui.channels}</summary><p>{desk.bridge}</p>
            <pre>cd scripts/bot-channels{"\n"}npm ci --ignore-scripts{"\n"}npm start</pre>
            <small>{desk.setup}</small>
          </details>
          <details><summary>{l.setupHook}</summary>
            <pre>{'POST /api/bot-webhook\nAuthorization: Bearer <key>\nContent-Type: application/json\n\n' + JSON.stringify({ bot: bot.id, id: "unique-message-id", source:{channel:"webhook",account:"example",user:"user-id",thread:"thread-id"}, text: "…" }, null, 2)}</pre>
          </details>
          <button className="bot-button" disabled={busy} onClick={() => void rotate(true)}>{l.rotate}</button>
        </div>}
        <Row title={l.hub} hint={l.hubHint(bot.handle)}>
          <Switch label={l.hub} checked={!!hub?.enabled} disabled={busy || !hub} onChange={enable => void run(async () => {
            if (!enable && !await confirmAction(l.disableHub)) return;
            await request("hub-inbox", { enable });
          })} />
        </Row>
      </Group>
      {!!channels.length && <Group title={l.requests} action={<button className="bot-button" disabled={busy} onClick={() => void run(async () => {})}><RefreshCw size={13} />{l.refreshInbox}</button>}>
        {!channels.some(c => c.receipts.length) && <p className="bot-access-empty">{l.empty}</p>}
        {channels.map(channel => channel.receipts.map(r => {
          const job = bot.handoffs?.find(j => j.id === r.job);
          const result = r.pendingResult ?? job?.result ?? r.reply;
          const blocked = waitingForPrevious(channel.receipts,r);
          const actions = r.status === "pending" ? ["accept","decline"] as const : r.status === "started" && result ? ["release","decline"] as const : [];
          return <details className="bot-request" key={channel.generation + r.id}>
            <summary><span>{r.peer ? r.peer + " · " + r.id.slice(0, 8) : r.id} · {job?.error ?? l[r.status]}</span><small>{channel === hook ? "Webhook" : "Hub"}</small></summary>
            {r.source && <small>{r.source.channel} · {r.source.account} · {r.source.user} · {r.source.thread}</small>}
            {r.attachment && <details><summary>{r.attachment.name}</summary><pre>{r.attachment.text}</pre></details>}
            <pre>{r.text}</pre>{result && <pre>{result}</pre>}
            {blocked && <p>{l.threadWaiting}</p>}
            <div className="bot-actions">{actions.map(action => <button key={action} className={action === "decline" ? "bot-button" : "bot-button is-primary"} disabled={busy || (blocked && action === "accept")} onClick={() => void run(async () => {
              if (action === "release" && !await confirmAction(l.share(r.source?[r.source.channel,r.source.user,r.source.thread].join(" · "):r.peer || r.id))) return;
              await request(action, { messageId: r.id, generation: channel.generation, hub: channel === hub });
            })}>{l[action]}</button>)}</div>
          </details>;
        }))}
      </Group>}
    </>;
  }

  return <>{notice}
    <Group title={l.exportTitle} note={l.exportHint} action={<button className="bot-button is-primary" disabled={busy || !selected.length} onClick={() => void run(async () => {
      const result = await request<{ skipped: number }>("export", { parts: selected });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([JSON.stringify(result, null, 2)], {type: "application/json"}));
      link.download = bot.id + ".json"; link.click(); setTimeout(() => URL.revokeObjectURL(link.href), 2000);
      show(l.skipped + " · " + result.skipped);
    })}><Download size={14} />{l.download}</button>}>
      {parts.map(p => <label className="bot-export-option" key={p}>
        <input type="checkbox" disabled={busy} checked={selected.includes(p)} onChange={() => select(toggle(selected, p))} />{l[p]}
      </label>)}
    </Group>
    <Group>
      <Row title={l.importTitle} hint={l.importHint}>
        <input ref={fileInput} type="file" hidden accept=".json" disabled={busy} onChange={e => {
          const file = e.target.files?.[0]; e.target.value = ""; setPreview(undefined); setBundle(undefined); show("");
          if (file) void run(async () => {
            if (file.size > 20000000) throw new Error(l.tooLarge);
            const value = JSON.parse(await file.text());
            setPreview(await request<Preview>("preview", {bundle: value})); setBundle(value);
          });
        }} />
        <button className="bot-button" disabled={busy} onClick={() => fileInput.current?.click()}><Upload size={14} />{l.choose}</button>
      </Row>
      {preview && <div>
        {!!preview.skills?.length && <p>{l.skills} · {preview.skills.join(", ")}</p>}
        {!!preview.references?.length && <details><summary>{l.bundleRefs}</summary>{preview.references.map(r=><p key={r}>{r}</p>)}</details>}
        <small>{l.bundleExcluded} {l.skipped} · {preview.skipped ?? 0}</small>
      </div>}
      {preview && <Row title={(preview.conflict ? l.rename + " · " : "") + preview.name}
        hint={[`${l.files} · ${preview.files}`, `${l.memory} · ${preview.memories}`, preview.role && l.role, preview.config && l.config].filter(Boolean).join(" / ")}>
        <button className="bot-button is-primary" disabled={busy} onClick={() => void run(async () => {
          const saved = await request<Preview>("import", {bundle, confirm: true}); show(l.imported + " · " + saved.name); setPreview(undefined);
        })}>{l.create}</button>
      </Row>}
    </Group>
    {status && <p role="status">{status}</p>}
  </>;
}
