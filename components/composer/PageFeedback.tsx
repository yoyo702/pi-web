"use client";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import "./Feedback.css";

type Box = { x:number; y:number; width:number; height:number };
type Mark = { id:string; source:string; comment:string; image?:Blob };
function clip(box: Box) {
  const x = Math.max(0, Math.floor(box.x)), y = Math.max(0, Math.floor(box.y));
  return { x, y, width: Math.max(1, Math.ceil(Math.min(innerWidth, box.x + box.width) - x)),
    height: Math.max(1, Math.ceil(Math.min(innerHeight, box.y + box.height) - y)) };
}
function describe(element?: Element) {
  if (!element) return "Area";
  const path = [];
  for (let el: Element | null = element; el && path.length < 4; el = el.parentElement) {
    path.unshift(el.localName + Array.from(el.classList).slice(0,2).map(c => "." + CSS.escape(c)).join(""));
  }
  return path.join(" > ").slice(-300);
}
function Thumbnail({ blob }: { blob: Blob }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const img = new Image();
    const url = URL.createObjectURL(blob);
    img.onload = () => {
      if (!canvas.current) return;
      canvas.current.width = img.width; canvas.current.height = img.height;
      canvas.current.getContext("2d")?.drawImage(img,0,0);
    };
    img.src = url;
    return () => URL.revokeObjectURL(url);
  }, [blob]);
  return <canvas aria-label="Screenshot preview" ref={canvas}/>;
}
export function PageFeedback({ cwd, imagesDisabled, addImages, append, close }: {
  cwd:string; imagesDisabled?:boolean; addImages:(files:File[])=>Promise<void>; append:(text:string)=>void; close:()=>void;
}) {
  const machine = useWorkspaceScope().workspaceMachine();
  const [marks,setMarks] = useState<Mark[]>([]);
  const [pick,setPick] = useState(true);
  const [box,setBox] = useState<Box>();
  const start = useRef<{x:number;y:number} | null>(null);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [screenshot,setScreenshot] = useState(!imagesDisabled);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.stopPropagation(); if (!busy) setPick(false); }
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [busy]);
  async function capture(area: Box, element?: Element) {
    setBusy(true); setError(""); setBox(area);
    const source = [location.pathname, innerWidth+"×"+innerHeight, describe(element),
      "("+area.x+", "+area.y+") "+area.width+"×"+area.height].join(" · ");
    let image: Blob | undefined;
    try {
      if (screenshot && !imagesDisabled) {
        const { default: render } = await import("html2canvas-pro");
        const canvas = await render(document.body, { ...area, x: area.x+scrollX, y: area.y+scrollY,
          logging:false, scale:Math.min(devicePixelRatio, 2, 1400/Math.max(area.width,area.height)), imageTimeout:2500,
          ignoreElements: el => el.matches("[data-feedback-layer],iframe,video,input,textarea,[contenteditable=true],[data-private]") });
        image = await new Promise<Blob>((ok,fail) => canvas.toBlob(b => b ? ok(b) : fail(), "image/png"));
      }
    } catch { setError("Screenshot unavailable. The location is still attached."); }
    setMarks(prev => [...prev, { id:crypto.randomUUID(), comment:"", source, image }]);
    setBusy(false); setBox(undefined); setPick(false);
  }
  async function add() {
    setBusy(true); setError("");
    try {
      const images = marks.flatMap((m,i) => m.image ? [new File([m.image], "feedback-"+(i+1)+".png", {type:"image/png"})] : []);
      if (images.length) await addImages(images);
      append(["## Page Feedback", (machine || "Local")+" · "+cwd, ...marks.map((m,i) =>
        "### "+(i+1)+". "+m.source+"\n"+m.comment.trim())].join("\n\n"));
      close();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not attach screenshots."); setBusy(false); }
  }
  return createPortal(<div data-feedback-layer="" className="feedback-layer" onClick={e=>e.stopPropagation()}>
    {pick ? <>
      <div className="feedback-picker" aria-label="Select page area" onPointerDown={e=>{
        if (busy || !e.isPrimary) return;
        e.currentTarget.setPointerCapture(e.pointerId); start.current={x:e.clientX,y:e.clientY};
      }} onPointerMove={e=>{
        const p=start.current;
        if (p && e.isPrimary) setBox(clip({x:Math.min(p.x,e.clientX),y:Math.min(p.y,e.clientY),width:Math.abs(e.clientX-p.x),height:Math.abs(e.clientY-p.y)}));
      }} onPointerCancel={()=>{start.current=null;setBox(undefined);}} onPointerUp={e=>{
        const p=start.current;
        if (!p || !e.isPrimary || busy) return;
        start.current=null;
        const el = document.elementsFromPoint(p.x,p.y).find(item=>!item.closest("[data-feedback-layer]"));
        const w=Math.abs(e.clientX-p.x),h=Math.abs(e.clientY-p.y);
        if (el && w<8 && h<8) void capture(clip(el.getBoundingClientRect()),el);
        else void capture(clip({x:Math.min(p.x,e.clientX),y:Math.min(p.y,e.clientY),width:w,height:h}));
      }}/>
      {box && <div className="feedback-box" style={{left:box.x,top:box.y,width:box.width,height:box.height}}/>}
      <div className="feedback-tools"><span>{busy ? "Capturing…" : "Tap an element or drag a box"}</span>
        <label><input type="checkbox" checked={screenshot && !imagesDisabled} disabled={busy || imagesDisabled} onChange={e=>setScreenshot(e.target.checked)}/> Screenshot</label>
        <button disabled={busy} onClick={()=>marks.length ? setPick(false) : close()}>Cancel</button>
      </div>
    </> : <section role="dialog" aria-label="Page feedback" className="feedback-sheet">
      <header><strong>Page feedback · {marks.length}</strong><button disabled={busy} onClick={close}>Discard</button></header>
      {marks.map((m,i)=><article key={m.id}>
        <small>{i+1}. {m.source}</small>
        {m.image && <Thumbnail blob={m.image}/>}
        <textarea aria-label={"Feedback "+(i+1)} placeholder="What should change?" value={m.comment} disabled={busy}
          onChange={e=>setMarks(marks.map(row=>row===m?{...m,comment:e.target.value}:row))}/>
        {m.image && <button disabled={busy} onClick={()=>setMarks(marks.map(row=>row===m?{...m,image:undefined}:row))}>Remove screenshot</button>}
        <button disabled={busy} onClick={()=>setMarks(marks.filter(row=>row!==m))}>Remove item</button>
      </article>)}
      {error && <small role="alert">{error}</small>}
      <footer><button disabled={busy} onClick={()=>setPick(true)}>Select another</button>
        <button disabled={busy || !marks.length} onClick={()=>void add()}>Add to draft</button></footer>
    </section>}
  </div>,document.body);
}
