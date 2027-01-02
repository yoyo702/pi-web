import { badRequest, conflict } from "./http-error";
import type { BotMemory } from "./bot-types";

export const memoryKey = (title: string) => title.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
export const oneLine = (s: string) => s.trim().replace(/\s+/g, " ");
export const memorySummary = (note: Pick<BotMemory,"summary"|"body">) =>
  oneLine(note.summary || note.body).slice(0, 200);

// Deliberately conservative. Do not echo a matched value in errors or logs.
const credential = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|\b(?:sk-(?:proj-|ant-)?[\w-]{20,}|gh[pousr]_[\w]{20,}|github_pat_[\w]{20,}|AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]{15,})\b|\bbearer\s+[\w.~/+-]{16,}|\b(?:[\w-]*api[_-]?key|[\w-]*password|[\w-]*access[_-]?token|[\w-]*client[_-]?secret)["']?\s*[:=]\s*["']?[\w+/.=-]{8,}|\b[a-z]+:\/\/[^\s/:]+:[^\s/@]+@/i;
export function validateNote(title: string, body: string, summary = "") {
  if (!title.trim() || typeof summary !== "string" || summary.length > 200 || [title,body,summary].some(s => s.includes("\0")))
    throw badRequest("Invalid memory");
  if ([title,body,summary].some(s => credential.test(s))) throw badRequest("Remove credentials from memory");
}

export function checkTitle(notes: BotMemory[], title: string, id?: string) {
  const original = notes.find(n => n.id === id);
  if (original && memoryKey(original.title) === memoryKey(title)) return;
  if (notes.some(n => n.id !== id && memoryKey(n.title) === memoryKey(title)))
    throw conflict("Memory title already exists. Read the existing entry and update it by id.");
}

export function memoryFull(limit: number) {
  return conflict("This Bot already keeps " + limit + " memories. Nothing saved. Stop if all entries remain valid. Page through all bot_memory list results first. " +
    "Verify against current files and user preferences, merge duplicates by id and delete only obsolete or redundant entries. " +
    "Aim for 10% headroom, never discard valid facts or repurpose unrelated entries. Retry after making space. If a change requires approval, continue your task without repeating the proposal.");
}

export function memoryIndex<T extends BotMemory>(notes: T[], query = "", offset = 0, limit = 20) {
  if (typeof query !== "string" || query.length > 200 || !Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw badRequest("Invalid memory search");
  const needle = memoryKey(query);
  const matches = notes.filter(note => !needle || memoryKey([note.title,note.summary,note.body].join(" ")).includes(needle));
  const memories = matches.slice(offset, offset + limit).map(n => ({
    id:n.id, title:n.title, check:n.checkUnavailable ? "unavailable" : n.check?.state, summary:memorySummary(n), updatedAt:n.updatedAt, ...("scope" in n && {scope:n.scope}),
  }));
  return { memories, total:matches.length, ...(offset + limit < matches.length && {nextOffset:offset + limit}) };
}
