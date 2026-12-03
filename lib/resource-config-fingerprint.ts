import { statSync } from "fs";
import { dirname, join, resolve } from "path";
import { PI_INSTRUCTION_NAMES } from "./instruction-types";

/**
 * Returns a cheap fingerprint for files and directories whose changes can alter
 * Pi's loaded extensions, prompts, skills, or themes. This lets a long-lived web
 * session notice package installs performed by the plugin UI or another Pi
 * process without polling or rebuilding its AgentSession on every request.
 */
export function getResourceConfigFingerprint(cwd: string, agentDir: string): string {
  const projectDir = join(cwd, ".pi");
  const paths = [
    join(agentDir, "settings.json"),
    join(agentDir, "npm", "package-lock.json"),
    join(agentDir, "git"),
    join(agentDir, "extensions"),
    join(agentDir, "prompts"),
    join(agentDir, "skills"),
    join(projectDir, "settings.json"),
    join(projectDir, "npm", "package-lock.json"),
    join(projectDir, "git"),
    join(projectDir, "extensions"),
    join(projectDir, "prompts"),
    join(projectDir, "skills"),
    ...PI_INSTRUCTION_NAMES.map((name) => join(agentDir, name)),
    join(agentDir, "SYSTEM.md"),
    join(agentDir, "APPEND_SYSTEM.md"),
    join(projectDir, "SYSTEM.md"),
    join(projectDir, "APPEND_SYSTEM.md"),
  ];
  let dir = resolve(cwd);
  while (true) {
    paths.push(...PI_INSTRUCTION_NAMES.map((name) => join(dir, name)));
    paths.push(join(dir, ".agents", "skills"), join(dir, ".agents", "skills", "development-tasks", "SKILL.md"));
    if (dirname(dir) === dir) break;
    dir = dirname(dir);
  }

  return paths.map((path) => {
    try {
      const stat = statSync(path);
      return `${path}\0${stat.mtimeMs}\0${stat.size}\0${stat.ino}`;
    } catch {
      return `${path}\0missing`;
    }
  }).join("\n");
}
