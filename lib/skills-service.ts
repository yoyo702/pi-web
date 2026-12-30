import { DefaultResourceLoader, getAgentDir, loadSkills } from "@earendil-works/pi-coding-agent";
import type { SkillInfo } from "@/lib/api-types";
import { annotateSkillsWithInstallInfo } from "@/lib/skill-lock";
import { traceOperation } from "./memory-attribution";

export async function loadSkillsWithInstallInfo(cwd: string, includeConflicts = false) {
  return traceOperation("skills.load", () => loadSkillsUntracked(cwd, includeConflicts));
}

async function loadSkillsUntracked(cwd: string, includeConflicts: boolean) {
  const agentDir = getAgentDir();
  const loader = new DefaultResourceLoader({ cwd, agentDir, noExtensions: includeConflicts });
  await loader.reload();
  const { skills, diagnostics } = loader.getSkills();
  // Bot authorization must see every candidate, including the SDK's hidden losers.
  const candidates = [...skills];
  if (includeConflicts) for (const { collision } of diagnostics) {
    if (collision?.resourceType !== "skill") continue;
    const extra = loadSkills({ cwd, agentDir, includeDefaults: false, skillPaths: [collision.loserPath] });
    candidates.push(...extra.skills.filter(s => s.name === collision.name));
  }
  return {
    skills: annotateSkillsWithInstallInfo(candidates as SkillInfo[], { cwd, agentDir }),
    diagnostics,
  };
}
