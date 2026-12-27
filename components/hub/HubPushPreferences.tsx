"use client";

import { useEffect, useRef, useState } from "react";
import type { HubMachine } from "@/lib/hub-shell";
import { needsHubTone, testHubTone } from "./HubSounds";
import "./HubPushPreferences.css";

type Preferences = {
  reminders?: boolean;
  persistence?: "system" | "important" | "all";
  preview: boolean;
  sound: boolean;
  silentEvents?: string[];
  quiet: null | { start: string; end: string; zone: string };
  muted: string[];
};
type Post = <T>(url: string, body: unknown) => Promise<T | null>;

async function projectHash(key: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, "0")).join("");
}

export function HubPushPreferences({ endpoint, machines, post }: { endpoint: string; machines: HubMachine[]; post: Post }) {
  const [prefs, setPrefs] = useState<Preferences>();
  const [saved, setSaved] = useState<Preferences>();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"save" | "push" | "local" | null>(null);
  const result = useRef<HTMLDivElement>(null);
  const attempt = useRef(0);
  const testId = useRef("");
  const receipt = useRef<boolean | null>(null);
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.origin === location.origin && event.data?.type === "hub:test-receipt" &&
          event.data.testId === testId.current && typeof event.data.shown === "boolean") receipt.current = event.data.shown;
    };
    navigator.serviceWorker.addEventListener("message", receive);
    return () => navigator.serviceWorker.removeEventListener("message", receive);
  }, []);
  useEffect(() => () => { attempt.current++; }, []);
  useEffect(() => {
    if (notice || error) result.current?.scrollIntoView({ block: "nearest" });
  }, [notice, error]);
  const [retry, setRetry] = useState(0);
  const [keys, setKeys] = useState<Record<string, string>>({});
  const projects = machines.flatMap(machine => machine.projects.map(project => ({
    key: JSON.stringify([machine.id, project.projectRoot]), name: machine.name + " · " + project.label, root: project.projectRoot,
  })));
  const ids = JSON.stringify(projects.map(p => p.key));
  useEffect(() => {
    let active = true;
    const list: string[] = JSON.parse(ids);
    void Promise.all(list.map(async id => [id, await projectHash(id)])).then(entries => {
      if (active) setKeys(Object.fromEntries(entries));
    }).catch(() => { if (active) setError("Could not load project preferences."); });
    return () => { active = false; };
  }, [ids]);
  useEffect(() => {
    let active = true;
    void post<Preferences>("/api/push/preferences", { endpoint }).then(value => {
      if (active && value) { setPrefs(value); setSaved(value); setError(""); }
    }).catch(() => { if (active) setError("Could not load notification preferences."); });
    return () => { active = false; };
  }, [endpoint, post, retry]);
  if (!prefs) return error ? <button type="button" onClick={() => setRetry(r => r + 1)}>{error} Retry</button> : <small>Loading preferences…</small>;
  const quiet = prefs.quiet;
  const update = (patch: Partial<Preferences>) => { setPrefs({ ...prefs, ...patch }); setError(""); setNotice(""); };
  const dirty = JSON.stringify(saved) !== JSON.stringify(prefs);
  const submit = async (action: "push" | "local" | "save") => {
    const current = ++attempt.current;
    setError(""); setBusy(action);
    setNotice(action === "save" ? "Saving…" : action === "local" ? "Testing this browser…" : "Sending via Hub…");
    const tone = async () => {
      if (!needsHubTone()) return "";
      if (saved?.sound === false) return " Test sound is disabled in saved settings.";
      return await testHubTone() ? " Played a Hub tone." : " No audio. Check Hub volume and site sound permissions.";
    };
    try {
      if (action === "local") {
        const worker = await navigator.serviceWorker.getRegistration("/");
        if (!worker?.active) throw Error("No active notification worker. Reload Hub and try again.");
        const previous = await worker.getNotifications?.().catch(() => []) ?? [];
        await worker.showNotification("TianForge Hub", {
          body: "Local test · This notification came directly from your browser.",
          silent: saved?.sound === false, requireInteraction: saved?.persistence === "all", tag: "hub:local-test:" + crypto.randomUUID(), data: { hub: true },
        });
        for (const old of previous) {
          if (old.tag === "hub:local-test" || old.tag?.startsWith("hub:local-test:")) {
            try { old.close(); } catch { /* Best-effort cleanup only. */ }
          }
        }
        setNotice("Browser accepted the local test. If no banner appeared, check system notifications and Focus." + await tone());
      } else if (action === "push") {
        receipt.current = null;
        testId.current = crypto.randomUUID();
        await post("/api/push/test", { endpoint, testId: testId.current });
        setNotice("Accepted by the push service. Waiting for this browser…");
        const worker = await navigator.serviceWorker.getRegistration("/").catch(() => undefined);
        const deadline = Date.now() + 10000;
        while (attempt.current === current && Date.now() < deadline) {
          const active = await worker?.getNotifications?.().catch(() => []) ?? [];
          if (receipt.current === false) throw Error("Push received, but the browser could not display it. Check notification permissions.");
          if (receipt.current === true || active.some(n => n.data?.testId === testId.current)) {
            setNotice("Test notification received by this browser. If no banner appeared, check system notifications and Focus." + await tone());
            return;
          }
          await new Promise(resolve => setTimeout(resolve, 500));
        }
        setNotice("Accepted by the push service. Delivery is unconfirmed. If the local test works, check the browser’s push connection.");
      } else {
        const result = await post<Preferences>("/api/push/preferences", { endpoint, preferences: prefs });
        if (!result) throw Error("Could not save preferences.");
        setSaved(result); setPrefs(result); setNotice("Saved on this device.");
      }
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Push request failed."); }
    finally { setBusy(null); }
  };
  const known = new Set(Object.values(keys));
  return <fieldset disabled={!!busy} className="hub-push-options">
    <legend>On this device</legend>
    <small>The focused conversation uses in-page tones. Other conversations use system notifications.</small>
    <label>Keep system notifications visible
      <select value={prefs.persistence ?? "important"} onChange={e => update({ persistence: e.target.value as Preferences["persistence"] })}>
        <option value="system">System default</option><option value="important">Important only</option><option value="all">All</option>
      </select>
    </label>
    <small>Where supported. Important includes replies, approvals, failures and stalled tasks.</small>
    <label><input type="checkbox" checked={prefs.preview} onChange={e => update({ preview: e.target.checked })} />Show project, task and summary on lock screen</label>
    <label><input type="checkbox" checked={prefs.sound} onChange={e => update({ sound: e.target.checked })} />Allow system sound for completed tasks</label>
    <details>
      <summary>Other system sounds</summary>
      {Object.entries({ approval: "Replies and approvals", failed: "Failures", stalled: "Stalled tasks", connection: "Machine connection" }).map(([event, label]) => {
        const silent = prefs.silentEvents ?? [];
        return <label key={event}><input type="checkbox" checked={!silent.includes(event)}
          onChange={e => update({ silentEvents: e.target.checked ? silent.filter(value => value !== event) : [...silent, event] })} />{label}</label>;
      })}
    </details>
    <label><input type="checkbox" checked={!!prefs.reminders} onChange={e => update({ reminders: e.target.checked })} />Remind me after 5 and 15 minutes for pending replies, approvals and unread failures</label>
    <label><input type="checkbox" checked={!!quiet} onChange={e => update({ quiet: e.target.checked ?
      { start: "22:00", end: "08:00", zone: Intl.DateTimeFormat().resolvedOptions().timeZone } : null })} />Quiet hours</label>
    {quiet && <>
      <div><input type="time" aria-label="Quiet from" value={quiet.start} onChange={e => update({ quiet: { ...quiet, start: e.target.value } })} />
        <span>–</span><input type="time" aria-label="Quiet until" value={quiet.end} onChange={e => update({ quiet: { ...quiet, end: e.target.value } })} /></div>
      <small>{quiet.zone} · All alerts except manual tests</small>
    </>}
    <details>
      <summary>Muted projects ({prefs.muted.length})</summary>
      {projects.map(project => {
        const key = keys[project.key];
        return <label key={project.key} title={project.root}><input type="checkbox" disabled={!key} checked={prefs.muted.includes(key)}
          onChange={e => update({ muted: e.target.checked ? [...prefs.muted, key] : prefs.muted.filter(item => item !== key) })} />{project.name}</label>;
      })}
      {!projects.length && <small>No projects available</small>}
      {prefs.muted.some(key => !known.has(key)) && <button type="button" onClick={() => update({ muted: prefs.muted.filter(key => known.has(key)) })}>Unmute unavailable projects</button>}
    </details>
    <div>
      {dirty && <button type="button" disabled={!!quiet && (!quiet.start || !quiet.end || quiet.start === quiet.end)} onClick={() => void submit("save")}>Save preferences</button>}
      <button type="button" onClick={() => void submit("push")}>{busy === "push" ? "Testing push…" : "Send test notification"}</button>
      <button type="button" onClick={() => void submit("local")}>Test locally</button>
    </div>
    {dirty && <small>Tests use saved settings. Unsaved changes are kept.</small>}
    {quiet && (!quiet.start || !quiet.end || quiet.start === quiet.end) && <small role="alert">Choose two different times.</small>}
    {(error || notice) && <div ref={result} className="hub-push-result" role={error ? "alert" : "status"}>{error || notice}</div>}
  </fieldset>;
}

