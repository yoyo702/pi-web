import { readFileSync } from "node:fs";
import { requireBot } from "./bot-store";
import { badRequest } from "./http-error";
import { loadBotSkills, readSkillResource } from "./bot-skill-catalog";
export { availableMcp, callMcp } from "./bot-mcp";

export async function skillText(id: string, name?: string, resource?: string, version?: string) {
  const { enabled } = await loadBotSkills(id);
  if (requireBot(id).disabledTools?.includes("bot_skill")) throw badRequest("Skill tool disabled");
  if (!name && resource === undefined) return enabled.map(({name, description, version}) => ({name, description, version}));
  const skill = enabled.find(s => s.name === name);
  if (!skill || (version !== undefined && version !== skill.version)) throw badRequest("Skill unavailable or version changed");
  if (resource !== undefined) return readSkillResource(skill, resource, version);
  return readFileSync(skill.filePath, "utf8").slice(0, 32000);
}
