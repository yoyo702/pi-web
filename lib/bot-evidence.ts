import { evidenceFolder } from "./bot-evidence-files";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { reviewVersion } from "./bot-git-snapshot";
import { botDir, readWorks, requireBot, writePrivate } from "./bot-store";
import { BOT_WORK_ENDED, sameGrant, type BotWork, type BotCheck } from "./bot-types";
import { badRequest, conflict, HttpError } from "./http-error";

export type Proof = { id: string; name: string; size: number; mime: string };
type Review = { finding?: string; retrospective?: string; correction?: "requested" | "steered" | "queued" };
export type Evidence = Review & { at: number; version?: string; checks?: BotCheck[]; skipped?: string[]; files: Proof[] };
export const maxProof = 12 * 1024 * 1024;
const folder = (work: BotWork) => evidenceFolder(botDir(work.botId), work.id);
const manifest = (work: BotWork) => join(folder(work), "history.json");
const history = (work: BotWork): Evidence[] =>
  existsSync(manifest(work)) ? JSON.parse(readFileSync(manifest(work), "utf8")) : [];
function persist(work: BotWork, items: Evidence[]) {
  mkdirSync(folder(work), { recursive: true, mode: 0o700 });
  writePrivate(manifest(work), JSON.stringify(items));
}

export function archivePreviousReview(work: BotWork) {
  try {
    if (work.assessment) recordReview(work, work.assessment.at, { finding: work.assessment.text });
    if (work.retrospective) recordReview(work, work.retrospective.at, { retrospective: work.retrospective.text });
  } catch {
    console.warn("[bots] Could not archive previous review");
  }
}

export function recordReview(work: BotWork, at: number, review: Review) {
  if (work.once || work.takeover || requireBot(work.botId).guest) return;
  const items = history(work);
  const row = items.find(item => item.at === at);
  if (row) Object.assign(row, review);
  else items.unshift({ at, ...review, files: [] });
  items.sort((a, b) => b.at - a.at);
  persist(work, items.filter((item, index) => index < 100 || item.files.length));
}

// On the coordinating machine only. Remote workers cannot choose file paths or transfer arbitrary files.
export function recordChecks(work: BotWork) {
  if (!work.endedAt || !work.checks?.length) return;
  try {
    if (requireBot(work.botId).guest) return;
    const items = history(work);
    if (items.some((row) => row.at === work.endedAt && row.checks)) return;
    items.unshift({
      at: work.endedAt,
      version: work.checksAtState ? reviewVersion(work.checksAtState, work.endedAt) : undefined,
      checks: work.checks,
      skipped: work.skippedChecks,
      files: [],
    });
    persist(
      work,
      items.filter((r, i) => i < 100 || r.files.length),
    );
  } catch {
    console.warn("[bots] Could not archive check output");
  }
}

export function evidenceWork(id: string, task: string) {
  const bot = requireBot(id),
    work = readWorks(id).find((w) => w.id === task);
  if (bot.guest || !work || work.once || work.takeover || (!work.workspace && !bot.grants.some((g) => sameGrant(g, work))))
    throw new HttpError(403, "Verification history unavailable");
  return work;
}
export function evidenceList(work: BotWork) {
  return history(evidenceWork(work.botId, work.id));
}
export function evidenceFile(work: BotWork, id: string) {
  const entry = evidenceList(work)
    .flatMap((r) => r.files)
    .find((f) => f.id === id);
  if (!entry || !/^[a-f0-9-]{36}$/.test(entry.id)) throw badRequest("Unknown attachment");
  return { entry, bytes: readFileSync(join(folder(work), entry.id)) };
}

function media(data: Buffer, name: string) {
  const header = data.subarray(0, 12).toString("hex");
  if (header.startsWith("89504e470d0a1a0a")) return "image/png";
  if (header.startsWith("ffd8ff")) return "image/jpeg";
  if (header.startsWith("52494646") && header.endsWith("57454250")) return "image/webp";
  if (header.slice(8, 16) === "66747970") return "video/mp4";
  if (header.startsWith("1a45dfa3")) return "video/webm";
  if (/\.(log|txt|json)$/i.test(name) && !data.includes(0) && !data.toString().includes("\uFFFD")) return "text/plain";
  throw badRequest("Unknown file type");
}
export function attachEvidence(work: BotWork, version: string, name: string, data: Buffer) {
  const fresh = evidenceWork(work.botId, work.id);
  if (
    !BOT_WORK_ENDED.has(fresh.status) ||
    !work.endedAt ||
    work.endedAt !== fresh.endedAt ||
    fresh.delivery ||
    !fresh.worktree ||
    !/^[a-f0-9]{64}$/.test(version)
  )
    throw conflict("Review changed");
  if (!data.length || data.length > maxProof || !name || /[\\/\x00-\x1f]/.test(name) || name.length > 180)
    throw badRequest("Invalid attachment");
  const items = history(work),
    files = items.flatMap((r) => r.files);
  if (files.length >= 50 || files.reduce((n, f) => n + f.size, data.length) > 64 * 1024 * 1024)
    throw badRequest("Attachment quota reached");
  const proof = { id: randomUUID(), name, size: data.length, mime: media(data, name) };
  let row = items.find((r) => r.at === work.endedAt && r.version === version);
  if (!row) {
    row = { at: work.endedAt, version, files: [] };
    items.unshift(row);
  }
  row.files.push(proof);
  mkdirSync(folder(work), { recursive: true, mode: 0o700 });
  const path = join(folder(work), proof.id);
  writeFileSync(path, data, { flag: "wx", mode: 0o600 });
  try {
    persist(work, items);
  } catch (e) {
    unlinkSync(path);
    throw e;
  }
  return items;
}
