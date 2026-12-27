// Read only explicitly selected files. Never resolve manifest paths against the
// server, the network or the machine's filesystem.
const categories = { approval: "input.required", completed: "task.complete", failed: "task.error" };
export type VoiceKind = keyof typeof categories | "stalled";
export type PackInfo = { name: string; counts: Partial<Record<VoiceKind, number>> };
type Pack = PackInfo & { clips: Partial<Record<VoiceKind, Blob[]>> };

export async function readPack(files: File[], context: AudioContext): Promise<Pack> {
  const manifest = files.find(f => /^[^/]+\/openpeon\.json$/.test(f.webkitRelativePath));
  if (!manifest || manifest.size > 256 * 1024) throw Error("Choose the folder containing openpeon.json.");
  const data = JSON.parse(await manifest.text());
  const pack: Pack = { name: String(data.display_name || data.name || "Local pack").slice(0, 80), counts: {}, clips: {} };
  const root = manifest.webkitRelativePath.split("/")[0] + "/";
  const byName = new Map(files.map(f => [f.webkitRelativePath, f]));
  let bytes = 0;
  for (const kind of Object.keys(categories) as (keyof typeof categories)[]) {
    const sounds = data.categories?.[categories[kind]]?.sounds;
    if (!Array.isArray(sounds) || !sounds.length) continue;
    const clips: Blob[] = [];
    for (const entry of sounds.slice(0, 20)) {
      const path = entry?.file;
      if (typeof path !== "string" || /[\\:]/.test(path) || path.split("/").some(s => !s || s === ".." || s === ".")) {
        throw Error("Invalid sound path.");
      }
      const file = byName.get(root + path);
      if (!file || file.size > 2_000_000 || (bytes += file.size) > 20_000_000) {
        throw Error("Missing audio or pack too large (2 MB per clip, 20 MB total).");
      }
      const raw = await file.arrayBuffer();
      if (entry.sha256) {
        const digest = await crypto.subtle.digest("SHA-256", raw);
        const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
        if (hex !== String(entry.sha256).toLowerCase()) throw Error("Sound checksum mismatch.");
      }
      const decoded = await context.decodeAudioData(raw);
      if (!decoded.duration || decoded.duration > 10) throw Error("Choose clips up to 10 seconds long.");
      clips.push(file.slice());
    }
    pack.clips[kind] = clips;
    pack.counts[kind] = clips.length;
  }
  if (!bytes) throw Error("No input.required, task.complete or task.error sounds found.");
  return pack;
}

export async function voicePack(change?: Pack | null): Promise<Pack | undefined> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("pi-web-hub-audio", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("packs");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("packs", change === undefined ? "readonly" : "readwrite");
      const store = tx.objectStore("packs");
      if (change === null) store.delete("current");
      else if (change) store.put(change, "current");
      const request = store.get("current");
      tx.oncomplete = () => { db.close(); resolve(request.result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

const last = new Map<VoiceKind, number>();
export async function playClip(kind: VoiceKind, context: AudioContext, volume: number) {
  const clips = (await voicePack())?.clips[kind];
  if (!clips?.length) return false;
  const prior = last.get(kind);
  const index = prior === undefined ? Math.floor(Math.random() * clips.length)
    : (prior + 1 + Math.floor(Math.random() * (clips.length - 1))) % clips.length;
  last.set(kind, index);
  return startClip(await clips[index].arrayBuffer(), context, volume);
}

async function startClip(bytes: ArrayBuffer, context: AudioContext, volume: number) {
  const source = context.createBufferSource();
  source.buffer = await context.decodeAudioData(bytes);
  if (context.state !== "running") return false;
  const gain = context.createGain();
  gain.gain.value = volume / 100;
  source.connect(gain).connect(context.destination);
  source.start();
  return true;
}

type ProjectClip = { id: string; label: string };
export type ProjectVoicePack = { id: string; name: string; clips: Partial<Record<VoiceKind, ProjectClip[]>> };

export async function projectVoicePacks(): Promise<ProjectVoicePack[]> {
  const res = await fetch("/api/hub/voice-packs", { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw Error("Cannot load Hub voices.");
  return res.json();
}

const recent = new Map<string, string>();
export async function playProjectVoice(choice: string, kind: VoiceKind, context: AudioContext, volume: number) {
  const [, packId, fixed] = choice.split(":");
  let id = fixed;
  if (!id) {
    const clips = (await projectVoicePacks()).find(p => p.id === packId)?.clips[kind];
    if (!clips?.length) return false;
    const key = packId + ":" + kind;
    const pool = clips.length > 1 ? clips.filter(c => c.id !== recent.get(key)) : clips;
    id = pool[Math.floor(Math.random() * pool.length)].id;
    recent.set(key, id);
  }
  if (!/^[a-f0-9]{64}$/.test(id)) return false;
  const res = await fetch("/api/hub/voice-packs/" + id, { signal: AbortSignal.timeout(5000) });
  return res.ok && startClip(await res.arrayBuffer(), context, volume);
}
