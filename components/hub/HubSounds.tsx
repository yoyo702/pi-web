"use client";

import { useContext, useEffect, useRef, useState } from "react";
import { projectHash } from "@/lib/hub-project-hash";
import { HubNotificationMachines, focusedHubTarget } from "@/hooks/useHubNotifications";
import { playClip, playProjectVoice, projectVoicePacks, readPack, voicePack, type PackInfo, type ProjectVoicePack } from "@/lib/hub-voice-pack";
import { labels,keys,storage,options,saveOptions,voiceChange,toggleFavorite,scoped,type Kind,type Options } from "@/lib/hub-voice-preferences";
import "./HubSounds.css";

export type Cue = { id: string; event: Kind; project?: string };
const phrases = {
  approval: ["需要你输入或确认", "Your input is needed."],
  completed: ["任务已完成", "Task complete."],
  failed: ["任务失败", "Task failed."],
  stalled: ["任务暂时没有进展", "Task stalled."],
};
function localVoices() {
  return window.speechSynthesis?.getVoices().filter(v => v.localService && /^(zh|en)(-|_|$)/i.test(v.lang))
    .sort((a, b) => b.lang.localeCompare(a.lang) || a.name.localeCompare(b.name)) ?? [];
}
function speak(kind: Kind, voice: SpeechSynthesisVoice, volume: number) {
  return new Promise<boolean>((resolve) => {
    const line = new SpeechSynthesisUtterance(phrases[kind][/^zh/i.test(voice.lang) ? 0 : 1]);
    line.voice = voice;
    line.lang = voice.lang;
    line.volume = volume / 100;
    const timeout = window.setTimeout(() => {
      line.onerror = null;
      window.speechSynthesis.cancel();
      resolve(false);
    }, 2500);
    line.onstart = line.onend = () => { clearTimeout(timeout); resolve(true); };
    line.onerror = () => { clearTimeout(timeout); resolve(false); };
    window.speechSynthesis.speak(line);
  });
}
const lastPlayed = storage + ":played";
const frequencies = { approval: [720, 960, 720], failed: [420, 260], stalled: [460, 460], completed: [523, 659] };
let audio: AudioContext | undefined;
let available = false;
export function hubSoundAvailable() { return available; }
async function unlock() {
  try {
    if (!audio || audio.state === "closed") audio = new AudioContext();
    if (audio.state !== "running") await audio.resume();
    return audio.state === "running";
  } catch { return false; }
}
async function play(kind: Kind, prefs: Options, preview = false) {
  const { volume } = prefs;
  const choice = prefs.voices[kind];
  const ctx = audio;
  if (!volume || !ctx || ctx.state !== "running") return false;
  if (choice) {
    try {
      if (choice.startsWith("project:")) {
        if (await playProjectVoice(choice, kind, ctx, volume)) return true;
      } else if (choice === "pack") {
        if (await playClip(kind, ctx, volume)) return true;
      } else {
        const voice = localVoices().find(v => "voice:" + v.voiceURI === choice);
        if (voice && await speak(kind, voice, volume)) return true;
      }
    } catch { /* A missing pack or speech engine must not silence an alert. */ }
    if (preview) return false;
  }
  return tone(kind, volume);
}
function tone(kind: Kind, volume: number) {
  const ctx = audio;
  if (!volume || !ctx || ctx.state !== "running") return false;
  const start = ctx.currentTime;
  frequencies[kind].forEach((hz, index) => {
    const oscillator = ctx.createOscillator();
    const gain = ctx.createGain();
    const at = start + index * 0.14;
    oscillator.frequency.value = hz;
    oscillator.connect(gain).connect(ctx.destination);
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(volume * 0.0025, at + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.32);
    oscillator.start(at);
    oscillator.stop(at + 0.33);
  });
  return true;
}

// Chrome on macOS can post banners with hasSound=false even for non-silent pushes.
export function needsHubTone() {
  return /Macintosh/.test(navigator.userAgent) && /Chrome\//.test(navigator.userAgent);
}

export async function testHubTone() {
  const prefs = options();
  return prefs.volume > 0 && await unlock() && play("completed", prefs);
}

async function playDelivery(id: string, kind: Kind | null, machine?:string, project?:string) {
  const run = async () => {
    const previous: string[] = JSON.parse(localStorage.getItem(lastPlayed) || "[]");
    if (previous.includes(id)) return;
    // A suspended tab must leave the cue available to other tabs.
    const prefs = scoped(options(),machine,project);
    if (!needsHubTone() && !(kind && prefs.voices[kind])) return;
    if (kind ? await play(kind, prefs) : tone("completed", prefs.volume)) {
      localStorage.setItem(lastPlayed, JSON.stringify([...previous, id].slice(-200)));
    }
  };
  if (navigator.locks) await navigator.locks.request(lastPlayed, run);
  else await run();
}

