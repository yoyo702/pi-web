import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { inboxFile as path, readHandoffs, requireBot, writePrivate } from "./bot-store";
import { badRequest, conflict, HttpError } from "./http-error";

export interface Receipt { id: string; peer?: string; text: string; status: "failed" | "pending" | "started" | "declined" | "replied"; job?: string; pendingResult?: string; reply?: string }
export interface Channel { digest: string; generation: string; receipts: Receipt[] }
function load(bot: string, hub = false): Channel {
  const file = path(bot, hub);
  if (!existsSync(file)) return { digest: "", generation: "", receipts: [] };
  const data: Channel = JSON.parse(readFileSync(file, "utf8"));
  // A restart can occur after the handoff was saved but before its id was copied back.
  const missing = data.receipts.filter(r => r.status === "started" && !r.job);
  if (missing.length) {
    const jobs = readHandoffs(bot);
    for (const row of missing) row.job = jobs.find(h => h.from.cwd === "webhook/" + data.generation + "/" + row.id)?.id;
  }
  const started = data.receipts.filter(r=>r.status==="started" && r.job && !r.pendingResult);
  if (started.length) {
    const jobs = readHandoffs(bot);
    for (const r of started) {
      const job = jobs.find(h=>h.id===r.job && h.from.cwd==="webhook/"+data.generation+"/"+r.id);
      if (!job || job.status==="failed") r.status="failed";
    }
  }
  return data;
}
/** Recheck after the engine opened, before the first prompt can leave the inbox. */
export function currentRequest(bot:string,source:string) {
  const [,generation,id] = source.split("/");
  return [false,true].some(hub=>{
    const data=load(bot,hub);
    return data.digest && data.generation===generation && data.receipts.some(r=>r.id===id && r.status==="started");
  });
}
const save = (bot: string, data: Channel, hub = false) => writePrivate(path(bot, hub), JSON.stringify(data));
const digest = (value: string) => createHash("sha256").update(value).digest();

export function rotateHook(bot: string, enable: boolean) {
  requireBot(bot);
  const key = enable ? randomBytes(32).toString("base64url") : "";
  save(bot, { digest: key && digest(key).toString("hex"), generation: randomBytes(12).toString("hex"), receipts: [] });
  return key;
}
export function enableHubInbox(bot: string, enable: boolean) {
  requireBot(bot);
  save(bot, { digest: enable ? "hub" : "", generation: randomBytes(12).toString("hex"), receipts: [] }, true);
}
export function inbox(bot: string, hub = false) {
  const { digest, generation, receipts } = load(bot, hub);
  return { enabled: !!digest, generation, receipts };
}
export function receive(bot: string, key: string, id: string, text?: string) {
  const data = load(bot);
  if (!data.digest || !key || !timingSafeEqual(digest(key), Buffer.from(data.digest, "hex"))) throw new HttpError(401, "Invalid webhook key");
  if (!/^[a-z0-9_-]{1,100}$/i.test(id)) throw badRequest("Invalid message id");
  requireBot(bot);
  const old = data.receipts.find(r => r.id === id);
  if (old) {
    if (text !== undefined && old.text !== text) throw conflict("Message id already used");
    return { id, status: old.status, reply: old.reply };
  }
  if (typeof text !== "string" || !text.trim() || text.length > 4000) throw badRequest("Expected 1–4000 characters");
  if (data.receipts.length >= 200) throw conflict("Inbox full. Ask the owner to rotate the endpoint");
  data.receipts.unshift({ id, text, status: "pending" });
  save(bot, data);
  return { id, status: "pending" };
}
// The Hub supplies the caller identity. Never let the sender pick another machine's receipt.
export async function receiveHub(bot: string, grant: string, peer: {id: string; name: string}, key: string, action: string, text?: string) {
  const data = load(bot, true);
  if (!data.digest) throw conflict("Hub inbox disabled");
  const id = digest(JSON.stringify([grant, peer.id, key])).toString("hex");
  const row = data.receipts.find(r => r.id === id);
  if (!row) {
    if (action !== "start" || !text?.trim() || text.length > 4000 || data.receipts.length >= 200) throw conflict("Receipt missing or inbox full");
    data.receipts.unshift({ id, peer: peer.name, text, status: "pending" });
    save(bot, data, true);
    return { status: "pending" };
  }
  if (action === "start" && text !== row.text) throw conflict("Message id already used");
  const job = row.job && readHandoffs(bot).find(h => h.id === row.job);
  if (action === "cancel" && row.status !== "replied") {
    row.status = "declined";
    delete row.pendingResult;
    save(bot, data, true);
    if (job && job.status === "running") {
      const { cancelDelegation } = await import("./bot-delegation");
      await cancelDelegation(job);
    }
  }
  if (row.status === "started" && !row.pendingResult && (!job || job.status === "failed")) return { status: "failed" };
  return { status: row.status, reply: row.reply };
}

export async function decide(bot: string, generation: string, id: string, action: string, hub = false) {
  const data = load(bot, hub), item = data.receipts.find(r => r.id === id);
  if (!item || data.generation !== generation || !data.digest) throw conflict("Refresh the inbox");
  if (action === "release") {
    const job = readHandoffs(bot).find(h => h.id === item.job);
    const result = item.pendingResult ?? (job?.status === "done" && job.from.cwd === "webhook/" + generation + "/" + id ? job.result : undefined);
    if (!result || item.status !== "started") throw conflict("No completed result");
    item.status = "replied"; item.reply = result;
  } else if (action === "decline" && item.status !== "replied") item.status = "declined";
  else if (action === "accept" && item.status === "pending") {
    const { handToBot } = await import("./bots");
    const fresh = load(bot, hub);
    const receipt = fresh.receipts.find(r => r.id === id);
    if (fresh.generation !== generation || receipt?.status !== "pending") throw conflict("Already handled");
    receipt.status = "started";
    save(bot, fresh, hub);
    const source = "webhook/" + generation + "/" + id;
    try {
      await handToBot(bot, item.text, { cwd: source, title: receipt.peer ? "Hub · " + receipt.peer : "Webhook", sessionId: "", engine: "pi" });
    } finally {
      const current = load(bot, hub);
      const row = current.receipts.find(r => r.id === id);
      if (current.generation === generation && row) {
        row.job = readHandoffs(bot).find(h => h.from.cwd === source)?.id;
        if (!row.job && row.status === "started") row.status = "failed";
        save(bot, current, hub);
      }
    }
    return;
  } else throw conflict("Already handled");
  delete item.pendingResult;
  save(bot, data, hub);
}
