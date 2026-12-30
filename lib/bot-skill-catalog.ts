import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Bot, BotSkillLink, PortableSkill } from "./bot-types";
import type { SkillInfo } from "./api-types";
import { botsRoot, botWorkspace, incomingAccess, requireBot } from "./bot-store";
import { isPathWithinRoots } from "./path-security";
import { badRequest } from "./http-error";

const digest = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const inside = (path: string, root: string) => isPathWithinRoots(path, new Set([root]));
export type BotSkill = SkillInfo & { skillId: string; version: string };

// Only a SKILL.md directory is a package. A loose Markdown file does not grant
// access to siblings. The same manifest governs versions, copies and tool reads.
export function packageFiles(entry: string) {
  const root = dirname(entry), files: string[] = [];
  let size = 0, count = 0;
  const visit = (relative: string, depth: number) => {
    const path = join(root, relative), stat = lstatSync(path);
    if (++count > 2048 || depth > 20 || stat.isSymbolicLink()) throw badRequest("Invalid skill package");
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) {
        if (name === ".git") continue;
        visit(join(relative, name), depth + 1);
      }
    } else {
      size += stat.size;
      if (!stat.isFile() || stat.nlink > 1 || size > 32 * 1024 * 1024) throw badRequest("Invalid skill package");
      files.push(relative);
    }
  };
  visit(basename(entry) === "SKILL.md" ? "" : basename(entry), 0);
  if (!files.includes(basename(entry))) throw badRequest("Invalid skill package");
  return files;
}

export function libraryFolder(ref: {id:string; version:string}) {
  if (![ref.id,ref.version].every(k=>/^[a-f0-9]{64}$/.test(k))) throw badRequest("Invalid skill link");
  return join(botsRoot(),"library",ref.id,ref.version);
}
export function packageVersion(file: string) {
  const hash = createHash("sha256");
  for (const relative of packageFiles(file)) {
    const path = join(dirname(file), relative);
    const data = readFileSync(path);
    hash.update(JSON.stringify([relative, data.length, lstatSync(path).mode & 0o111])).update(data);
  }
  return hash.digest("hex");
}
export function portableSkill(skill: BotSkill): PortableSkill | undefined {
  const source = skill.skillPackage;
  if (!source || !/^[\w.-]+\/[\w.-]+@[a-z0-9-]+$/.test(source)) return;
  return {id:digest(source,skill.name),source,name:skill.name,version:skill.version};
}
function linkedSkill(link: BotSkillLink): BotSkill {
  const baseDir = libraryFolder(link), filePath = join(baseDir,"SKILL.md");
  const skill: BotSkill = {baseDir,filePath,sourceInfo:{source:"shared"},name:link.name,description:link.description,
    skillPackage:link.source,skillId:link.id,version:link.version,linked:true,disableModelInvocation:false};
  try {
    if (realpathSync(filePath) !== join(realpathSync(botsRoot()),"library",link.id,link.version,"SKILL.md") ||
        packageVersion(filePath)!==link.version) skill.reason="unavailable";
  } catch { skill.reason="unavailable"; }
  return skill;
}

function identify(bot: Bot, skill: SkillInfo): BotSkill {
  const id = bot.id;
  const file = realpathSync(skill.filePath), workspace = realpathSync(botWorkspace(id));
  const local = inside(file, workspace);
  if ((!local && inside(file, realpathSync(botsRoot()))) ||
      local !== inside(skill.filePath, botWorkspace(id))) throw badRequest("Invalid skill source");
  const installed = local && file === join(workspace, ".pi", "skills", skill.name, "SKILL.md")
    ? bot.skillPackages?.find(item => item.name === skill.name) : undefined;
  const skillId = installed?.id ?? digest(local ? id : "shared", skill.name, file, skill.install?.package);
  return { ...skill, workspaceLocal: local, skillId, skillPackage: installed?.source ?? skill.install?.package, version: packageVersion(file) };
}

let service: Promise<typeof import("./skills-service")> | undefined;
export async function loadBotSkills(id: string) {
  const { loadSkillsWithInstallInfo } = await (service ??= import("./skills-service"));
  const { skills: candidates, diagnostics } = await loadSkillsWithInstallInfo(botWorkspace(id), true);
  const bot = requireBot(id);
  const collisions = new Set(diagnostics.flatMap(d => d.collision?.resourceType === "skill" ? [d.collision.name] : []));
  const skills = candidates.map((candidate): BotSkill => {
    let skill;
    try { skill = identify(bot, candidate); }
    catch { return { ...candidate, reason: "unavailable", skillId: "", version: "" }; }
    return skill;
  });
  for (const link of bot.skillLinks ?? []) {
    if (skills.some(s=>s.name===link.name)) collisions.add(link.name);
    skills.push(linkedSkill(link));
  }
  for (const skill of skills) {
    if (skill.reason) continue;
    const binding = bot.skillRefs?.find(ref => ref.name === skill.name);
    if (binding && binding.id !== skill.skillId) skill.reason = "changed";
    else if (!binding && collisions.has(skill.name)) skill.reason = "conflict";
    else if (skill.disableModelInvocation) skill.reason = "disabled";
    else if (bot.skills && !bot.skills.includes(skill.name)) skill.reason = "excluded";
  }
  const enabled = skills.filter(s => !s.reason);
  const missing = (bot.skills ?? []).filter(name => !skills.some(s => s.name === name && s.reason !== "changed"));
  const fingerprint = digest(enabled.map(s => [s.skillId, s.version]).sort());
  return { skills, missing, diagnostics, enabled, fingerprint };
}

/** An incoming task can only keep the version and scope that were reviewed. */
export async function checkIncomingSkills(id:string,chat:string,loaded?:Awaited<ReturnType<typeof loadBotSkills>>) {
  const receipt = incomingAccess(requireBot(id),chat);
  if (!receipt?.owner) return;
  const [target,source] = await Promise.all([loaded ?? loadBotSkills(id),loadBotSkills(receipt.owner)]);
  const allowed = new Map(source.enabled.map(s=>[s.skillId,s.version]));
  if (receipt.selection !== target.fingerprint || target.enabled.some(s=>allowed.get(s.skillId)!==s.version))
    throw badRequest("Delegated skills changed. Review and send a new request.");
  incomingAccess(requireBot(id),chat);
}

export function readSkillResource(skill: BotSkill, resource: string, version?: string) {
  const entry = realpathSync(skill.filePath);
  if (!version || version !== skill.version || !packageFiles(entry).includes(resource) ||
      resource.split("/").some(part => part.startsWith("."))) throw badRequest("Skill resource unavailable");
  const path = join(dirname(entry), resource);
  if (lstatSync(path).size > 128000) throw badRequest("Skill resource too large");
  const data = readFileSync(path);
  if (data.includes(0)) throw badRequest("Expected text resource");
  return data.toString("utf8");
}
