import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { allBots, allowRemoteSkill, requireBot, setSkillLinks } from "./bot-store";
import { libraryFolder, loadBotSkills, packageFiles, packageVersion, portableSkill, type BotSkill } from "./bot-skill-catalog";
import { badRequest, conflict } from "./http-error";
import type { BotSkillLink, PortableSkill } from "./bot-types";

function snapshot(skill: BotSkill, ref: BotSkillLink) {
  const target = libraryFolder(ref);
  if (!existsSync(target)) {
    mkdirSync(dirname(target),{recursive:true,mode:0o700});
    const temp = mkdtempSync(join(dirname(target),".pending-"));
    try {
      for (const name of packageFiles(skill.filePath)) {
        const from = join(dirname(skill.filePath),name), to = join(temp,name);
        mkdirSync(dirname(to),{recursive:true,mode:0o700});
        writeFileSync(to,readFileSync(from),{mode:0o600 | (statSync(from).mode & 0o111),flag:"wx"});
      }
      if (packageVersion(join(temp,"SKILL.md"))!==ref.version) throw conflict("Package changed during sharing");
      renameSync(temp,target);
    } finally { rmSync(temp,{force:true,recursive:true}); }
  }
  if (packageVersion(join(target,"SKILL.md"))!==ref.version) throw conflict("Invalid shared version");
}

export function linkCount(id:string, version:string) {
  return allBots().filter(bot=>bot.skillLinks?.some(link=>link.id===id && (link.version===version || link.previous?.version===version))).length;
}

export async function shareSkill(id:string, target:string, key:string, version:string) {
  if (id===target || requireBot(target).guest) throw badRequest("Choose a local Bot");
  const [source, dest] = await Promise.all([loadBotSkills(id),loadBotSkills(target)]);
  const skill = source.enabled.find(s=>s.workspaceLocal && s.skillId===key && s.version===version);
  if (!skill || !skill.filePath.endsWith("/SKILL.md")) throw conflict("Refresh the source");
  const bot = requireBot(target), links = bot.skillLinks ?? [];
  if (dest.skills.some(s=>s.name===skill.name && (!s.linked || s.skillId!==key))) throw conflict("Skill already exists");
  const prior = links.find(s=>s.id===key);
  if (prior?.version===version) return;
  const link: BotSkillLink = {id:key,name:skill.name,description:skill.description,source:skill.skillPackage,version,
    previous:prior ? {...prior,previous:undefined} as BotSkillLink : undefined};
  snapshot(skill,link);
  setSkillLinks(bot,[...links.filter(s=>s.id!==key),link],{name:link.name,id:key});
}

export function changeLink(id:string,key:string,version:string,action:"rollback"|"unlink"|"uninstall") {
  const bot = requireBot(id), links = bot.skillLinks ?? [], ref=links.find(l=>l.id===key && l.version===version);
  if (!ref) throw conflict("Reference changed");
  const rest = links.filter(l=>l!==ref);
  if (action==="rollback") {
    if (!ref.previous || packageVersion(join(libraryFolder(ref.previous),"SKILL.md"))!==ref.previous.version) throw conflict("Previous package unavailable");
    setSkillLinks(bot,[...rest,ref.previous]);
    return;
  }
  if (action==="uninstall" && linkCount(key,version)!==1) throw conflict("Package is still in use");
  setSkillLinks(bot,rest,undefined,ref.name);
  if (action==="uninstall") {
    for (const item of [ref,ref.previous]) if (item && !linkCount(item.id,item.version)) {
      const folder = libraryFolder(item);
      if (existsSync(folder)) renameSync(folder,folder+".archived-"+Date.now());
    }
  }
}

export async function setRemoteSkill(id:string, machine:string, key:string, version:string, allow:boolean) {
  const bot = requireBot(id);
  const skill = (await loadBotSkills(id)).enabled.find(s=>s.skillId===key && s.version===version);
  if (allow && (!skill || !portableSkill(skill))) throw conflict("Install the matching package first");
  allowRemoteSkill(bot,machine,key,version,allow);
}

export async function incomingSkills(machine:string, project:string, refs:PortableSkill[]) {
  const enabled:BotSkill[] = [];
  if (!refs.length) return enabled;
  for (const bot of allBots()) {
    if (bot.guest || bot.paused || !bot.remoteSkills?.some(r=>r.machine===machine) ||
        !bot.grants.some(g=>!g.machine && g.projectRoot===project)) continue;
    const snapshot = await loadBotSkills(bot.id);
    const latest = requireBot(bot.id);
    if (latest.revision!==bot.revision) continue;
    for (const skill of snapshot.enabled) {
      if (!latest.remoteSkills?.some(r=>r.machine===machine && r.id===skill.skillId && r.version===skill.version)) continue;
      const local = portableSkill(skill);
      if (local && refs.some(r=>r.id===local.id && r.source===local.source && r.name===local.name && r.version===local.version)
        && !enabled.some(s=>s.name===skill.name)) enabled.push(skill);
    }
  }
  return enabled;
}
