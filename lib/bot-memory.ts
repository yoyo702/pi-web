import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { botDir, botsRoot, deleteMemory, listMemories, requireBot, saveMemory, writePrivate } from "./bot-store";
import { badRequest, conflict } from "./http-error";
import { BOT_LIMITS, type BotMemory } from "./bot-types";

function path(id: string, project?: string) {
  if (!project) return join(botsRoot(), "global-memory.json");
  if (!requireBot(id).grants.some(g => !g.machine && g.projectRoot === project)) throw badRequest("Project no longer granted");
  return join(botsRoot(), "projects", createHash("sha256").update(realpathSync(project)).digest("hex") + ".json");
}
export function sharedNotes(id: string, project?: string): BotMemory[] {
  const file = path(id, project);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
}
export function setNote(id: string, project: string | undefined, key: string, value: string) {
  const title = key.trim(), body = value.trim();
  if (!title || title.length > 100 || body.length > 3000) throw badRequest("Invalid memory title or value");
  const notes = sharedNotes(id, project).filter(n => n.title !== title);
  if (body) notes.unshift({ id: createHash("sha256").update(title).digest("hex").slice(0, 16), title, body, updatedAt: Date.now() });
  if (notes.length > 100) throw badRequest("At most 100 shared memories");
  if (project) mkdirSync(join(botsRoot(), "projects"), { mode: 0o700, recursive: true });
  writePrivate(path(id, project), JSON.stringify(notes));
}
export function memoryLayers(id: string, project?: string) {
  const seen = new Set<string>();
  const scoped = (scope: string, notes: BotMemory[]) => notes.map(n => ({ ...n, scope }));
  return [...scoped("project", project ? sharedNotes(id, project) : []), ...scoped("bot", listMemories(id)), ...scoped("global", sharedNotes(id))]
    .map(n => {
      const effective = !seen.has(n.title);
      seen.add(n.title);
      return { ...n, effective };
    });
}

export function effectiveNotes(id: string, project?: string) {
  return memoryLayers(id, project).filter(n => n.effective).map(({scope,title,body,id,updatedAt}) => ({scope,title,body,id,updatedAt}));
}

export type MemoryProposal = { key: string; session: string; action: "save" | "delete"; id?: string; title: string; body: string; before?: BotMemory };
const proposals = (bot: string) => join(botDir(bot), "memory-review.json");
export function memoryProposals(bot: string): MemoryProposal[] {
  return existsSync(proposals(bot)) ? JSON.parse(readFileSync(proposals(bot),"utf8")) : [];
}
export function proposeMemory(bot: string, session: string, action: MemoryProposal["action"], input: {id?:string; title?:string; body?:string}) {
  const all = memoryProposals(bot);
  const before = input.id ? listMemories(bot).find(n=>n.id===input.id) : undefined;
  const title = (action === "delete" ? before?.title : input.title)?.trim(), body = input.body ?? "";
  if (!title || title.length > BOT_LIMITS.memoryTitle || body.length > BOT_LIMITS.memoryBody ||
      (input.id && !before) || all.length >= 100) throw badRequest("Invalid or full memory review queue");
  const key = randomUUID();
  writePrivate(proposals(bot), JSON.stringify([...all, { key, session, action, id:input.id, title, body, before }]));
  return key;
}
export function reviewMemory(bot: string, key: string, accept: boolean) {
  const all = memoryProposals(bot), item = all.find(p=>p.key===key);
  if (!item) throw conflict("Proposal expired");
  if (accept) {
    const current = listMemories(bot).find(n=>n.id===item.id);
    if (item.id && (!current || current.updatedAt !== item.before?.updatedAt || current.body !== item.before?.body || current.title !== item.before?.title))
      throw conflict("Memory changed since this proposal");
    if (item.action === "delete") deleteMemory(bot,item.id!);
    else saveMemory(bot,{id:item.id,title:item.title,body:item.body});
  }
  writePrivate(proposals(bot),JSON.stringify(all.filter(p=>p.key!==key)));
}
