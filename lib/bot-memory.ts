import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { memoryReviewFile as proposals, pendingMemories as memoryProposals, memoryCheckVersion, recordMemoryCheck, restoreMemoryCheck, botDir, botsRoot, incomingAccess, deleteMemory, listMemories, readWorks, requireBot, saveMemory, writePrivate } from "./bot-store";
import { badRequest, conflict } from "./http-error";
import { skillRoot } from "./bot-skills";
import { loadBotSkills, packageVersion } from "./bot-skill-catalog";
import { checkTitle, memoryFull, memoryKey, oneLine, validateNote } from "./bot-memory-policy";
import { BOT_LIMITS, usableMemory, memoryProject, sameGrant, type MemorySource, type BotMemory } from "./bot-types";

function projectIdentity(id: string, project: string) {
  const grant = requireBot(id).grants.find(g => memoryProject(g) === project);
  if (!grant) throw badRequest("Project no longer granted");
  return grant.machine ? project : realpathSync(project);
}
function path(id: string, project?: string) {
  if (!project) return join(botsRoot(), "global-memory.json");
  return join(botsRoot(), "projects", createHash("sha256").update(projectIdentity(id,project)).digest("hex") + ".json");
}
export function sharedNotes(id: string, project?: string): BotMemory[] {
  const file = path(id, project);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
}
export function setNote(id: string, project: string | undefined, key: string, value: string, meta: Pick<BotMemory,"source"|"summary"|"createdAt"|"check"> = {}, expected?: number | null) {
  const title = key.trim(), body = value.trim();
  if (!title || title.length > 100 || body.length > 3000) throw badRequest("Invalid memory title or value");
  const all = sharedNotes(id, project);
  const before = all.find(n => n.title === title);
  if (expected !== undefined && (before?.updatedAt ?? null) !== expected) throw conflict("Memory changed");
  const notes = all.filter(n => n.title !== title);
  if (body) {
    validateNote(title,body,meta.summary);
    checkTitle(all,title,before?.id);
    notes.unshift({ id: createHash("sha256").update(title).digest("hex").slice(0, 16), title, body,
      updatedAt: Math.max(Date.now(),(before?.updatedAt ?? 0)+1), createdAt:before?.createdAt ?? before?.updatedAt ?? meta.createdAt ?? Date.now(),
      source:meta.source, summary:meta.summary, check:meta.check });
  }
  if (notes.length > 100) throw badRequest("At most 100 shared memories");
  if (project) mkdirSync(join(botsRoot(), "projects"), { mode: 0o700, recursive: true });
  writePrivate(path(id, project), JSON.stringify(notes));
}
export function memoryLayers(id: string, project?: string) {
  const seen = new Set<string>();
  const scoped = (scope: string, notes: BotMemory[]) => notes.map(n => ({ ...n, scope }));
  return [...scoped("project", project ? sharedNotes(id, project) : []), ...scoped("bot", listMemories(id)), ...scoped("global", sharedNotes(id))]
    .map(n => {
      const effective = usableMemory(n) && !seen.has(memoryKey(n.title));
      seen.add(memoryKey(n.title));
      return { ...n, effective };
    });
}

export function effectiveNotes(id: string, project?: string) {
  return memoryLayers(id, project).filter(n => n.effective).map(({scope,title,body,id,updatedAt,summary}) => ({scope,title,body,id,updatedAt,summary}));
}

export type MemoryProposal = MemorySource & {
  waitingForSpace?: boolean;
  check?: BotMemory["check"]; project?: string; root?: string; summary?: string; skill?:string; version?:string; key: string; action: "save" | "delete"; id?: string; title: string; body: string; before?: BotMemory };
export { memoryProposals };
// Recompute on every review/reconnect. Never persist a capacity decision or apply automatically.
export function reviewQueue(bot:string): MemoryProposal[] {
  const full = new Map<string,boolean>();
  return memoryProposals(bot).map(item=>{
    if (item.skill || item.before || item.action!=="save") return item;
    const scope = item.project ?? "";
    if (!full.has(scope)) {
      try {
        full.set(scope,(scope ? sharedNotes(bot,scope) : listMemories(bot)).length >= BOT_LIMITS.memories);
      } catch { return item; } // A revoked scope may still be declined.
    }
    return full.get(scope) ? {...item, waitingForSpace:true} : item;
  });
}
type Input = Partial<Pick<MemoryProposal,"id"|"title"|"body"|"summary"|"workId"|"engine"|"project"|"check">>;
function prepare(bot: string, session: string, action: MemoryProposal["action"], input: Input, queue=false): MemoryProposal {
  const { project, engine, workId, id } = input;
  const notes = project ? sharedNotes(bot,project) : listMemories(bot);
  const before = id ? notes.find(n=>n.id===id) : undefined;
  if (id && !before) throw conflict("Memory changed");
  const title = oneLine((action === "delete" ? before?.title : input.title) ?? "");
  const body = (input.body ?? "").trim();
  const summary = input.summary === undefined ? before?.summary : oneLine(input.summary);
  if (!title || title.length > (project ? 100 : BOT_LIMITS.memoryTitle) ||
      body.length > (project ? 3000 : BOT_LIMITS.memoryBody) || (project && before && title !== before.title))
    throw badRequest("Invalid memory");
  if (action === "save") {
    if (project && !body) throw badRequest("Project memory needs text");
    validateNote(title,body,summary);
    checkTitle(notes,title,id);
    if (!queue && !before && notes.length >= BOT_LIMITS.memories) throw memoryFull(BOT_LIMITS.memories);
  }
  return {key:randomUUID(), session, engine, workId, project, root:project ? projectIdentity(bot,project) : undefined, check:input.check,
    action, id, title, body, summary, before};
}

