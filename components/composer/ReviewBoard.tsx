"use client";
import { useEffect, useState } from "react";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { hubRequest } from "@/lib/hub-client";
import "./Feedback.css";

type Row = { id:string; source:string; note:string; status:string };
type Snapshot = { revision:string; value:string; conflict?:boolean };
const states = ["Pending","In progress","Needs verification","Resolved"];

export function ReviewBoard({ draft, line, insert, close }: {
  draft:string; line:string; insert?:(value:string)=>boolean; close:()=>void;
}) {
  const machineId = useWorkspaceScope().workspaceMachine();
  const key = "review-v1:"+draft;
  const [data,setData] = useState<{rows:Row[]; revision:string}>();
  const [note,setNote] = useState("");
  const [selection,setSelection] = useState<string[]>([]);
  const [message,setMessage] = useState("");
  const [busy,setBusy] = useState(false);
  const [reload,setReload] = useState(0);
  const rows = data?.rows ?? [];
  useEffect(()=>{
    let active=true;
    async function load(){
      const snapshot:Snapshot = machineId ? await hubRequest("POST","reviews",{machineId,key}) :
        JSON.parse(localStorage.getItem(key) || '{"revision":"","value":""}');
      const rows:Row[]=JSON.parse(snapshot.value || "[]");
      if (!Array.isArray(rows) || !rows.every(r=>r && typeof r.id==="string" && typeof r.note==="string" &&
        typeof r.source==="string" && states.includes(r.status))) throw Error();
      if (active) {
        setData({rows,revision:snapshot.revision});
        setSelection(rows.filter(r=>r.status==="Pending").map(r=>r.id));
      }
    }
    void load().catch(()=>{ if(active) setMessage("Could not read review. Refresh before editing."); });
    return ()=>{active=false;};
  },[key,machineId,reload]);
  async function save(next:Row[]) {
    if (!data || busy) return false;
    setBusy(true); setMessage("");
    try {
      const value=next.length ? JSON.stringify(next) : "";
      const change={machineId,key,value,base:data.revision};
      if(new Blob([JSON.stringify(change)]).size>62000) throw Error("Review full. Remove resolved items or shorten the note.");
      let result:Snapshot;
      if(machineId) result=await hubRequest("POST","reviews",change);
      else {
        const prior=JSON.parse(localStorage.getItem(key) || '{"revision":""}');
        result={value,revision:crypto.randomUUID(),conflict:prior.revision!==data.revision};
        if(!result.conflict) localStorage.setItem(key,JSON.stringify(result));
      }
      if(result.conflict) {
        setMessage("Review changed elsewhere. Latest items reloaded. Check and retry.");
        setReload(n=>n+1); return false;
      }
      setData({rows:next,revision:result.revision});
      return true;
    } catch(e) {setMessage(e instanceof Error ? e.message : "Review could not be saved.");return false;}
    finally {setBusy(false);}
  }
  const picked=rows.filter(row=>selection.includes(row.id));
  return <section className="review-board" aria-label="Batch review">
    <header><strong>Review · {rows.length}</strong>
      <button type="button" disabled={busy} onClick={()=>{setMessage("");setReload(n=>n+1);}}>Refresh</button>
      <button type="button" disabled={busy} onClick={close}>Close review</button></header>
    <small>{machineId ? "Shared on Hub" : "On this browser"} · Select line numbers in Changes to comment. Track each item manually.</small>
    {line && <><pre>{line}</pre><textarea aria-label="Line comment" value={note} maxLength={3000} onChange={e=>setNote(e.target.value)} disabled={busy}/>
      <button type="button" disabled={!data || busy || !note.trim()} onClick={async()=>{
        const row={id:crypto.randomUUID(),source:line,note:note.trim(),status:"Pending"};
        if(await save([...rows,row])) {setSelection([...selection,row.id]);setNote("");}
      }}>Save comment</button></>}
    {rows.map((row,i)=><article key={row.id}>
      <label><input type="checkbox" checked={selection.includes(row.id)} onChange={e=>setSelection(e.target.checked ?
        [...selection,row.id] : selection.filter(id=>id!==row.id))}/> {i+1}. {row.note}</label>
      <pre>{row.source}</pre>
      <select aria-label={"Status "+(i+1)} disabled={busy} value={row.status} onChange={e=>void save(rows.map(r=>r===row?{...r,status:e.target.value}:r))}>
        {states.map(s=><option key={s}>{s}</option>)}</select>
      {row.status==="Resolved" && <button type="button" disabled={busy} onClick={()=>void save(rows.filter(r=>r!==row))}>Remove resolved</button>}
    </article>)}
    <footer><button type="button" disabled={!insert || busy || !picked.length} onClick={()=>{
      const value=["## File review",...picked.map((row,i)=>"### "+(i+1)+" · "+row.id.slice(0,8)+"\n"+row.source+row.note)].join("\n\n");
      setMessage(insert?.(value) ? "Added to draft. Review and send in the original chat." : "Open the original conversation.");
    }}>Add {picked.length} to draft</button>{message && <small role="status">{message}</small>}</footer>
  </section>;
}
