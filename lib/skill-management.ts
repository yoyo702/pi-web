import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync, renameSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import type { SkillInfo } from "@/lib/api-types";
import { isExistingPathWithinRoots } from "./path-security";

export function skillManagement(skill: SkillInfo, roots: Set<string>, agentDir: string, home = homedir()) {
  const file = resolve(skill.filePath);
  const folder = dirname(file);
  const entry = basename(file) === "SKILL.md" ? folder : file;
  const root = dirname(entry);
  const global = root === join(agentDir, "skills") || root === join(home, ".agents", "skills");
  const project = !global && basename(root) === "skills" && [".agents", ".pi"].includes(basename(dirname(root)))
    && isExistingPathWithinRoots(root, roots);
  const installed = (global || project) && skill.sourceInfo?.origin !== "package";
  const info = lstatSync(entry);
  const link = info.isSymbolicLink();
  const target = realpathSync(file);
  const stat = statSync(target);
  const trusted = new Set([agentDir, join(home, ".agents", "skills")]);
  // A user-installed directory link may point at a separate skill repository.
  // Never grant its parent directory general file access.
  const linkedSkill = global && link && entry === folder && !lstatSync(file).isSymbolicLink();
  const canToggle = stat.isFile() && stat.nlink === 1 && (basename(file) === "SKILL.md" || installed)
    && basename(target) === basename(file)
    && (linkedSkill || isExistingPathWithinRoots(target, trusted) || isExistingPathWithinRoots(target, roots));
  if (!installed || !file.endsWith(".md") || basename(entry).startsWith(".")) return { canToggle };
  const version = createHash("sha256").update(JSON.stringify([
    file, target, info.dev, info.ino, info.ctimeMs, stat.ino, stat.ctimeMs, skill.name,
  ])).digest("hex");
  return { canToggle, removal: { path: entry, link, version } };
}

// Pi ignores dot entries during discovery. Rename on the same filesystem so
// deletion is reversible, atomic, and never follows a directory symlink.
export function archiveSkill(entry: string) {
  const backup = join(dirname(entry), ".pi-web-removed-" + randomUUID());
  renameSync(entry, backup);
  return backup;
}

export function toggleSkillContent(content: string, disabled: boolean): string {
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const key = "disable-model-invocation";
  const header = /^(---\r?\n)([\s\S]*?)(^---[ \t]*\r?$)/m.exec(content);
  if (!header || header.index !== 0) return disabled ? ["---", key + ": true", "---", content].join(newline) : content;
  const lines = header[2].replace(/^disable-model-invocation[ \t]*:.*\r?\n/gm, "");
  return header[1] + (disabled ? key + ": true" + newline : "") + lines + content.slice(header[1].length + header[2].length);
}
