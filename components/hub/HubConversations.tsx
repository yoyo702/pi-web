"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, Bookmark, BookmarkCheck, RefreshCw, Search, Trash2 } from "lucide-react";
import { MachineMark } from "@/components/ChatSync";
import { nodeApi } from "@/lib/workspace-scope";
import { hubRequest } from "@/lib/hub-client";
import { readMachine } from "@/lib/hub-read-client";
import { isHubRow, type HubReadResult, type HubRow } from "@/lib/hub-reader";
import { chatKey, savedChats, writeSaved, type SavedChat } from "@/lib/hub-saved";
import { messageQueryReady } from "@/lib/message-search-summary";
import { projectKey, type HubMachine, type HubRecent } from "@/lib/hub-shell";
import "@/app/hub-conversations.css";

type Result = HubReadResult & { problem?: string };
type View = "Recent sessions" | "Tasks" | "Saved";
const states = { approval: "Waiting", working: "Running", failed: "Failed", completed: "Completed" };
const ranks = { approval: 0, working: 1, failed: 2, completed: 3 };
type Row = HubRecent & HubRow;
const time = (at: number) => new Date(at).toLocaleString("en-GB", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function HubConversations({ unified, machines, view, search, onSelect, onConversation, onSelectMachine }: {
  unified: boolean; machines: HubMachine[]; view: View; search: string;
  onSelect: (key: string) => void;
  onConversation: (recent: HubRecent) => void; onSelectMachine: (id: string) => void;
}) {
  const [results, setResults] = useState<Record<string, Result>>({});
  const [refresh, setRefresh] = useState(0);
  const [stars, setStars] = useState(false);
  const [fullText, setFullText] = useState(false);
  const [filter, setFilter] = useState("All");
  const [saved, setSaved] = useState(savedChats);
  const [reading, setReading] = useState<SavedChat | null>(null);
  const [saving, setSaving] = useState("");
  const [notice, setNotice] = useState("");
  const saveRequest = useRef<AbortController | null>(null);
  const reader = useCallback((id: string) => ({
    read: (request: Parameters<typeof readMachine>[0], signal: AbortSignal) =>
      readMachine(request, AbortSignal.any([signal, AbortSignal.timeout(18000)]), id),
  }), []);
  useEffect(() => {
    const reload = () => setSaved(savedChats());
    window.addEventListener("storage", reload);
    return () => {
      window.removeEventListener("storage", reload);
      saveRequest.current?.abort();
    };
  }, []);

  const online = JSON.stringify(machines.filter(machine => machine.connection === "online").map(m => m.id));
  const previous = useRef("");
  const query = fullText ? search.trim() : "";
  const ready = !fullText || messageQueryReady(query);
  useEffect(() => {
    const targets: string[] = JSON.parse(online);
    if (view === "Saved") return;
    const mode = JSON.stringify([view, fullText, query, stars]);
    if (mode !== previous.current) setResults({});
    previous.current = mode;
    if (!ready) return;
    const controller = new AbortController();
    const { signal } = controller;
    const load = async (id: string) => {
      let result: Result;
      try {
        if (view === "Tasks") result = await reader(id).read({ type: "tasks" }, signal);
        else if (stars) {
          const response = await fetch(nodeApi(id, "/api/favorites"), { signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]), cache: "no-store" });
          if (!response.ok) throw new Error();
          const { favorites } = await response.json();
          result = { rows: favorites.map((item: HubRow & { favoritedAt: number }) => ({
            kind: item.kind, id: item.id, title: item.title, cwd: item.cwd,
            projectRoot: item.projectRoot || item.cwd, updatedAt: item.favoritedAt,
          })).filter(isHubRow) };
        }
        else if (fullText) result = await reader(id).read({ type: "search", query }, signal);
        else {
          const recent = await hubRequest<{ sessions: HubRow[]; unavailable: string[] }>("GET", "machines/" + encodeURIComponent(id) + "/recent");
          result = { rows: recent.sessions.filter(isHubRow), problem: recent.unavailable.join(", ") };
        }
      } catch { result = { rows: [], problem: "Unavailable" }; }
      if (signal.aborted) return;
      setResults(old => ({ ...old, [id]: result.problem && !result.rows.length && old[id]?.rows.length
        ? { ...old[id], problem: result.problem + " · Showing last results" } : result }));
      if (view === "Tasks") timers.push(window.setTimeout(() => {
        if (!document.hidden) void load(id);
      }, 15000));
    };
    const timers: number[] = [];
    const start = () => {
      for (const id of targets) void load(id);
    };
    timers.push(window.setTimeout(start, fullText ? 450 : 0));
    const resume = () => { if (!document.hidden) setRefresh(n => n + 1); };
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", resume);
      controller.abort();
      timers.forEach(id => clearTimeout(id));
    };
  }, [online, view, stars, fullText, query, ready, refresh, reader]);

  async function save(row: Row, machine: HubMachine) {
    const controller = new AbortController();
    saveRequest.current = controller;
    setSaving(chatKey(row));
    setNotice("");
    try {
      const result = await reader(machine.id).read({ type: "preview", kind: row.kind, id: row.id, cwd: row.cwd }, controller.signal);
      if (!result.messages?.length) { setNotice("No saved text available for this conversation."); return; }
      const { machineId, kind, id, title, projectRoot, cwd, updatedAt } = row;
      const copy = { machineId, kind, id, title, projectRoot, cwd, updatedAt, port: machine.port,
        messages: result.messages, savedAt: Date.now(), truncated: !!result.truncated };
      const next = [copy, ...savedChats().filter(entry => chatKey(entry) !== chatKey(row))];
      writeSaved(next);
      setSaved(next);
      setNotice("Saved on this browser · " + (copy.truncated ? "Partial preview" : "Text only"));
    } catch { if (!controller.signal.aborted) setNotice("Could not save. Check the machine and browser storage (20 copies maximum)."); }
    finally { setSaving(""); }
  }

  function remove(row: SavedChat) {
    try {
      const next = savedChats().filter(item => chatKey(item) !== chatKey(row));
      writeSaved(next); setSaved(next); setReading(null); setNotice("");
    } catch { setNotice("Could not remove the local copy."); }
  }

  const term = search.trim().toLowerCase();
  const machineFor = (row: Row) => machines.find(machine => machine.id === row.machineId);
  const tasks = view === "Tasks";
  const local = view === "Saved";
  const copies = saved.filter(copy => machineFor(copy)?.port === copy.port);
  const remote = machines.flatMap(machine => machine.connection === "online" ?
    (results[machine.id]?.rows ?? []).map(row => ({ ...row, machineId: machine.id })) : []);
  const rows: Row[] = local ? copies : remote;
  const filtered = rows.filter(row => {
    if (tasks && filter !== "All" && (!row.state || states[row.state] !== filter)) return false;
    if (fullText || !term || [machineFor(row)?.name, row.kind, row.title, row.cwd, row.projectRoot, row.snippet].join(" ").toLowerCase().includes(term)) return true;
    return local && (row as SavedChat).messages.some(message => message.text.toLowerCase().includes(term));
  });
  // Older nodes may only publish counts. Keep the project shortcut available
  // until all of its active tasks have a conversation to open.
  const fallback = tasks ? machines.flatMap(machine => machine.projects.flatMap(project => {
    if (machine.connection !== "online" || ![machine.name, project.label, project.cwd].join(" ").toLowerCase().includes(term)) return [];
    const active = remote.filter(row => row.machineId === machine.id && row.projectRoot === project.projectRoot);
    const waiting = (filter === "All" || filter === "Waiting") && project.approval > active.filter(row => row.state === "approval").length;
    const running = (filter === "All" || filter === "Running") && project.working > active.filter(row => row.state === "working").length;
    if (!waiting && !running) return [];
    const key = projectKey(machine.id, project.projectRoot);
    return [<li key={key}><button type="button" onClick={() => onSelect(key)}>
      <span className="hub-switcher-text"><strong>{machine.name} · {project.label}</strong>
        <small>{[waiting && project.approval + " waiting", running && project.working + " running", "Open project"].filter(Boolean).join(" · ")}</small></span>
    </button></li>];
  })) : [];
  if (!local) filtered.sort((a, b) => (a.state && b.state ? ranks[a.state] - ranks[b.state] : 0) || b.updatedAt - a.updatedAt);
  const loading = !local && ready && machines.some(m => m.connection === "online" && !results[m.id]);

  if (reading && copies.some(row => chatKey(row) === chatKey(reading))) return <div className="hub-reading">
    <button type="button" onClick={() => setReading(null)}><ArrowLeft size={16} />Saved conversations</button>
    <h2>{reading.title}</h2>
    <small>{machineFor(reading)?.name} · {reading.kind} · Saved {time(reading.savedAt)} · {reading.truncated ? "Partial preview" : "Text only"}</small>
    {reading.messages.map((message, i) => <article key={i}><strong>{message.role === "user" ? "You" : "Assistant"}</strong><p>{message.text}</p></article>)}
    {machineFor(reading)?.connection === "online" && <button type="button" onClick={() => onConversation(reading)}>Open live conversation</button>}
    <button type="button" onClick={() => remove(reading)}><Trash2 size={15} />Remove saved copy</button>
  </div>;

  return <>
    {!local && <div className="hub-task-controls">
      {tasks ? ["All", "Running", "Waiting", "Failed", "Completed"].map(label => <button type="button" aria-pressed={filter === label} key={label} onClick={() => setFilter(label)}>{label}</button>) :
        <><button type="button" aria-pressed={fullText} onClick={() => { setStars(false); setFullText(!fullText); }}><Search size={15} />Search message text</button>
          {unified && <button type="button" aria-pressed={stars} onClick={() => { setFullText(false); setStars(!stars); }}>★ Favorites</button>}</>}
      <button type="button" aria-label="Refresh results" onClick={() => setRefresh(n => n + 1)}><RefreshCw size={15} /></button>
    </div>}
    {tasks && <p>Live tasks and results from the last 24 hours</p>}
    {local && <p>Read-only copies on this browser. Open Recent sessions to save or update a copy.</p>}
    {!local && !tasks && <p>Bookmark to save recent text on this browser. Codex saves a shortened preview.</p>}
    {!ready && <p>Enter 3 characters (2 for non-ASCII text) to search all online machines.</p>}
    {!local && machines.map(machine => {
      const result = results[machine.id];
      const problem = machine.connection !== "online" ? machine.connection : result?.problem;
      if (!problem && !result?.truncated && !tasks) return null;
      const summary = [problem, result?.truncated && "Partial results", tasks && result?.apiVersion && "API v" + result.apiVersion,
        tasks && result?.btw === false && "Update for BTW"].filter(Boolean).join(" · ");
      return <button className="hub-task-machine" type="button" key={machine.id} onClick={() => onSelectMachine(machine.id)}>
        <MachineMark id={machine.id} name={machine.name} />{machine.name} · {problem && !tasks ? summary : [machine.working + " running", machine.approval + " waiting", summary].filter(Boolean).join(" · ")}
      </button>;
    })}
    {notice && <p role="status">{notice}</p>}
    {loading && <p role="status">Loading…</p>}
    {!loading && ready && !filtered.length && !fallback.length && <p>{local && !term ? "No saved conversations yet." : "No matching results."}</p>}
    <ul aria-label={view}>{fallback}{filtered.map(row => {
      const machine = machineFor(row)!;
      const key = chatKey(row);
      const copy = copies.find(item => chatKey(item) === key);
      const label = [machine.name, row.kind, row.cwd.split(/[\\/]/).at(-1), row.state && states[row.state],
        local && copy ? time(copy.savedAt) : row.updatedAt ? time(row.updatedAt) : "", row.matches && row.matches + " matches"].filter(Boolean).join(" · ");
      return <li key={key} className="hub-conversation-row">
        <button type="button" onClick={() => local && copy ? setReading(copy) : onConversation(row)}>
          <span className="hub-switcher-text"><strong><MachineMark id={machine.id} name={machine.name} />{row.title}</strong>
            <small>{label}</small>{row.snippet && <span className="hub-match">{row.snippet}</span>}</span>
        </button>
        {local && copy ? <button className="hub-save" type="button" data-hint="Remove this saved copy" aria-label={"Remove saved copy of " + row.title} onClick={() => remove(copy)}><Trash2 size={17} /></button>
          : row.kind !== "terminal" && <button type="button" disabled={!!saving} className="hub-save" data-hint={copy ? "Update the saved text on this device" : "Save text on this device for offline reading"}
            aria-label={(copy ? "Update saved copy of " : "Save offline copy of ") + row.title} onClick={() => void save(row, machine)}>
            {saving === key ? "…" : copy ? <BookmarkCheck size={18} /> : <Bookmark size={18} />}
          </button>}
      </li>;
    })}</ul>
  </>;
}
