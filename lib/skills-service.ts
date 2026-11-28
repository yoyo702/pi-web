import { DefaultResourceLoader, getAgentDir } from "@earendil-works/pi-coding-agent";
import type { SkillInfo } from "@/lib/api-types";
import { annotateSkillsWithInstallInfo } from "@/lib/skill-lock";
import { traceOperation } from "./memory-attribution";

export async function loadSkillsWithInstallInfo(cwd: string) {
  return traceOperation("skills.load", () => loadSkillsUntracked(cwd));
}

async function loadSkillsUntracked(cwd: string) {
  const agentDir = getAgentDir();
  const loader = new DefaultResourceLoader({ cwd, agentDir });
  await loader.reload();
  const { skills, diagnostics } = loader.getSkills();
  return {
    skills: annotateSkillsWithInstallInfo(skills as SkillInfo[], { cwd, agentDir }),
    diagnostics,
  };
}