export function useHubAudioUnlock() {
  useEffect(() => {
    const activate = () => { if (audio?.state !== "running") void unlock(); };
    const receive = ({ origin, data }: MessageEvent) => {
      if (origin !== location.origin || data?.type !== "hub:system-tone" ||
          typeof data.id !== "string" || !(Math.abs(Date.now() - data.at) < 12000)) return;
      void playDelivery("push:" + data.id, data.event === "connection" ? null : keys.includes(data.event) ? data.event : "completed", data.machine, data.project).catch(() => {});
    };
    navigator.serviceWorker?.addEventListener("message", receive);
    window.addEventListener("pointerup", activate);
    window.addEventListener("keydown", activate);
    return () => {
      navigator.serviceWorker?.removeEventListener("message", receive);
      window.removeEventListener("pointerup", activate);
      window.removeEventListener("keydown", activate);
      available = false;
      void audio?.close().catch(() => {});
      audio = undefined;
    };
  }, []);
}

export async function playHubCues(target: string | null, cues: Cue[]) {
  available = true;
  if (!target || !cues.length) return;
  const run = async () => {
    if (target !== focusedHubTarget()) return;
    const prefs = options();
    const { volume, muted } = prefs;
    const previous: string[] = JSON.parse(localStorage.getItem(lastPlayed) || "[]");
    const fresh = cues.filter(cue => !previous.includes(cue.id));
    if (!fresh.length) return;
    const kind = keys.find(key => !muted.includes(key) && fresh.some(c => c.event === key));
    if (kind && volume && !await play(kind, scoped(prefs, JSON.parse(target)[0], fresh.find(c=>c.event===kind)?.project))) return;
    // Consume a burst only after playback or an intentional mute.
    localStorage.setItem(lastPlayed, JSON.stringify([...previous, ...fresh.map(c => c.id)].slice(-200)));
  };
  if (navigator.locks) await navigator.locks.request(lastPlayed, run);
  else await run();
}

