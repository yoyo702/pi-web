import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { botDir } from "./bot-store";
import { packageFiles, packageVersion } from "./bot-skill-catalog";
import type { SessionSkills } from "./bot-session-skills";

// Private per-process copy. Only the selected skill tree is plugin content,
// never hooks, settings or commands from the installer or workspace root.
export function stageSkills(snapshot: SessionSkills, engine: "codex" | "claude") {
  const parent = join(botDir(snapshot.botId), "launch");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const root = mkdtempSync(join(parent, "skills-")), skills = join(root, "skills");
  const done = () => rmSync(root, { force: true, recursive: true });
  try {
    // Codex ignores extra roots under a recognized plugin directory.
    if (engine === "claude") {
      mkdirSync(join(root, ".claude-plugin"));
      writeFileSync(join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "tianforge-bot", version: "1.0.0" }));
    }
    mkdirSync(skills);
    for (const skill of snapshot.enabled) {
      if (!/^[a-zA-Z0-9][\w.-]{0,127}$/.test(skill.name)) continue;
      const entry = realpathSync(skill.filePath);
      if (packageVersion(entry) !== skill.version) throw new Error("Skill changed before launch");
      for (const file of packageFiles(entry)) {
        const source = join(dirname(entry), file);
        const target = join(skills, skill.name, file === basename(entry) ? "SKILL.md" : file);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, readFileSync(source), { flag: "wx", mode: statSync(source).mode & 0o111 ? 0o700 : 0o600 });
      }
    }
    return { root, skills, done };
  } catch (error) {
    done();
    throw error;
  }
}
