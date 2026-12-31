import { createHash, randomUUID } from "node:crypto";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { loadBotSkills, packageFiles } from "./bot-skill-catalog";
import { readdirSync, readFileSync, mkdirSync, lstatSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { botWorkspace, botView, createBot, listBots, requireBot, type BotInput } from "./bot-store";
import { botChats } from "./bot-chats";
import { readProjectSession } from "./bot-sessions";
import { BOT_LIMITS, usableMemory } from "./bot-types";
import { badRequest } from "./http-error";

type TextFile = { path:string; text:string };
type Bundle = { version: 1; transfer?:string; skills?:{name:string; files:TextFile[]}[]; references?:string[]; skipped?:number; name: string; config?: BotInput; role?: string; memories?: { title: string; body: string; summary?:string }[]; files: { path: string; text: string }[] };
const unsafe = /(^\.|^tmp$|^node_modules$|^dist$|^build$|^vendor$|^cache$|^id_(rsa|dsa|ed25519)|credential|secret|auth|password|token|keychain|\.env|\.(key|p12|pem|log|lock|db|sqlite|sh|exe|command|bat|ps1)$)/i;
const safe = (path: string) => typeof path === "string" && path.length <= 400 && path.split("/").every(part => part && !unsafe.test(part) && !/[\\:\x00-\x1f]/.test(part));
const scrub = (text: string) => text.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi, "[redacted]")
  .replace(/(?:Bearer\s+|\b(?:sk-|gh[pousr]_|github_pat_))[\w.-]{8,}/gi, "[redacted]")
  .replace(/((?:passw(?:or)?d|token|secret|api[_-]?key|authorization)["']?\s*[:=]\s*).+/gi, "$1[redacted]");
const cap = 4_000_000;

export async function exportBundle(id: string, parts: string[]) {
  const bot = botView(requireBot(id)), bundle: Bundle = { version: 1, transfer:randomUUID(), name: bot.name, files: [] };
  if (parts.includes("config")) {
    const { description, agent, workers, limits, notify } = bot;
    bundle.config = { description, agent, workers: workers.map(worker => ({ ...worker, machineModels: undefined })), limits, notify };
  }
  if (parts.includes("role")) bundle.role = scrub(bot.role);
  if (parts.includes("memory")) bundle.memories = bot.memories.filter(usableMemory).map(n => ({ title: scrub(n.title), body: scrub(n.body), ...(n.summary && {summary:scrub(n.summary)}) }));
  let bytes = 0, skipped = bundle.memories ? bot.memories.length - bundle.memories.length : 0;
  function add(path: string, text: string) {
    if (bundle.files.length >= 300 || text.includes("\0") || text.includes("\ufffd") || bytes + text.length > cap) { skipped++; return; }
    bytes += text.length;
    bundle.files.push({ path, text: scrub(text) });
  }
  if (parts.includes("skills")) {
    bundle.skills = [];
    bundle.references = [];
    const {skills} = await loadBotSkills(id);
    for (const skill of skills) {
      if (!skill.workspaceLocal) {
        if (!skill.reason || skill.linked) bundle.references.push([skill.name,skill.skillPackage,skill.version].filter(Boolean).join(" · "));
        continue;
      }
      // Keep packages intact. If any member is unsafe or binary, skip the whole package.
      if (skill.reason==="unavailable" || !skill.filePath.endsWith("/SKILL.md")) { skipped++; continue; }
      try {
        const files = packageFiles(skill.filePath).map(path=>{
          if (!safe(path)) throw badRequest("Unsafe resource");
          const text = readFileSync(join(dirname(skill.filePath),path),"utf8");
          if (text.includes("\0") || text.includes("\ufffd") || text!==scrub(text)) throw badRequest("Unsafe text");
          return {path,text};
        });
        const size = files.reduce((n,f)=>n+f.text.length,0);
        if (size+bytes>cap || files.length>257 || bundle.skills.length>=200) throw badRequest("Package too large");
        bundle.skills.push({name:skill.name,files});
        bytes += size;
      } catch { skipped++; }
    }
  }
  if (parts.includes("workspace")) {
    const root = botWorkspace(id);
    if (!lstatSync(root).isDirectory()) throw badRequest("Invalid workspace");
    function scan(dir: string) {
      for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
        const path = dir + entry.name, file = join(root, path);
        if (!safe(path) || entry.isSymbolicLink() || path.startsWith("imported-chats/")) { skipped++; continue; }
        if (entry.isDirectory()) scan(path + "/");
        else if (entry.isFile() && lstatSync(file).nlink===1 && lstatSync(file).size <= 512000) add(path, readFileSync(file, "utf8"));
        else skipped++;
      }
    }
    scan("");
  }
  if (parts.includes("chats")) {
    const chats = await botChats(id);
    skipped += Math.max(0, chats.length - 40);
    for (const chat of chats.slice(0, 40)) {
      const messages = await readProjectSession(chat.engine, chat.id, bot.workspace, 40);
      add(`imported-chats/${chat.engine}-${chat.id}.md`, "# " + chat.title + "\n\n" + messages.map(m => `## ${m.role}\n\n${m.text}`).join("\n\n"));
    }
  }
  const json = JSON.stringify({ ...bundle, skipped }, (_, value) => typeof value === "string" ? scrub(value) : value);
  if (json.length > 6000000) throw badRequest("Select fewer items");
  return JSON.parse(json);
}

export function importBundle(input: unknown, commit = false) {
  const b = input as Bundle;
  if (b?.version !== 1 || typeof b.name !== "string" || !b.name.trim() || !Array.isArray(b.files) || b.files.length > 300 ||
    !Array.isArray(b.memories ?? []) || (b.memories?.length ?? 0) > BOT_LIMITS.memories || JSON.stringify(input).length > 6000000) throw badRequest("Invalid Bot bundle");
  const paths = new Set<string>();
  for (const file of b.files) {
    if (!safe(file?.path) || typeof file.text !== "string" || file.text.includes("\0") || paths.has(file.path.toLowerCase())) throw badRequest("Invalid or duplicate path");
    paths.add(file.path.toLowerCase());
  }
  const packages = b.skills ?? [], references = b.references ?? [];
  if (!Array.isArray(packages) || packages.length>200 || !Array.isArray(references) || references.length>500 ||
      references.some(r=>typeof r!=="string" || r.length>512)) throw badRequest("Invalid packages");
  const unique = new Set<string>();
  const extra:TextFile[] = [];
  for (const pkg of packages) {
    if (typeof pkg?.name!=="string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(pkg.name) || pkg.name.length>64 ||
        unique.has(pkg.name) || !Array.isArray(pkg.files) || pkg.files.length>257) throw badRequest("Invalid or duplicate skill");
    unique.add(pkg.name);
    for (const f of pkg.files) {
      if (!safe(f?.path) || typeof f.text!=="string" || f.text.includes("\0") || f.text.includes("\ufffd") ||
        f.path.split("/").length>20 || (f.path!=="SKILL.md" && f.path.split("/").some(p=>p.toLowerCase()==="skill.md"))) throw badRequest("Invalid skill file");
      const path = ".pi/skills/"+pkg.name+"/"+f.path;
      if (paths.has(path.toLowerCase())) throw badRequest("Duplicate skill file");
      paths.add(path.toLowerCase());
      extra.push({path,text:f.text});
    }
    const md = pkg.files.find(f=>f.path==="SKILL.md")?.text;
    if (!md || md.length>32000) throw badRequest("Missing SKILL.md");
    try {
      const {frontmatter,body} = parseFrontmatter(md);
      if (frontmatter.name!==pkg.name || typeof frontmatter.description!=="string" || !frontmatter.description.trim() || !body.trim()) throw new Error();
    } catch { throw badRequest("Invalid SKILL.md"); }
  }
  const key = b.transfer ? createHash("sha256").update(JSON.stringify(b)).digest("hex") : undefined;
  const existing = key && listBots().find(bot=>bot.importKey===key);
  const names = new Set(listBots().map(b => b.name)), original = b.name.trim().slice(0, 60);
  let name = original;
  for (let n = 2; names.has(name); n++) name = original.slice(0, 50) + " " + n;
  const preview = { name:existing ? existing.name : name, conflict: name !== original, files: b.files.length, memories: b.memories?.length ?? 0,
    role: !!b.role, config: !!b.config, skills:[...unique], references, skipped:Number.isSafeInteger(b.skipped) ? b.skipped : 0 };
  if (!commit) return preview;
  if (existing) return {...preview,id:existing.id};
  const { description, agent, workers, limits, notify } = b.config ?? {};
  const saved = createBot({ name, description, agent, workers, limits, notify, role: b.role, paused: true, skills: [] }, (bot, note)=>{
    bot.importKey = key;
    bot.importedReferences = references;
    for (const memory of b.memories ?? []) note({ title: memory.title, body: memory.body, summary:memory.summary });
    for (const file of [...b.files,...extra]) {
      const target = join(botWorkspace(bot.id), file.path);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, file.text, { mode: file.path.startsWith("imported-chats/") ? 0o400 : 0o600, flag: "wx" });
    }
  });
  return { ...preview, id: saved.id };
}