export function proposeMemory(bot: string, session: string, action: MemoryProposal["action"], input: Input) {
  const item = prepare(bot,session,action,input,true);
  const all = memoryProposals(bot);
  const duplicate = all.find(p => !p.skill && p.session === session && p.action === action && p.project === item.project &&
    p.id === item.id && p.title === item.title && p.body === item.body && p.summary === item.summary &&
    p.workId === item.workId && p.check?.state === item.check?.state && p.check?.evidence === item.check?.evidence && p.before?.updatedAt === item.before?.updatedAt &&
    JSON.stringify(p.before?.check)===JSON.stringify(item.before?.check));
  if (duplicate) return duplicate.key;
  if (all.length >= 100) throw badRequest("Memory review queue full");
  writePrivate(proposals(bot), JSON.stringify([...all,item]));
  return item.key;
}

type Revision = MemoryProposal & { after?:BotMemory; at:number; applied?:string };
const journal=(id:string)=>join(botDir(id),"revisions.json");
export function revisions(id:string):Revision[] {
  return existsSync(journal(id)) ? JSON.parse(readFileSync(journal(id),"utf8")) : [];
}

/** Return labels only. Review bodies are fetched only on the settings page. */
export function memoryChanges(bot:string) {
  try {
    const pending = memoryProposals(bot).filter(n=>!n.skill);
    const applied = revisions(bot).filter(n=>!n.skill);
    const works = [...pending,...applied].some(n=>n.workId) ? readWorks(bot) : [];
    const label = (n:MemoryProposal) => ({
      key:n.key, session:works.find(w=>w.id===n.workId)?.chatId ?? n.session, title:n.title, action:n.action,
    });
    return [...pending.map(n=>({...label(n),pending:true})),...applied.map(n=>({...label(n),pending:false,at:n.at}))];
  } catch { return []; }
}