type Delivery = {
  id: string; at: number; machine: string; project?: string; task?: string; event: string;
  failures?: { at: number; reason: string | number }[];
  current: boolean; device: string; state: string; reason?: string | number; reminder: number;
  channel?: string; fallback?: boolean; retries: number; due?: number; shownAt?: number; clickedAt?: number;
};
const states: Record<string, string> = {
  shown: "Browser confirmed", clicked: "Clicked", failed: "Failed", accepted: "Push accepted · unconfirmed",
  waiting: "Waiting for browser", queued: "Queued", sending: "Sending", retry: "Retry scheduled", skipped: "Skipped",
};
const reasons: Record<string, string> = {
  network: "Network error or timeout", focused: "Conversation in focus", muted: "Project muted", quiet: "Quiet hours",
  disabled: "Disabled on device", display: "Browser could not display", permission: "Notification permission denied", removed: "Machine removed",
  resolved: "No longer pending", unsubscribed: "Device unsubscribed", expired: "Expired",
  404: "Subscription expired · subscribe again", 410: "Subscription expired · subscribe again",
};
export function HubDeliveryHistory({ endpoint, post }: { endpoint?: string | null; post: Post }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Delivery[]>();
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!open) return;
    let active = true;
    const refresh = async () => {
      try {
        const result = await post<Delivery[]>("/api/push/history", { endpoint });
        if (!Array.isArray(result)) throw Error();
        if (active) { setRows(result); setError(false); }
      } catch { if (active) setError(true); }
    };
    void refresh();
    const timer = setInterval(refresh, 5000);
    return () => { active = false; clearInterval(timer); };
  }, [endpoint, open, post]);
  return <details className="hub-delivery" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>Delivery history</summary>
    <small>Last 100 Hub deliveries · Browser confirmation does not guarantee a system banner.</small>
    {error && <p role="alert">Could not load history. Retrying…</p>}
    {!error && !rows?.length && <p>{rows ? "No deliveries yet." : "Loading…"}</p>}
    <div>{rows?.map(r => <article key={r.id}>
      <strong>{[r.machine, r.project, r.task].filter(Boolean).join(" · ")}</strong>
      <span>{r.reminder ? "Reminder · " : ""}{r.event}</span>
      <span data-state={r.state}>{[r.fallback ? "Live → Web Push" : r.channel, states[r.state],
        r.reason && (reasons[r.reason] || "HTTP " + r.reason), r.retries && "Retries " + r.retries,
        r.due && r.state === "retry" && new Date(r.due).toLocaleTimeString()].filter(Boolean).join(" · ")}</span>
      <small>{new Date(r.at).toLocaleString()} · {r.current && "This device · "}{r.device}</small>
      {!!r.failures?.length && <details>
        <summary>Failed attempts ({r.failures.length})</summary>
        {r.failures.map((failure, i) => <div key={i}>{new Date(failure.at).toLocaleString()} · {reasons[failure.reason] || "HTTP " + failure.reason}</div>)}
      </details>}
      {r.shownAt && <small>Confirmed {new Date(r.shownAt).toLocaleString()}</small>}
      {r.clickedAt && <small>Clicked {new Date(r.clickedAt).toLocaleString()}</small>}
    </article>)}</div>
  </details>;
}