export function HubSounds() {
  const [prefs, set] = useState(options);
  const machines=useContext(HubNotificationMachines);
  const [scope,choose]=useState("");
  const [projects,setProjects]=useState<{id:string;machine:string;name:string}[]>([]);
  const list=JSON.stringify(machines?.flatMap(m=>m.projects.map(p=>[m.id,p.projectRoot,m.name+" · "+p.label]))??[]);
  useEffect(()=>{
    let stale=false;
    const rows:string[][]=JSON.parse(list);
    void Promise.all(rows.map(async ([machine,root,name])=>({machine,name,id:"p:"+await projectHash(JSON.stringify([machine,root]))})))
      .then(rows=>{if(!stale)setProjects(rows);}).catch(()=>{});
    return ()=>{stale=true;};
  },[list]);
  const selection=scope ? prefs.overrides?.[scope]??{} : prefs.voices;
  const favorites=prefs.favorites??[];
  const [error, setError] = useState("");
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [project, setProject] = useState<ProjectVoicePack[]>([]);
  const [pack, setPack] = useState<PackInfo>();
  const [busy, setBusy] = useState(false);
  const folder = useRef<HTMLInputElement>(null);
  useEffect(() => {
    void projectVoicePacks().then(setProject).catch(() => {});
    const reload = (event?: StorageEvent) => {
      if (event && event.key !== storage && event.key !== null) return;
      set(options());
      void voicePack().then(setPack).catch(() => {});
    };
    const refresh = () => setVoices(localVoices());
    refresh();
    reload();
    window.speechSynthesis?.addEventListener("voiceschanged", refresh);
    window.addEventListener("storage", reload);
    return () => {
      window.speechSynthesis?.removeEventListener("voiceschanged", refresh);
      window.removeEventListener("storage", reload);
    };
  }, []);
  const update = (change: Partial<Options>) => {
    const next = { ...prefs, ...change };
    try { saveOptions(next); set(next); setError(""); }
    catch { setError("Could not save this browser’s preferences."); }
  };
  const importPack = async (files: File[] | null) => {
    setBusy(true);
    try {
      if (files && (!await unlock() || !audio)) throw Error("Audio unavailable.");
      const next = files ? await readPack(files, audio!) : null;
      const stored = await voicePack(next);
      setPack(stored);
      const selection = { ...prefs.voices };
      for (const kind of keys) {
        if (stored?.counts[kind]) selection[kind] = "pack";
        else if (selection[kind] === "pack") delete selection[kind];
      }
      update({ voices: selection });
    } catch (e) { setError(e instanceof Error ? e.message : "Cannot load the sound pack."); }
    finally { setBusy(false); }
  };
  const preview = async (kind: Kind) => {
    const ok = await unlock();
    setError(ok && await play(kind, scoped(prefs, scope.startsWith("m:")?scope.slice(2):projects.find(p=>p.id===scope)?.machine,scope.startsWith("p:")?scope.slice(2):undefined), true) ? "" : "Cannot play this voice. Choose another voice or check site sound permissions.");
  };
  return <section className="settings-section hub-tones">
    <h3>In-page sound</h3>
    <small>For the conversation in focus. System volume is separate.</small>
    {needsHubTone() && <small>Chrome on Mac also uses this volume for system alerts while Hub is open. Click in Hub after reloading to enable audio.</small>}
    <label>Volume <input type="range" min="0" max="100" step="5" value={prefs.volume}
      onChange={e => update({ volume: Number(e.target.value) })} /> <span>{prefs.volume}%</span></label>
    <details><summary>Import a personal pack</summary>
    <div className="hub-voice-pack">
      <span>{pack?.name || "OpenPeon sound pack"}</span>
      <input hidden type="file" multiple ref={el => { folder.current = el; el?.setAttribute("webkitdirectory", ""); }}
        onChange={e => { const files = Array.from(e.target.files ?? []); e.target.value = ""; if (files.length) void importPack(files); }} />
      <button type="button" disabled={busy} onClick={() => folder.current?.click()}>{busy ? "Loading…" : pack ? "Replace folder" : "Import folder"}</button>
      {pack && <button type="button" disabled={busy} onClick={() => void importPack(null)}>Remove</button>}
    </div>
    </details>
    <small>Choose a random line or a specific phrase for each event. Saved in this browser.</small>
    {!!machines?.length && <label>Voice scope<select value={scope} onChange={e=>choose(e.target.value)}>
      <option value="">All machines</option>
      {machines.map(m=><optgroup key={m.id} label={m.name}><option value={"m:"+m.id}>{m.name} · All projects</option>
        {projects.filter(p=>p.machine===m.id).map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</optgroup>)}
    </select></label>}
    <small>Project voices override machine voices. Volume and event switches apply across scopes. Star a phrase to pin it in its pack.</small>
    {(["approval", "completed", "failed", "stalled"] as const).map(kind => <div key={kind} className="hub-voice-row">
      <label><input type="checkbox" checked={!prefs.muted.includes(kind)}
        onChange={e => update({ muted: e.target.checked ? prefs.muted.filter(k => k !== kind) : [...prefs.muted, kind] })} />{labels[kind]}</label>
      <select aria-label={"Voice for " + labels[kind]} value={selection[kind] ?? ""} disabled={busy}
        onChange={e => {
          update(voiceChange(prefs,scope,kind,e.target.value));
        }}>
        <option value="">{scope?"Inherit voice":"Default tone"}</option>
        {project.map(p => p.clips[kind]?.length ? <optgroup key={p.id} label={p.name}>
          <option value={"project:" + p.id}>{p.name.split(" · ")[0]} · Random ({p.clips[kind]?.length})</option>
          {[...(p.clips[kind]??[])].sort((a,b)=>Number(favorites.includes("project:"+p.id+":"+b.id))-Number(favorites.includes("project:"+p.id+":"+a.id))).map(c => <option key={c.id} value={"project:" + p.id + ":" + c.id}>{favorites.includes("project:"+p.id+":"+c.id)?"★ ":""}{c.label}</option>)}
        </optgroup> : null)}
        {pack?.counts[kind] && <option value="pack">{pack.name} ({pack.counts[kind]})</option>}
        {!!voices.length && <optgroup label="Device voices">
          {voices.map(v => <option key={v.voiceURI} value={"voice:" + v.voiceURI}>{v.name} · {v.lang}</option>)}
        </optgroup>}
        {selection[kind] && !project.some(p => p.clips[kind]?.some(c =>
          selection[kind] === "project:" + p.id || selection[kind] === "project:" + p.id + ":" + c.id)) && !(selection[kind] === "pack" ? pack?.counts[kind] : voices.some(v => "voice:" + v.voiceURI === selection[kind]))
          && <option value={selection[kind]}>Unavailable · using tone</option>}
      </select>
      {/^project:[^:]+:/.test(selection[kind]??"") && <button type="button" className="hub-star" aria-label={"Favorite phrase for "+labels[kind]}
        aria-pressed={favorites.includes(selection[kind]!)} onClick={()=>{
          const value=selection[kind]!;
          update({favorites:toggleFavorite(favorites,value)});
        }}>{favorites.includes(selection[kind]!)?"★":"☆"}</button>}
      <button type="button" aria-label={"Preview " + labels[kind]} disabled={!prefs.volume} onClick={() => void preview(kind)}>Preview</button>
    </div>)}
    {error && <small role="alert">{error}</small>}
  </section>;
}