function privateSkill(bot:string,name:string) {
  if(!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw badRequest("Invalid skill");
  const dir=join(skillRoot(bot),name),file=join(dir,"SKILL.md");
  if(!lstatSync(dir).isDirectory() || !lstatSync(file).isFile() || lstatSync(file).nlink!==1 || lstatSync(file).size>64000)
    throw conflict("Private skill required");
  return {file,version:packageVersion(file),text:readFileSync(file,"utf8")};
}

/** Only the instructions can change. Metadata, package resources and shared copies are untouched. */
export function proposeSkill(bot:string,session:string,name:string,version:string,instructions:string) {
  const all=memoryProposals(bot);
  const current=privateSkill(bot,name);
  const header=/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(current.text)?.[0];
  if(!session || current.version!==version || !header || !instructions.trim() || instructions.includes("\0") || all.length>=100)
    throw conflict("Refresh this skill");
  const body=header.trimEnd()+"\n"+instructions.trim()+"\n";
  if(Buffer.byteLength(body)>64000 || body===current.text)throw badRequest("Invalid skill update");
  const key=randomUUID();
  const before={id:name,title:name,body:current.text,updatedAt:Date.now()};
  writePrivate(proposals(bot),JSON.stringify([...all,{skill:name,key,session,version,action:"save",title:name,body,before}]));
  return key;
}

function matches(current?:BotMemory,expected?:BotMemory) {
  return !!current && !!expected && current.updatedAt===expected.updatedAt && current.body===expected.body && current.title===expected.title && current.summary===expected.summary;
}
function applyNote(bot: string, item: MemoryProposal): BotMemory | undefined {
  const {project, title, id, summary, body, session, engine, workId} = item;
  const notes = project ? sharedNotes(bot,project) : listMemories(bot);
  const current = notes.find(n => n.id === id);
  if (!id && item.action==="save" && notes.length>=BOT_LIMITS.memories) throw memoryFull(BOT_LIMITS.memories);
  if (current && item.before && memoryCheckVersion(current)!==memoryCheckVersion(item.before))
    throw conflict("Memory changed since this proposal");
  if (id && !matches(current,item.before)) throw conflict("Memory changed since this proposal");
  const source = {session,engine,workId};
  if (project) {
    if (projectIdentity(bot,project) !== item.root) throw conflict("Project changed");
    checkTitle(notes,title,id);
    setNote(bot,project,title,item.action === "delete" ? "" : body,{source:item.check ? current?.source : source,summary,check:item.check});
    return sharedNotes(bot,project).find(n => n.title === title);
  }
  if (item.action === "delete") { deleteMemory(bot,id!); return; }
  if (item.check && current && item.before) {
    const check=recordMemoryCheck(bot,current.id,memoryCheckVersion(item.before),item.check);
    return {...current,check};
  }
  return saveMemory(bot,{id,title,body,summary,source});
}

/** Direct owner chat writes use the same compare-and-undo journal as approved proposals. */
export function writeAgentNote(bot: string, session: string, action: MemoryProposal["action"], input: Input) {
  const item = prepare(bot,session,action,input);
  if (item.project) throw conflict("Review project changes first");
  const log = revisions(bot);
  const after = applyNote(bot,item);
  writePrivate(journal(bot), JSON.stringify([{...item,at:Date.now(),after},...log].slice(0,50)));
  return { ...(after ? {saved:after.id} : {deleted:item.id}), undo:item.key };
}

export async function reviewMemory(bot: string, key: string, accept: boolean) {
  const pending=memoryProposals(bot).find(p=>p.key===key);
  if(accept && pending?.skill) {
    const {enabled}=await loadBotSkills(bot);
    if (!enabled.some(s=>s.workspaceLocal && s.name===pending.skill && s.version===pending.version &&
        realpathSync(s.filePath)===realpathSync(privateSkill(bot,pending.skill!).file)))
      throw conflict("Skill changed or no longer enabled");
  }
  // Re-read under the synchronous save after the asynchronous catalogue lookup.
  const all=memoryProposals(bot),item=all.find(p=>p.key===key);
  if(!item)throw conflict("Proposal expired");
  if(accept){
    if (!item.skill && (requireBot(bot).disabledTools?.includes("bot_memory") ||
      (item.project && requireBot(bot).disabledTools?.includes("bot_notes")))) throw conflict("Memory permission changed");
    if (!item.skill) {
      const work = item.workId ? readWorks(bot).find(w=>w.id===item.workId) : undefined;
      if (item.workId && (!work || work.takeover || work.sessionId!==item.session || work.adopted || work.once ||
          (!work.workspace && !requireBot(bot).grants.some(g=>sameGrant(g,work) && (work.access !== "write" || g.access === "write"))) ||
          (item.project && item.project!==memoryProject(work)))) throw conflict("Task permissions changed");
      incomingAccess(requireBot(bot),work?.chatId ?? item.session);
    }
    const log=revisions(bot);
    const revision:Revision={...item,at:Date.now()};
    if(item.skill){
      const current=privateSkill(bot,item.skill);
      if(current.version!==item.version || current.text!==item.before?.body)throw conflict("Skill changed since this proposal");
      writePrivate(current.file,item.body);
      revision.applied=packageVersion(current.file);
    }else{
      revision.after = applyNote(bot,item);
    }
    writePrivate(journal(bot),JSON.stringify([revision,...log].slice(0,50)));
  }
  writePrivate(proposals(bot),JSON.stringify(all.filter(p=>p.key!==key)));
}

export function undoRevision(bot:string,key:string) {
  const log=revisions(bot),item=log.find(r=>r.key===key);
  if(!item)throw conflict("Revision expired");
  if(item.skill){
    const current=privateSkill(bot,item.skill);
    if(!item.before || current.version!==item.applied || current.text!==item.body)throw conflict("Skill changed");
    writePrivate(current.file,item.before.body);
  }else{
    const notes = item.project ? sharedNotes(bot,item.project) : listMemories(bot);
    const current=notes.find(n=>n.id===(item.after?.id??item.id));
    if(item.after?!matches(current,item.after):!!current)throw conflict("Memory changed");
    if (item.project) {
      if (projectIdentity(bot,item.project) !== item.root) throw conflict("Project changed");
      setNote(bot,item.project,item.title,item.before?.body ?? "",item.before);
    } else if (item.check && item.after) {
      restoreMemoryCheck(bot,item.after,item.before?.check);
    } else if(item.before) {
      if (item.before.check && notes.some(n=>n.checkUnavailable)) throw conflict("Verification history unavailable");
      const restored=saveMemory(bot,{...item.before,id:item.after?.id,summary:item.before.summary ?? ""});
      if (item.before.check) restoreMemoryCheck(bot,restored,item.before.check);
    }
    else if(item.after)deleteMemory(bot,item.after.id);
  }
  writePrivate(journal(bot),JSON.stringify(log.filter(r=>r.key!==key)));
}
