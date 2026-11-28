import { createHash, randomUUID } from "crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "fs";
import { basename, dirname, join, resolve } from "path";
import { badRequest, conflict } from "./http-error";
import { PI_INSTRUCTION_NAMES, type InstructionDocument, type InstructionEngine, type InstructionScope, type InstructionSource, type InstructionsSnapshot } from "./instruction-types";

export const MAX_INSTRUCTION_BYTES = 256 * 1024;
export type InstructionRoots = Record<InstructionEngine, string>;

const namesFor = (engine: InstructionEngine) => engine === "pi" ? PI_INSTRUCTION_NAMES : engine === "codex" ? ["AGENTS.override.md", "AGENTS.md"] : ["CLAUDE.md", ".claude/CLAUDE.md"];

function selectedPath(dir: string, names: readonly string[], skipEmpty = false): string | null {
  for (const name of names) {
    const file = join(dir, name);
    try {
      const stat = statSync(file);
      if (stat.isFile() && (!skipEmpty || stat.size > MAX_INSTRUCTION_BYTES || readFileSync(file, "utf8").trim())) return file;
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return null;
}

function readDocument(path: string): InstructionDocument {
  let exists = false;
  let targetPath = path;
  let content = "";
  let signature = "missing";
  try {
    lstatSync(path); // A broken symlink must never be replaced with a new file.
    targetPath = realpathSync(path);
    const stat = statSync(targetPath);
    if (!stat.isFile()) throw badRequest("Instruction path must be a regular file");
    if (stat.size > MAX_INSTRUCTION_BYTES) throw badRequest("Instruction file exceeds 256 KiB; edit it in the file editor");
    content = readFileSync(targetPath, "utf8");
    exists = true;
    signature = `${targetPath}\0${stat.ino}\0${stat.mtimeMs}\0${content}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (existsSync(dirname(path))) {
      try { if (lstatSync(path).isSymbolicLink()) throw badRequest("Instruction file is a broken symlink; fix its target first"); }
      catch (linkError) { if ((linkError as NodeJS.ErrnoException).code !== "ENOENT") throw linkError; }
    }
  }
  return { path, targetPath, exists, content, version: createHash("sha256").update(`${path}\0${signature}`).digest("hex") };
}

/** Fixed, native file locations only; the browser never supplies a file path. */
export function readInstructions(engine: InstructionEngine, cwd: string | null, roots: InstructionRoots): InstructionsSnapshot {
  const globalDir = resolve(roots[engine]);
  const globalNames = engine === "claude" ? ["CLAUDE.md"] : namesFor(engine);
  const global = readDocument(selectedPath(globalDir, globalNames, engine === "codex") ?? join(globalDir, engine === "claude" ? "CLAUDE.md" : "AGENTS.md"));
  const project = cwd ? readDocument(selectedPath(cwd, namesFor(engine), engine === "codex") ?? join(cwd, engine === "claude" ? "CLAUDE.md" : "AGENTS.md")) : null;
  const sources: InstructionSource[] = [];
  if (global.exists) sources.push({ path: global.path, scope: "global", kind: "instructions" });
  if (cwd) {
    let ancestors: string[] = [];
    let dir = resolve(cwd);
    while (true) {
      ancestors.unshift(dir);
      if (dirname(dir) === dir) break;
      dir = dirname(dir);
    }
    if (engine === "codex") {
      const repoIndex = ancestors.findLastIndex((path) => existsSync(join(path, ".git")));
      ancestors = repoIndex < 0 ? [resolve(cwd)] : ancestors.slice(repoIndex);
    }
    for (const dir of ancestors) {
      const names = namesFor(engine);
      const paths = engine === "claude" ? names.map((name) => selectedPath(dir, [name])) : [selectedPath(dir, names, engine === "codex")];
      for (const path of paths) {
        if (path && !sources.some((source) => source.path === path)) sources.push({ path, scope: "project", kind: "instructions" });
      }
    }
  }
  if (engine === "pi") {
    for (const [name, kind] of [["SYSTEM.md", "system"], ["APPEND_SYSTEM.md", "append"]] as const) {
      const projectPath = cwd ? selectedPath(join(cwd, ".pi"), [name]) : null;
      const path = projectPath ?? selectedPath(globalDir, [name]);
      if (path) sources.push({ path, scope: projectPath ? "project" : "global", kind });
    }
  }
  return { engine, cwd, documents: { global, project }, sources };
}

export function saveInstructions(engine: InstructionEngine, scope: InstructionScope, cwd: string | null, roots: InstructionRoots, content: string, version: string): { snapshot: InstructionsSnapshot; backupPath: string | null } {
  if (Buffer.byteLength(content, "utf8") > MAX_INSTRUCTION_BYTES) throw badRequest("Instructions must be at most 256 KiB");
  const before = readInstructions(engine, cwd, roots).documents[scope];
  if (!before) throw badRequest("Open a project before editing project instructions");
  if (before.version !== version) throw conflict("Instructions changed on disk. Reload before saving; your draft has been kept.");
  if (before.exists && before.content === content) return { snapshot: readInstructions(engine, cwd, roots), backupPath: null };
  const path = before.targetPath;
  mkdirSync(dirname(path), { recursive: true });
  const suffix = randomUUID();
  const temporary = `${path}.pi-web-${suffix}.tmp`;
  // Keep backups out of project working trees so saving preferences does not
  // create untracked copies of the instruction file in Git.
  const backupDir = join(roots.pi, "instruction-backups");
  const identity = createHash("sha256").update(path).digest("hex").slice(0, 12);
  const backupPath = before.exists ? join(backupDir, `${basename(path)}-${identity}-${suffix}.bak`) : null;
  try {
    if (backupPath) {
      mkdirSync(backupDir, { recursive: true, mode: 0o700 });
      writeFileSync(backupPath, readFileSync(path), { mode: 0o600, flag: "wx" });
    }
    const mode = before.exists ? statSync(path).mode & 0o777 : scope === "global" ? 0o600 : 0o644;
    writeFileSync(temporary, content, { encoding: "utf8", mode, flag: "wx" });
    const current = readInstructions(engine, cwd, roots).documents[scope];
    if (current?.version !== version) throw conflict("Instructions changed while saving. Reload before trying again; your draft has been kept.");
    renameSync(temporary, path);
  } finally {
    try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return { snapshot: readInstructions(engine, cwd, roots), backupPath };
}
