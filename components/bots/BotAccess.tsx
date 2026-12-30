"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { BotView } from "@/lib/bot-types";
import type { MemoryProposal } from "@/lib/bot-memory";
import type { Receipt } from "@/lib/bot-webhook";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { fetchJsonFor } from "@/lib/fetch-json";
import { confirmAction } from "@/lib/confirm-action";
import { CopyTextButton } from "@/components/CopyTextButton";

import { Download, Plug, RefreshCw, Upload } from "lucide-react";
import { BotSkills } from "./BotSkills";
import { Group, Row } from "./BotSettingRows";
import { Switch } from "@/components/Switch";
import type { botAccessLabels } from "@/lib/bot-access-labels";

export type AccessPage = keyof ReturnType<typeof botAccessLabels>["pages"];

type Inbox = { enabled: boolean; generation: string; receipts: Receipt[] };
type Info = { hub: Inbox; mcp: string[]; servers?: {name: string; version: string; managed: boolean}[];
  proposals?: MemoryProposal[]; notes: {effective: boolean; scope: string; title: string; body: string}[]; inbox: Inbox };
type Preview = { skills:string[]; references:string[]; skipped:number; name: string; conflict: boolean; files: number; memories: number; role: boolean; config: boolean };
const parts = ["config", "role", "memory", "chats", "workspace","skills"] as const;
const toggle = (items: string[], value: string) => items.includes(value) ? items.filter(i => i !== value) : [...items, value];

