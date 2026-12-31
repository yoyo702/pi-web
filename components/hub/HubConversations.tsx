"use client";
import { useHubSwipe } from "@/hooks/useHubSwipe";

import { ChatShortcuts, DailyReport } from "./HubShortcuts";
import { HubLaunch } from "./HubLaunch";
import { HubUsage } from "./HubUsage";
import { RemindButton } from "./HubNotices";
import { InboxAction } from "./InboxAction";
import { formatRunDuration } from "@/lib/run-duration";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, Bookmark, BookmarkCheck, Pin, PinOff, RefreshCw, Search, Trash2 } from "lucide-react";
import { MachineMark } from "@/components/ChatSync";
import { nodeApi } from "@/lib/workspace-scope";
import { hubRequest } from "@/lib/hub-client";
import type { BottomBarTab } from "@/components/BottomBarTabs";
import { watchTasks, refreshTasks } from "@/lib/hub-task-store";
import { readMachine, projectTasks, taskRank } from "@/lib/hub-read-client";
import { isHubRow, type HubReadResult, type HubRow } from "@/lib/hub-reader";
import { chatKey, savedChats, writeSaved, type SavedChat } from "@/lib/hub-saved";
import { messageQueryReady } from "@/lib/message-search-summary";
import { projectKey, type HubMachine, type HubRecent } from "@/lib/hub-shell";
import "@/app/hub-conversations.css";

