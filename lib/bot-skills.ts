import { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { botDir, botWorkspace, requireBot, recordBotSkill } from "./bot-store";
import { badRequest, conflict } from "./http-error";
import { isPathWithinRoots } from "./path-security";
import { loadBotSkills, packageFiles } from "./bot-skill-catalog";
import { installSkillPackage } from "./skill-install";

const validName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function skillRoot(id: string) {
  const workspace = botWorkspace(id);
  const pi = join(workspace, ".pi"), root = join(pi, "skills");
  for (const dir of [botDir(id), workspace, pi, root]) {
    if ((dir === pi || dir === root) && !lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw badRequest("Expected a local Bot skill directory");
  }
  return root;
}

// The installer writes into an empty project. Only the requested skill and its
// supporting files are copied, never project settings, links or the entire repo.
async function installPackage(pkg: string, cwd: string) {
  await installSkillPackage(pkg, { scope: "project", cwd });
}

type Upload = { path: string; data: string };

function saveResources(root: string, files: Upload[]) {
  if (!Array.isArray(files) || files.length > 256) throw badRequest("Invalid skill package");
  let remaining = 4 * 1024 * 1024;
  for (const item of files) {
    if (typeof item?.path !== "string" || item.path.length > 512 || /[\\:\0]/.test(item.path) ||
        item.path.split("/").some(part => !part || part.startsWith(".") || part.toLowerCase() === "skill.md") ||
        typeof item.data !== "string" || item.data.length > 6_000_000) throw badRequest("Invalid skill package");
    const data = Buffer.from(item.data, "base64");
    remaining -= data.length;
    if (remaining < 0 || data.toString("base64") !== item.data) throw badRequest("Invalid skill package");
    const path = join(root, item.path);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, data, { flag: "wx", mode: 0o600 });
  }
}

export async function addBotSkill(id: string, input: { text?: string; package?: string; resources?: Upload[] }, install = installPackage) {
  requireBot(id);
  const { parseFrontmatter } = await import("@earendil-works/pi-coding-agent");
  let staging: string | undefined;
  try {
    let content = input.text, source: string | undefined, expected: string | undefined;
    if (input.package !== undefined) {
      const pkg = input.package;
      if (input.resources !== undefined || typeof pkg !== "string" || pkg.length > 256 || !/^[\w][\w.-]*\/[\w][\w.-]*@[a-z0-9-]{1,64}$/.test(pkg) || input.text !== undefined)
        throw badRequest("Invalid skill package");
      const requested = pkg.split("@")[1];
      expected = requested;
      const project = realpathSync(mkdtempSync(join(tmpdir(), "bot-skill-")));
      staging = project;
      try { await install(pkg, project); } catch { throw badRequest("Skill installation failed"); }
      const folder = [".agents", ".pi"].map(dir => join(project, dir, "skills", requested))
        .find(dir => lstatSync(dir, { throwIfNoEntry: false }));
      if (!folder) throw badRequest("Skill missing from package");
      source = realpathSync(folder);
      const file = join(source, "SKILL.md");
      if (!isPathWithinRoots(source, new Set([project]))) throw badRequest("Invalid skill package");
      const info = lstatSync(file, { throwIfNoEntry: false });
      if (!info?.isFile() || info.size > 128000) throw badRequest("Invalid skill package");
      content = readFileSync(file, "utf8");
    }
    if (typeof content !== "string" || content.length > 32000 || content.includes("\0")) throw badRequest("Invalid SKILL.md");
    let parsed;
    try { parsed = parseFrontmatter(content); } catch { throw badRequest("Invalid SKILL.md"); }
    const { name, description } = parsed.frontmatter;
    if (typeof name !== "string" || !validName.test(name) || name.length > 64 || (expected && expected !== name) ||
        typeof description !== "string" || !description.trim() || !parsed.body.trim()) throw badRequest("Invalid SKILL.md");

    const { skills } = await loadBotSkills(id);
    const bot = requireBot(id);
    const folder = join(skillRoot(id), name);
    if (skills.some(s => s.name === name) || lstatSync(folder, { throwIfNoEntry: false })) throw conflict("Skill already exists");
    mkdirSync(folder, { mode: 0o700 });
    try {
      if (source) packageFiles(join(source, "SKILL.md"));
      if (source) cpSync(source, folder, { recursive: true, filter(path) {
        const entry = lstatSync(path);
        if (!entry.isDirectory() && !entry.isFile()) throw badRequest("Invalid skill package");
        return true;
      } });
      else writeFileSync(join(folder, "SKILL.md"), content, { mode: 0o600, flag: "wx" });
      if (input.resources !== undefined) {
        saveResources(folder, input.resources);
        packageFiles(join(folder, "SKILL.md"));
      }
      recordBotSkill(bot, name, input.package);
    } catch (error) {
      rmSync(folder, { recursive: true, force: true });
      throw error;
    }
    return name;
  } finally {
    if (staging) rmSync(staging, { recursive: true, force: true });
  }
}