export function BotAccess({ bot, save, page, labels: l }: {
  bot: BotView; save(patch: Record<string, unknown>): Promise<boolean>;
  page: AccessPage | "memory"; labels: ReturnType<typeof botAccessLabels>;
}) {
  const { fetchJsonWithTimeout } = fetchJsonFor(useWorkspaceScope());
  const [adding, add] = useState(false);
  const [server, setServer] = useState(""), [command, setCommand] = useState(""), [args, setArgs] = useState("");
  const [probe, setProbe] = useState<{name: string; tools: string[]; version: string}>();
  const [data, setData] = useState<Info>();
  const fileInput = useRef<HTMLInputElement>(null);
  const [project, pick] = useState(""), [title, name] = useState(""), [body, edit] = useState("");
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
  const memoryVersion = page === "memory" ? JSON.stringify(bot.memories) : "";
  useEffect(() => {
    if (page !== "channels" && page !== "mcp" && page !== "memory") return;
    let live = true;
    request<Info>("info", { project }).then(info => { if (live) setData(info); }).catch(() => { if (live) fail(l.failedRequest); });
    return () => { live = false; };
  }, [request, project, page, memoryVersion, l.failedRequest]);
  async function run(fn: () => Promise<void>) {
    fail(""); lock(true);
    try { await fn(); if (page !== "transfer") setData(await request<Info>("info", { project })); }
    catch { fail(page === "mcp" ? l.connectionFailed : l.failedRequest); }
    finally { lock(false); }
  }
  async function configure(patch: Record<string, unknown>) {
    lock(true);
    try { await save(patch); } finally { lock(false); }
  }
  const notice = error && <p role="alert" className="bot-error">{error}</p>;
  if (page === "memory") return <>{notice}
    {!!data?.proposals?.length && <Group title={l.proposals}>{data.proposals.map(item =>
      <details className="bot-request" key={item.key}><summary>{item.action === "delete" ? l.remove : l.save} · {item.title}</summary>
        {item.before && <pre>{item.before.title} · {item.before.body}</pre>}
        {item.action === "save" && <pre>{item.body}</pre>}
        <div className="bot-actions">{[false,true].map(accept => <button className="bot-button" key={String(accept)} disabled={busy}
          onClick={() => void run(async () => { await request("review-memory", { key:item.key, accept }); })}>{accept ? l.save : l.decline}</button>)}</div>
      </details>)}</Group>}
    <Group title={l.memSources} note={l.memHint}>
      <div className="bot-access-field"><select aria-label={l.memSources} disabled={busy} value={project} onChange={e => { setData(undefined); pick(e.target.value); name(""); edit(""); }}>
        <option value="">{l.globalScope}</option>{bot.grants.filter(g => !g.machine).map(g => <option key={g.projectRoot} value={g.projectRoot}>{g.label} · {g.projectRoot}</option>)}
      </select></div>
      {data?.notes.map(n => <details className="bot-request" key={n.scope+n.title}>
        <summary>{n.scope === "bot" ? l.memory : n.scope === "global" ? l.globalScope : l.projectScope} · {n.title}<small>{n.effective ? l.effective : l.shadowed}</small></summary>
        <pre>{n.body}</pre>
        {n.scope === (project ? "project" : "global") && <button className="bot-button" onClick={() => { name(n.title); edit(n.body); }}>{l.edit}</button>}
      </details>)}
      <div className="bot-skill-add">
        <input aria-label={l.memTitle} placeholder={l.memTitle} maxLength={100} value={title} onChange={e => name(e.target.value)} />
        <textarea aria-label={l.memBody} placeholder={l.memBody} maxLength={3000} value={body} onChange={e => edit(e.target.value)} />
        <div className="bot-actions"><button className="bot-button" disabled={busy || !title.trim()} onClick={() => void run(async () => {
          if (await confirmAction([body.trim() ? l.save : l.remove, title, project || l.globalScope].join(" · "))) {
            await request("note", { project, title, text: body }); name(""); edit("");
          }
        })}>{body.trim() ? l.save : l.remove} · {l.memBody}</button></div>
      </div>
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
    const definition = { command:command.trim(), args:args.split("\n").filter(Boolean) };
    const testConnection = (name: string, custom: boolean) => run(async () => {
      setProbe(undefined);
      const result = await request<{tools:string[]; version:string}>("mcp-probe", {name, ...(custom ? {definition} : {})});
      setProbe({name,...result});
    });
    return <>{notice}
      <Group title="MCP · stdio" note={l.mcpScope} action={!adding && <button className="bot-button is-primary" onClick={()=>{ add(true); setProbe(undefined); }}>{l.newServer}</button>}>
        {permission("bot_mcp", l.useMcp, l.mcpHint)}
        {adding && <div className="bot-skill-add">
          <label>{l.serverName}<input disabled={busy} placeholder="docs" value={server} onChange={e=>{setServer(e.target.value); setProbe(undefined);}} /></label>
          <label>{l.executable}<input disabled={busy} placeholder="/path/to/server" value={command} onChange={e=>{setCommand(e.target.value); setProbe(undefined);}} /></label>
          <label>{l.argumentsHint}<textarea disabled={busy} value={args} onChange={e=>{setArgs(e.target.value); setProbe(undefined);}} /></label>
          <small>{l.mcpRun}</small>
          {probe?.name === server && <p role="status">{l.connected} · {probe.tools.join(", ") || l.noMcp}</p>}
          <div className="bot-actions">
            <button className="bot-button" disabled={busy} onClick={()=>{add(false);setProbe(undefined);}}>{l.cancel}</button>
            <button className="bot-button" disabled={busy || !server || !definition.command} onClick={()=>void testConnection(server,true)}>{l.testServer}</button>
            <button className="bot-button is-primary" disabled={busy || probe?.name !== server || !probe.tools.length} onClick={()=>void run(async()=>{
              await request("mcp-add",{name:server,definition,version:probe?.version});
              setProbe(undefined); setCommand(""); setServer(""); setArgs(""); add(false);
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
        {tools.map(id => <Row key={id} title={id.slice(server.length + 1)}>
          <Switch label={id} disabled={busy || disabled.includes("bot_mcp")} checked={!!bot.mcp?.includes(id)} onChange={() => void configure({ mcp: toggle(bot.mcp ?? [], id) })} />
        </Row>)}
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
        {key && <div className="bot-hook-secret"><p>{l.copy}</p><div><code>{key}</code><CopyTextButton text={key} /></div></div>}
        {hook?.enabled && <div className="bot-hook-setup">
          <details><summary>{l.setupHook}</summary>
            <pre>{'POST /api/bot-webhook\nAuthorization: Bearer <key>\nContent-Type: application/json\n\n' + JSON.stringify({ bot: bot.id, id: "unique-message-id", text: "…" }, null, 2)}</pre>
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
          const actions = r.status === "pending" ? ["accept","decline"] as const : r.status === "started" && result ? ["release","decline"] as const : [];
          return <details className="bot-request" key={channel.generation + r.id}>
            <summary><span>{r.peer ? r.peer + " · " + r.id.slice(0, 8) : r.id} · {job?.error ?? l[r.status]}</span><small>{channel === hook ? "Webhook" : "Hub"}</small></summary>
            <pre>{r.text}</pre>{result && <pre>{result}</pre>}
            <div className="bot-actions">{actions.map(action => <button key={action} className={action === "decline" ? "bot-button" : "bot-button is-primary"} disabled={busy} onClick={() => void run(async () => {
              if (action === "release" && !await confirmAction(l.share(r.peer || r.id))) return;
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