type Result = HubReadResult & { problem?: string };
export type SwitcherResults = Record<string, Result>;
type View = "Recent sessions" | "Tasks" | "Saved";
const states = { approval: "Waiting", working: "Running", failed: "Failed", completed: "Completed" };
type Row = HubRecent & HubRow;
const pinKey = "tianforge:hub:pinned-tasks:v1";
function pins(): string[] {
  const ids = JSON.parse(localStorage.getItem(pinKey) || "[]");
  return Array.isArray(ids) ? ids.filter(id => typeof id === "string") : [];
}
const time = (at: number) => new Date(at).toLocaleString("en-GB", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function HubConversations({ previousLists, projects, initialMachine, initialProject, initialFilter, unified, machines, view, search, onSelect, onConversation, onSelectMachine }: {
  previousLists: Map<string, SwitcherResults>;
  projects: BottomBarTab[]; initialMachine?: string; initialProject: string; initialFilter?: string; unified: boolean; machines: HubMachine[]; view: View; search: string;
  onSelect: (key: string) => void;
  onConversation: (recent: HubRecent) => void; onSelectMachine: (id: string) => void;
}) {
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
  const [node, setNode] = useState(() => projects.find(tab => tab.key === initialProject)?.machineId ?? initialMachine ?? "");
  const [fullText, setFullText] = useState(false);
  const selectedNode = (view === "Tasks" || fullText) && machines.some(machine => machine.id === node) ? node : "";
  const selectedProject = view === "Tasks" && project ? projects.find(tab => tab.key === project) : undefined;
  const root = selectedProject?.projectRoot;
  const [stars, setStars] = useState(false);
  const [launch,setLaunch]=useState(false);
  const [report,setReport]=useState(false);
  const [usage,setUsage] = useState(false);
  const [timeline, setTimeline] = useState(false);
  const [filter, setFilter] = useState(initialFilter ?? "All");
  const [saved, setSaved] = useState(savedChats);
  const [reading, setReading] = useState<SavedChat | null>(null);
  const [saving, setSaving] = useState("");
  const swipe = useHubSwipe();
  const [review, setReview] = useState("");
  const [notice, setNotice] = useState("");
  const local = view === "Saved";
  const [menu,setMenu]=useState("");
  const [unread,setUnread]=useState<Record<string,string[]>>({});
  const hold=useRef<{timer:number;x:number;y:number;consumed:boolean} | null>(null);
  const machineIds=JSON.stringify(machines.map(m=>m.id));
  useEffect(()=>{
    if(!unified || local) return;
    const controller=new AbortController();
    for(const machineId of JSON.parse(machineIds) as string[]) {
      void hubRequest<string[]>("POST","unread",{machineId}).then(list=>{
        if(!controller.signal.aborted && Array.isArray(list)) setUnread(old=>({...old,[machineId]:list}));
      }).catch(()=>{});
    }
    return ()=>{controller.abort();clearTimeout(hold.current?.timer);};
  },[machineIds,unified,local,refresh]);
  async function mark(row:Row, value:boolean){
    const machineId=row.machineId;
    try {
      const list=await hubRequest<string[]>("POST","unread",{machineId,key:chatKey(row),mark:value});
      setUnread(old=>({...old,[machineId]:list})); setMenu("");
    } catch { setNotice("Could not update unread mark."); }
  }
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

  const online = JSON.stringify(machines.filter(machine => machine.connection === "online" && (launch || !selectedNode || selectedNode === machine.id)).map(m => m.id));
  const query = fullText ? search.trim() : "";
  const ready = !fullText || messageQueryReady(query);
  const mode = JSON.stringify([view, launch, fullText, query, stars, selectedNode, root]);
  const previous = useRef(mode);
  const cacheable = !fullText && !stars && !selectedNode && !root;
  const [results, setResults] = useState<SwitcherResults>(() => cacheable ? previousLists.get(view) ?? {} : {});
  useEffect(() => {
    const targets: string[] = JSON.parse(online);
    if (view === "Saved") return;
    if (mode !== previous.current) setResults(cacheable ? previousLists.get(view) ?? {} : {});
    previous.current = mode;
    if (!ready) return;
    const load = async (id: string, signal: AbortSignal) => {
      let result: Result;
      try {
        if (stars) {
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
      receive(id,result);
    };
    function receive(id:string,result:Result){
      if (cacheable && !result.problem) previousLists.set(view, { ...previousLists.get(view), [id]: result });
      setResults(old => ({ ...old, [id]: result.problem && !result.rows.length && (old[id]?.rows.length || old[id]?.history?.length)
        ? { ...old[id], problem: result.problem + " · Showing last results" } : result }));
    };
    if (view === "Tasks") {
      const stops = targets.map(id => {
        let detail:AbortController|undefined;
        const stop=watchTasks(id,result=>{
          detail?.abort();
          if(!result)return receive(id,{rows:[],problem:"Unavailable"});
          if(!root||launch)return receive(id,result);
          detail=new AbortController();
          const {signal}=detail;
          void projectTasks(id,root,AbortSignal.any([signal,AbortSignal.timeout(18000)]),result)
            .then(data=>{if(!signal.aborted)receive(id,data);})
            .catch(()=>{if(!signal.aborted)receive(id,{rows:[],problem:"Unavailable"});});
        });
        return ()=>{detail?.abort();stop();};
      });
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
  }, [online, launch, view, stars, fullText, query, ready, refresh, reader, root, selectedNode, mode, cacheable, previousLists]);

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
  const copies = saved.filter(copy => machineFor(copy)?.port === copy.port);
  const history = tasks && timeline;
  const remote = machines.flatMap(machine => history ?
    (results[machine.id]?.history ?? []).map(row => ({ ...row, machineId: machine.id })) : machine.connection === "online" ?
    (results[machine.id]?.rows ?? []).map(row => ({ ...row, machineId: machine.id })) : []);
  const rows: Row[] = local ? copies : remote;
  const section = (row: Row) => history ? new Date(row.updatedAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })
    : row.state === "working" ? "In progress" : row.state ? states[row.state] : "Other";
  const filtered = rows.filter(row => {
    if (tasks && selectedNode && selectedNode !== row.machineId) return false;
    if (selectedProject && projectKey(row.machineId, row.projectRoot) !== selectedProject.key) return false;
    if (tasks && filter !== "All" && (!row.state || states[row.state] !== filter)) return false;
    // Sessions a Bot works in or that only ever ran elsewhere are found by a search, but are not recent ones of the user.
    if (!tasks && !local && !fullText && !term && ((row as { outside?: true }).outside || (row as { bot?: true }).bot)) return false;
    if (fullText || !term || [machineFor(row)?.name, row.kind, row.title, row.cwd, row.projectRoot, row.snippet, ...(row.editFiles ?? [])].join(" ").toLowerCase().includes(term)) return true;
    return local && (row as SavedChat).messages.some(message => message.text.toLowerCase().includes(term));
  });
  // Older nodes may only publish counts. Keep the project shortcut available
  // until all of its active tasks have a conversation to open.
  const fallback = tasks && !history ? machines.flatMap(machine => machine.projects.flatMap(project => {
    if (selectedProject && projectKey(machine.id, project.projectRoot) !== selectedProject.key) return [];
    if (!results[machine.id]) return [];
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
  const counts = new Map<string, number>();
  if (tasks) for (const row of filtered) {
    const group = section(row);
    counts.set(group, (counts.get(group) ?? 0) + 1);
  }
  if (history) filtered.sort((a, b) => b.updatedAt - a.updatedAt);
  else if (!local) filtered.sort((a, b) => (a.state && b.state ? taskRank[a.state] - taskRank[b.state] : 0)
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
    {!local && !(tasks && (usage || launch || report)) && <div className="hub-task-controls">
      {tasks ? (history ? ["All", "Failed", "Completed"] : ["All", "Running", "Waiting", "Failed", "Completed"]).map(label => <button type="button" aria-pressed={filter === label} key={label} onClick={() => setFilter(label)}>{label}</button>) :
        <><button type="button" aria-pressed={fullText} onClick={() => { setStars(false); setNode(""); setFullText(!fullText); }}><Search size={15} />Search message text</button>
          {unified && <button type="button" aria-pressed={stars} onClick={() => { setNode(""); setFullText(false); setStars(!stars); }}>★ Favorites</button>}</>}
      <button type="button" aria-label="Refresh results" onClick={() => { setReview(""); setNotice(""); if(tasks) (JSON.parse(online) as string[]).forEach(refreshTasks);else setRefresh(n => n + 1); }}><RefreshCw size={15} /></button>
    </div>}
    {tasks && <div className="inbox-heading">
      <select disabled={launch} aria-label="Filter tasks by machine" value={selectedNode} onChange={event => { setNode(event.target.value); setProject(""); }}>
        <option value="">All machines</option>
        {machines.map(machine => <option key={machine.id} value={machine.id}>{machine.name}</option>)}
      </select>
      <select disabled={usage||launch} aria-label="Filter tasks by project" value={selectedProject?.key ?? ""} onChange={event => {
        const tab = projects.find(item => item.key === event.target.value);
        setProject(event.target.value);
        if (tab?.machineId) setNode(tab.machineId);
      }}>
        <option value="">All projects</option>
        {projects.filter(tab => !selectedNode || tab.machineId === selectedNode).map(tab =>
          <option key={tab.key} value={tab.key}>{selectedNode ? tab.label : tab.prefix + " · " + tab.label}</option>)}
      </select>
      <select className="inbox-mode" aria-label="Task view" value={launch?"launch":report ? "report" : usage ? "usage" : history ? "history" : "board"} onChange={event => {
        setLaunch(event.target.value==="launch");
        setReport(event.target.value==="report");
        setUsage(event.target.value==="usage");
        setTimeline(event.target.value === "history");
        setFilter("All");
        setReview("");
      }}>
        <option value="board">Board</option>
        <option value="history">Timeline</option>
        {unified && <option value="launch">Launch tasks</option>}
        <option value="report">Daily report</option>
        <option value="usage">Usage</option>
      </select>
    </div>}
    {tasks && launch ? <HubLaunch machines={machines} rows={remote} initial={node} project={project} open={onConversation}/> : tasks && report ? <DailyReport machines={machines} tasks={filtered} open={onConversation}
      partial={machines.some(m=>(!selectedNode || selectedNode===m.id) && (m.connection!=="online" || !results[m.id]?.history || results[m.id]?.problem || results[m.id]?.truncated))}
      history={machines.flatMap(m=>selectedNode && selectedNode!==m.id ? [] : (results[m.id]?.history??[]).filter(r=>
        (!root||r.projectRoot===root) && (!term||[m.name,r.title,r.cwd,r.snippet].join(" ").toLowerCase().includes(term))).map(r=>({...r,machineId:m.id})))}/> : tasks && usage ? <HubUsage machines={machines.filter(m=>!selectedNode || m.id===selectedNode)} /> : <>
    {tasks && <small className="inbox-source">{history ? "7 days · Up to 200 notifications per machine" : "Live tasks · Outcomes from the last 24 hours"}</small>}
    {local && <p>Read-only copies on this browser. Open Recent sessions to save or update a copy.</p>}
    {!local && !tasks && <p>Swipe a conversation to open it. Bookmark to save recent text on this browser. Codex saves a shortened preview.</p>}
    {fullText && <select className="hub-filter" aria-label="Search scope" value={selectedNode} onChange={e=>setNode(e.target.value)}>
      <option value="">All online machines</option>{machines.map(m=><option key={m.id} value={m.id} disabled={m.connection!=="online"}>{m.name}</option>)}
    </select>}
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
    {loading && !filtered.length && !fallback.length && <p role="status">Loading…</p>}
    {!loading && ready && !filtered.length && !fallback.length && <p>{local && !term ? "No saved conversations yet." : "No matching results."}</p>}
    <ul aria-label={view}>{fallback}{filtered.map((row, index) => {
      const machine = machineFor(row)!;
      const key = chatKey(row);
      const copy = copies.find(item => chatKey(item) === key);
      const flagged = unread[machine.id]?.includes(key);
      const select = () => {
        if (flagged) void mark(row,false);
        onConversation(row);
      };
      const cached = tasks && (machine.connection !== "online" || results[machine.id]?.problem);
      const label = [flagged && "Unread",machine.name, cached && "Cached", row.kind, row.cwd.split(/[\\/]/).at(-1), !history && row.state && states[row.state],
        row.elapsedMs != null && formatRunDuration(row.elapsedMs),
        history ? new Date(row.updatedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }) : local && copy ? time(copy.savedAt) : row.updatedAt ? time(row.updatedAt) : "", row.matches && row.matches + " matches"].filter(Boolean).join(" · ");
      const heading = tasks && (!index || section(filtered[index - 1]) !== section(row));
      return <li key={history ? JSON.stringify([key, row.eventId]) : key} className="hub-conversation-row" data-history={history} data-state={row.state}>
        {heading && <h3>{section(row)} · {counts.get(section(row))}</h3>}
        <button type="button" disabled={!local && machine.connection !== "online"} style={{ touchAction: "pan-y pinch-zoom" }}
          {...(!local && machine.connection === "online" && swipe(select))}
          onContextMenu={e=>{if(!history && !local){e.preventDefault();setMenu(key);}}}
          onPointerDown={e=>{
            clearTimeout(hold.current?.timer);hold.current=null;
            if(history || local || !e.isPrimary || e.pointerType==="mouse") return;
            hold.current={x:e.clientX,y:e.clientY,consumed:false,timer:window.setTimeout(()=>{
              if(hold.current){hold.current.consumed=true;setMenu(key);}
            },500)};
          }}
          onPointerMove={e=>{const h=hold.current;if(h && Math.hypot(e.clientX-h.x,e.clientY-h.y)>10)clearTimeout(h.timer);}}
          onPointerUp={()=>clearTimeout(hold.current?.timer)}
          onPointerCancel={()=>clearTimeout(hold.current?.timer)}
          onClick={()=>{if(hold.current?.consumed){hold.current=null;return;} if(local && copy)setReading(copy);else select();}}>
          <span className="hub-switcher-text"><strong><MachineMark id={machine.id} name={machine.name} />{row.title}</strong>
            <small>{history && row.state && <><b>{states[row.state]}</b> · </>}{label}</small>{row.snippet && <span className="hub-match">{row.snippet}</span>}
            {!!row.editFiles?.length && <span className="hub-match">Edit tools · {row.editFiles.join(", ")}</span>}</span>
        </button>
        {!history && !local && <RemindButton target={row} machine={machine.name} forced={menu===key} reset={()=>setMenu("")}
          extra={unified && <><ChatShortcuts row={row} machine={machine.name} done={message=>{setMenu("");setNotice(message);refreshTasks(row.machineId);if(!tasks)setRefresh(n=>n+1);}}/>
            <button type="button" onClick={()=>void mark(row,!flagged)}>{flagged?"Mark read" :"Mark unread"}</button></>} />}
        {tasks && !history && <button className="hub-save" type="button" aria-pressed={pinnedIds.has(key)}
          aria-label={(pinnedIds.has(key) ? "Unpin task " : "Pin task ") + row.title} onClick={() => togglePin(key)}>
          {pinnedIds.has(key) ? <PinOff size={16} /> : <Pin size={16} />}
        </button>}
        {local && copy ? <button className="hub-save" type="button" data-hint="Remove this saved copy" aria-label={"Remove saved copy of " + row.title} onClick={() => remove(copy)}><Trash2 size={17} /></button>
          : !history && row.kind !== "terminal" && <button type="button" disabled={!!saving} className="hub-save" data-hint={copy ? "Update the saved text on this device" : "Save text on this device for offline reading"}
            aria-label={(copy ? "Update saved copy of " : "Save offline copy of ") + row.title} onClick={() => void save(row, machine)}>
            {saving === key ? "…" : copy ? <BookmarkCheck size={18} /> : <Bookmark size={18} />}
          </button>}
        {tasks && !row.botTask && row.state === "approval" && !results[row.machineId]?.problem && (row.kind === "codex" || row.kind === "claude" || row.replyId) &&
          <div className="hub-inbox-review">
            <button type="button" aria-expanded={review === key} onClick={() => { setNotice(""); setReview(review === key ? "" : key); }}>
              {review === key ? "Close request" : row.replyId ? "Reply" : "Review request"}
            </button>
            {review === key && <InboxAction key={row.replyId ?? key} row={row} onDone={() => {
              setNotice("Response sent");
              setReview("");
              refreshTasks(row.machineId);
              const parent = document.querySelector(".hub-switcher-list");
              const next = Array.from(parent?.querySelectorAll<HTMLButtonElement>(".hub-inbox-review > button") ?? []);
              const i = next.findIndex(button => button.getAttribute("aria-expanded") === "true");
              const target = next[i + 1] ?? (i > 0 ? next[0] : undefined);
              target?.focus({ preventScroll: true });
              target?.scrollIntoView({ block: "nearest" });
            }} />}
          </div>}
      </li>;
    })}</ul>
    </>}
  </>;
}
