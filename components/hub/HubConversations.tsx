"use client";

import { formatRunDuration } from "@/lib/run-duration";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, Bookmark, BookmarkCheck, Pin, PinOff, RefreshCw, Search, Trash2 } from "lucide-react";
import { MachineMark } from "@/components/ChatSync";
import { nodeApi } from "@/lib/workspace-scope";
import { hubRequest } from "@/lib/hub-client";
import type { BottomBarTab } from "@/components/BottomBarTabs";
import { pollHubTasks } from "@/lib/hub-task-poll";
import { readMachine, projectTasks, taskRank } from "@/lib/hub-read-client";
import { isHubRow, type HubReadResult, type HubRow } from "@/lib/hub-reader";
import { chatKey, savedChats, writeSaved, type SavedChat } from "@/lib/hub-saved";
import { messageQueryReady } from "@/lib/message-search-summary";
import { projectKey, type HubMachine, type HubRecent } from "@/lib/hub-shell";
import "@/app/hub-conversations.css";

type Result = HubReadResult & { problem?: string };
type View = "Recent sessions" | "Tasks" | "Saved";
const states = { approval: "Waiting", working: "Running", failed: "Failed", completed: "Completed" };
type Row = HubRecent & HubRow;
const pinKey = "tianforge:hub:pinned-tasks:v1";
function pins(): string[] {
  const ids = JSON.parse(localStorage.getItem(pinKey) || "[]");
  return Array.isArray(ids) ? ids.filter(id => typeof id === "string") : [];
}
const time = (at: number) => new Date(at).toLocaleString("en-GB", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function HubConversations({ projects, initialProject, initialFilter, unified, machines, view, search, onSelect, onConversation, onSelectMachine }: {
  projects: BottomBarTab[]; initialProject: string; initialFilter?: string; unified: boolean; machines: HubMachine[]; view: View; search: string;
  onSelect: (key: string) => void;
  onConversation: (recent: HubRecent) => void; onSelectMachine: (id: string) => void;
}) {
  const [results, setResults] = useState<Record<string, Result>>({});
  const [refresh, setRefresh] = useState(0);
  const [pinned, setPinned] = useState(() => { try { return pins(); } catch { return []; } });
  function togglePin(key: string) {
    try {
      const current = pins();
      const next = current.includes(key) ? current.filter(id => id !== key) : [key, ...current].slice(0, 100);
      localStorage.setItem(pinKey, JSON.stringify(next));
      setPinned(next);
      setNotice("");
    } catch { setNotice("Could not update pins on this device."); }
  }
  const [project, setProject] = useState(initialProject);
  const [node, setNode] = useState(() => projects.find(tab => tab.key === initialProject)?.machineId ?? "");
  const selectedNode = view === "Tasks" && machines.some(machine => machine.id === node) ? node : "";
  const selectedProject = view === "Tasks" && project ? projects.find(tab => tab.key === project) : undefined;
  const root = selectedProject?.projectRoot;
  const [stars, setStars] = useState(false);
  const [fullText, setFullText] = useState(false);
  const [filter, setFilter] = useState(initialFilter ?? "All");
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
    const reload = () => {
      setSaved(savedChats());
      try { setPinned(pins()); } catch { /* keep pins in this tab */ }
    };
    window.addEventListener("storage", reload);
    return () => {
      window.removeEventListener("storage", reload);
      saveRequest.current?.abort();
    };
  }, []);

  const online = JSON.stringify(machines.filter(machine => machine.connection === "online" && (!selectedNode || selectedNode === machine.id)).map(m => m.id));
  const previous = useRef("");
  const query = fullText ? search.trim() : "";
  const ready = !fullText || messageQueryReady(query);
  useEffect(() => {
    const targets: string[] = JSON.parse(online);
    if (view === "Saved") return;
    const mode = JSON.stringify([view, fullText, query, stars, selectedNode, root]);
    if (mode !== previous.current) setResults({});
    previous.current = mode;
    if (!ready) return;
    const load = async (id: string, signal: AbortSignal) => {
      let result: Result;
      try {
        if (view === "Tasks" && root) {
          result = await projectTasks(id, root, AbortSignal.any([signal, AbortSignal.timeout(18000)]));
        } else if (view === "Tasks") result = await reader(id).read({ type: "tasks" }, signal);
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
    };
    if (view === "Tasks") {
      const stops = targets.map(id => pollHubTasks(signal => load(id, signal)));
      return () => stops.forEach(stop => stop());
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      for (const id of targets) void load(id, controller.signal);
    }, fullText ? 450 : 0);
    const resume = () => { if (!document.hidden) setRefresh(n => n + 1); };
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", resume);
      controller.abort();
      clearTimeout(timer);
    };
  }, [online, view, stars, fullText, query, ready, refresh, reader, root, selectedNode]);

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
  const section = (state?: HubRow["state"]) => state === "approval" || state === "failed" ? "Needs attention" : state === "working" ? "In progress" : "Recently completed";
  const filtered = rows.filter(row => {
    if (tasks && selectedNode && selectedNode !== row.machineId) return false;
    if (selectedProject && projectKey(row.machineId, row.projectRoot) !== selectedProject.key) return false;
    if (tasks && filter !== "All" && (!row.state || states[row.state] !== filter)) return false;
    if (fullText || !term || [machineFor(row)?.name, row.kind, row.title, row.cwd, row.projectRoot, row.snippet].join(" ").toLowerCase().includes(term)) return true;
    return local && (row as SavedChat).messages.some(message => message.text.toLowerCase().includes(term));
  });
  // Older nodes may only publish counts. Keep the project shortcut available
  // until all of its active tasks have a conversation to open.
  const fallback = tasks ? machines.flatMap(machine => machine.projects.flatMap(project => {
    if (selectedProject && projectKey(machine.id, project.projectRoot) !== selectedProject.key) return [];
    if ((selectedNode && machine.id !== selectedNode) || machine.connection !== "online" || ![machine.name, project.label, project.cwd].join(" ").toLowerCase().includes(term)) return [];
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
  const pinnedIds = new Set(pinned);
  if (!local) filtered.sort((a, b) => (a.state && b.state ? taskRank[a.state] - taskRank[b.state] : 0)
    || (tasks ? Number(pinnedIds.has(chatKey(b))) - Number(pinnedIds.has(chatKey(a))) : 0)
    || b.updatedAt - a.updatedAt);
  const loading = !local && ready && machines.some(m => (!selectedNode || m.id === selectedNode) && m.connection === "online" && !results[m.id]);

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
    {tasks && <div className="inbox-heading">
      <select aria-label="Filter tasks by machine" value={selectedNode} onChange={event => { setNode(event.target.value); setProject(""); }}>
        <option value="">All machines</option>
        {machines.map(machine => <option key={machine.id} value={machine.id}>{machine.name}</option>)}
      </select>
      <select aria-label="Filter tasks by project" value={selectedProject?.key ?? ""} onChange={event => {
        const tab = projects.find(item => item.key === event.target.value);
        setProject(event.target.value);
        if (tab?.machineId) setNode(tab.machineId);
      }}>
        <option value="">All projects</option>
        {projects.filter(tab => !selectedNode || tab.machineId === selectedNode).map(tab =>
          <option key={tab.key} value={tab.key}>{selectedNode ? tab.label : tab.prefix + " · " + tab.label}</option>)}
      </select>
      <small>Last 24h</small>
    </div>}
    {local && <p>Read-only copies on this browser. Open Recent sessions to save or update a copy.</p>}
    {!local && !tasks && <p>Bookmark to save recent text on this browser. Codex saves a shortened preview.</p>}
    {!ready && <p>Enter 3 characters (2 for non-ASCII text) to search all online machines.</p>}
    {!local && machines.map(machine => {
      if (selectedNode && machine.id !== selectedNode) return null;
      const result = results[machine.id];
      const problem = machine.connection !== "online" ? machine.connection : result?.problem;
      if (!problem && !result?.truncated && !tasks) return null;
      if (tasks && !problem && !result?.truncated && unified) return null;
      const summary = [problem, result?.truncated && "Partial results"].filter(Boolean).join(" · ");
      return <button className="hub-task-machine" type="button" key={machine.id} onClick={() => onSelectMachine(machine.id)}>
        <MachineMark id={machine.id} name={machine.name} />{machine.name} · {problem && !tasks ? summary : [machine.working + " running", machine.approval + " waiting", summary].filter(Boolean).join(" · ")}
      </button>;
    })}
    {notice && <p role="status">{notice}</p>}
    {loading && <p role="status">Loading…</p>}
    {!loading && ready && !filtered.length && !fallback.length && <p>{local && !term ? "No saved conversations yet." : "No matching results."}</p>}
    <ul aria-label={view}>{fallback}{filtered.map((row, index) => {
      const machine = machineFor(row)!;
      const key = chatKey(row);
      const copy = copies.find(item => chatKey(item) === key);
      const label = [machine.name, row.kind, row.cwd.split(/[\\/]/).at(-1), row.state && states[row.state],
        row.elapsedMs != null && formatRunDuration(row.elapsedMs),
        local && copy ? time(copy.savedAt) : row.updatedAt ? time(row.updatedAt) : "", row.matches && row.matches + " matches"].filter(Boolean).join(" · ");
      const heading = tasks && (!index || section(filtered[index - 1].state) !== section(row.state));
      return <li key={key} className="hub-conversation-row" data-state={row.state}>
        {heading && <h3>{section(row.state)} · {filtered.filter(other => section(other.state) === section(row.state)).length}</h3>}
        <button type="button" onClick={() => local && copy ? setReading(copy) : onConversation(row)}>
          <span className="hub-switcher-text"><strong><MachineMark id={machine.id} name={machine.name} />{row.title}</strong>
            <small>{label}</small>{row.snippet && <span className="hub-match">{row.snippet}</span>}</span>
        </button>
        {tasks && <button className="hub-save" type="button" aria-pressed={pinnedIds.has(key)}
          aria-label={(pinnedIds.has(key) ? "Unpin task " : "Pin task ") + row.title} onClick={() => togglePin(key)}>
          {pinnedIds.has(key) ? <PinOff size={16} /> : <Pin size={16} />}
        </button>}
        {local && copy ? <button className="hub-save" type="button" data-hint="Remove this saved copy" aria-label={"Remove saved copy of " + row.title} onClick={() => remove(copy)}><Trash2 size={17} /></button>
          : row.kind !== "terminal" && <button type="button" disabled={!!saving} className="hub-save" data-hint={copy ? "Update the saved text on this device" : "Save text on this device for offline reading"}
            aria-label={(copy ? "Update saved copy of " : "Save offline copy of ") + row.title} onClick={() => void save(row, machine)}>
            {saving === key ? "…" : copy ? <BookmarkCheck size={18} /> : <Bookmark size={18} />}
          </button>}
      </li>;
    })}</ul>
  </>;
}
