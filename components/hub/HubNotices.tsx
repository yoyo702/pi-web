"use client";

import { useEffect, useRef, useState } from "react";
import { AlarmClock, X } from "lucide-react";
import { focusedHubTarget } from "@/hooks/useHubNotifications";
import { playHubCues, useHubAudioUnlock, type Cue } from "./HubSounds";
import { InboxAction } from "./InboxAction";
import type { HubRecent } from "@/lib/hub-shell";
import "./HubNotices.css";

type Notice = { request?: HubRecent & {replyId?:string}; id: string; target?: string; machine: string; title?: string; detail: string; project?: string; event: string; at: number; due?: number; manual?: boolean };
const key = "pi-web:hub:notice-duration";
const changed = "hub:notices-changed";
function duration() {
  try { return localStorage.getItem(key) ?? "important"; } catch { return "important"; }
}
async function request(body: object, target?: string | null) {
  const response = await fetch("/api/push/notices", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(target === undefined ? body : { ...body, tones: true, target }), signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw Error("Hub notification update failed");
  const result: Notice[] | { notices: Notice[]; tones: Cue[] } = await response.json();
  if (Array.isArray(result)) return result;
  if (target !== undefined) void playHubCues(target, result.tones).catch(() => {});
  return result.notices;
}
export async function modifyHubNotices(body: object) {
  await request(body);
  window.dispatchEvent(new Event(changed));
}

export function NoticePreferences() {
  const [mode, setMode] = useState(duration);
  const [later, setLater] = useState<Notice[]>([]);
  const [error, setError] = useState(false);
  useEffect(() => {
    const refresh = () => void request({ action: "list" }).then(rows => {
      setLater(rows.filter(n => n.due)); setError(false);
    }).catch(() => setError(true));
    refresh();
    window.addEventListener(changed, refresh);
    return () => window.removeEventListener(changed, refresh);
  }, []);
  return <div className="hub-notice-settings">
    <label>In-app notifications <select value={mode} onChange={e => {
      setMode(e.target.value);
      localStorage.setItem(key, e.target.value);
      window.dispatchEvent(new Event(changed));
    }}>
      <option value="important">Keep important · others 15s</option>
      {[6,15,30].map(n => <option value={n} key={n}>{n} seconds</option>)}
      <option value="manual">Until dismissed</option><option value="off">Off</option>
    </select></label>
    {later.map(n => <div key={n.id}>{n.machine} · {n.title} · {new Date(n.due!).toLocaleString()}
      <button onClick={() => void modifyHubNotices({ action: "dismiss", ids: [n.id] }).catch(() => setError(true))}>Cancel reminder</button></div>)}
    {error && <small role="alert">Could not update reminders. Check the Hub connection.</small>}
  </div>;
}

export function RemindButton({ target, machine, notice, extra, forced, reset }: { extra?:React.ReactNode;forced?:boolean;reset?:()=>void;target?: HubRecent; machine?: string; notice?: Notice }) {
  const [localOpen, setOpen] = useState(false);
  const open = localOpen || !!forced;
  const [custom, setCustom] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  async function schedule(due: number) {
    if (!Number.isFinite(due) || due <= Date.now()) return setMessage("Choose a future time.");
    setBusy(true);
    try {
      await modifyHubNotices({ action: "schedule", due, ids: notice ? [notice.id] : [], machine, target: target && {
        machineId: target.machineId, kind: target.kind, id: target.id, cwd: target.cwd, title: target.title, projectRoot: target.projectRoot,
      } });
      setMessage("Reminder set · " + new Date(due).toLocaleString());
    } catch { setMessage("Could not set reminder. Check time and connection."); }
    finally { setBusy(false); }
  }
  return <>
    <button type="button" className="hub-save" aria-expanded={open} title="Remind me later" aria-label={"Remind me later · " + (target?.title || notice?.title)}
      onClick={() => { reset?.(); setOpen(!open); setMessage(""); }}><AlarmClock size={16} /></button>
    {open && <fieldset disabled={busy} className="hub-remind">
      {extra}
      <button type="button" onClick={() => void schedule(Date.now() + 600000)}>10 min</button>
      <button type="button" onClick={() => void schedule(Date.now() + 3600000)}>1 hour</button>
      <button type="button" onClick={() => { const date = new Date(); date.setDate(date.getDate()+1); void schedule(date.setHours(9,0,0,0)); }}>Tomorrow 9 am</button>
      <input type="datetime-local" aria-label="Reminder time" value={custom} onChange={e => setCustom(e.target.value)} />
      <button type="button" disabled={!custom} onClick={() => void schedule(new Date(custom).getTime())}>Set</button>
      {message && <small role="status">{message}</small>}
    </fieldset>}
  </>;
}

export function HubNotices({ open }: { open: (id: string) => void }) {
  useHubAudioUnlock();
  const [rows, setRows] = useState<Notice[]>([]);
  const [reply,setReply] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState(false);
  const shown = useRef(new Map<string, number>());
  const displayed = useRef(new Set<string>());
  const [hover, setHover] = useState(false);
  useEffect(() => {
    let version = 0;
    let loading = false;
    let endpoint: string | undefined;
    const subscription = async () => {
      const worker = await navigator.serviceWorker?.getRegistration("/");
      endpoint = (await worker?.pushManager?.getSubscription())?.endpoint;
    };
    const refresh = async () => {
      if (document.hidden) return;
      const seq = ++version;
      const mode = duration();
      try {
        loading = true;
        if (endpoint === undefined) await subscription().catch(() => {});
        const items = await request({ action: "list", endpoint }, focusedHubTarget());
        if (seq !== version) return;
        if (mode === "off") { setRows([]); return; }
        const now = Date.now();
        const times = shown.current;
        const removed = new Set([...times.keys()].filter(id => !items.some(n => n.id === id)));
        for (const id of removed) times.delete(id);
        if (removed.size) void navigator.serviceWorker?.getRegistration("/").then(async worker => {
          for (const notification of await worker?.getNotifications() ?? []) {
            if (notification.data?.hub && removed.has(notification.data.id)) notification.close();
          }
        }).catch(() => {});
        const visible = items.filter(n => {
          if (n.due) return false;
          const important = ["approval","failed","stalled"].includes(n.event);
          if (!times.has(n.id)) times.set(n.id, now);
          if (!important && times.get(n.id)! - n.at > 60000) return false;
          return mode === "manual" || (mode === "important" && important) ||
            (n.id === reply || ((hover || expanded) && displayed.current.has(n.id))) || now - times.get(n.id)! < (Number(mode) || 15) * 1000;
        });
        displayed.current = new Set(visible.map(n => n.id));
        setRows(visible.reverse().sort((a,b) => Number(b.event === "approval") - Number(a.event === "approval")));
        if (!visible.length) setExpanded(false);
      } catch { /* Keep existing alerts while reconnecting. */ }
      finally { if (version === seq) loading = false; }
    };
    const reset = () => { endpoint = undefined; void refresh(); };
    const timer = window.setInterval(() => { if (!loading) void refresh(); }, 3000);
    void refresh();
    window.addEventListener(changed, refresh);
    window.addEventListener("hub:subscription", reset);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      version++; clearInterval(timer);
      window.removeEventListener(changed, refresh);
      window.removeEventListener("hub:subscription", reset);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [hover, expanded, reply]);
  if (!rows.length) return null;
  const dismiss = (ids: string[]) => {
    setError(false);
    void modifyHubNotices({ action: "dismiss", ids }).catch(() => setError(true));
  };
  return <aside className="hub-notices" aria-label="Hub notifications" onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
    {rows.length > 1 && <header><button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? "Collapse" : "Show all"} · {rows.length}</button>
      <button type="button" onClick={() => dismiss(rows.map(n => n.id))}>Dismiss all</button></header>}
    {rows.slice(0, expanded ? rows.length : 1).map(n => <div key={n.id} className="hub-notice-card" data-event={n.event}>
      <button type="button" className="hub-notice-open" onClick={() => open(n.id)}>
        <small>{n.machine} {n.project && "· " + n.project}</small>
        <strong role="status">{n.detail}</strong>
        {n.title && <span>{n.title}</span>}
      </button>
      {n.request && <button type="button" aria-expanded={reply===n.id} onClick={()=>setReply(reply===n.id?"":n.id)}>{n.request.replyId ? "Reply" : "Review"}</button>}
      {n.target && <RemindButton notice={n} />}
      <button type="button" aria-label="Dismiss notification" title="Dismiss on all devices" onClick={() => dismiss([n.id])}><X size={16}/></button>
      {n.request && reply===n.id && <InboxAction row={n.request} onDone={()=>{setReply("");dismiss([n.id]);}}/>}
    </div>)}
    {error && <small role="alert">Dismiss failed. Try again.</small>}
  </aside>;
}
