"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

// Storage root resolution, legacy migration and local asset installation.
// Also copied to <project>/dev-tasks/tool/: no application dependencies.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { fail, hash, safeDirectory, read, atomic } = require("./fsutil.cjs");
const { load } = require("./tasks.cjs");

const LEGACY_ASSET_HASHES = new Set([
  "d2abfd3bbc85fff572074f59077d3c8a2df3dec274033b55a7828f7a64df8563",
  "ef07e687b05be937804e4aae316c9c8a1fe1aa7415fd29c87f598d9f1ba721ae",
]);
const NATIVE_SKILLS = [".agents/skills/development-tasks", ".claude/skills/development-tasks"];
// Leftovers of the old app (locks, interrupted writes, OS metadata) never make a dev-notes folder user-owned.
const TRANSIENT = new Set([".write.lock", ".write-reclaim.lock", ".DS_Store"]);
const transient = (name) => TRANSIENT.has(name) || name.startsWith(".write-") || name.startsWith(".create-") || /^\.confirmed-plan.*\.json$/.test(name);
const MARKDOWN_MARKER = /\n<!-- tianforge-managed:([a-f0-9]{64}) -->\n$/;
const CODE_MARKER = /^\/\/ tianforge-managed:([a-f0-9]{64})\n/;
// Files a usable core copy always contains (see coreSourceDirectory).
const CORE_FILES = ["cli.cjs", "config.cjs", "drafts.cjs", "fsutil.cjs", "index.cjs", "pipeline.cjs", "root.cjs", "tasks.cjs"];

let gitCalls = 0;
function git(cwd, args) {
  gitCalls++;
  const result = spawnSync("git", ["--no-optional-locks", "-C", cwd, ...args], { encoding: "utf8", timeout: 3000, maxBuffer: 64 * 1024 });
  return result.error || result.status !== 0 ? null : result.stdout.trim();
}
/** Number of git processes started by this module (tests check the locate cache with it). */
const gitCallCount = () => gitCalls;
function mainRepository(cwd) {
  const common = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!common) return null;
  const commonDir = fs.realpathSync(common);
  if (path.basename(commonDir) === ".git") return { root: path.dirname(commonDir), commonDir };
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  return top ? { root: fs.realpathSync(top), commonDir } : null;
}

// A generated file is "managed" while its content still matches its marker.
function stripManaged(current, markdown) {
  const marker = markdown ? MARKDOWN_MARKER.exec(current) : CODE_MARKER.exec(current);
  if (!marker) return null;
  const content = markdown ? current.slice(0, marker.index) : current.slice(marker[0].length);
  return hash(content) === marker[1] ? content : null;
}
function isManaged(current, markdown) {
  return LEGACY_ASSET_HASHES.has(hash(current)) || stripManaged(current, markdown) !== null;
}

function legacyWarning(note) {
  return `${note} cannot be migrated automatically; dev-notes was left in place`;
}

// Moves an application-generated dev-notes folder to dev-tasks. Returns a warning or null.
function migrate(cwdReal, directory) {
  const legacy = path.join(cwdReal, "dev-notes");
  let stat;
  try { stat = fs.lstatSync(legacy); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return `${legacy} is not a real directory; it was not migrated`;
  if (fs.existsSync(directory)) return `dev-notes and dev-tasks both exist in ${cwdReal}; dev-notes was not migrated, merge it into dev-tasks manually`;
  const base = { directory: legacy };
  for (const entry of fs.readdirSync(legacy, { withFileTypes: true })) {
    const name = entry.name;
    if (transient(name)) continue;
    if (name === "SKILL.md" || name === "task.cjs") {
      const current = entry.isFile() ? read(path.join(legacy, name), true) : null;
      if (current !== null && isManaged(current, name === "SKILL.md")) continue;
      return legacyWarning(`dev-notes (user-edited ${name})`);
    }
    if (entry.isDirectory() && !name.startsWith(".")) {
      try { load(base, name); continue; } catch { return legacyWarning(`dev-notes (${name} is not a valid task)`); }
    }
    return legacyWarning(`dev-notes (${name})`);
  }
  // Two first reads can migrate at once: whoever loses finds the folder already moved, which is the same result.
  try { fs.renameSync(legacy, directory); } catch (error) { if (!fs.existsSync(directory) || fs.existsSync(legacy)) throw error; }
  return null;
}

// Main-repository resolution costs one or two git processes; the 5 s poll of every visible chat
// would repeat them per request, so results are cached per real path for a few seconds.
const LOCATE_TTL = 5000;
const LOCATE_MAX = 64;
const located = new Map();

// Side-effect-free: only locates the folder that owns the records (no migration, no creation).
// Accepts a path or an earlier result, so one request resolves its project once.
function locateBase(cwd) {
  if (cwd && typeof cwd === "object" && cwd.located === true) return cwd;
  const actual = fs.realpathSync(cwd);
  const now = Date.now();
  const cached = located.get(actual);
  if (cached && now - cached.at < LOCATE_TTL) return cached.value;
  const repository = mainRepository(actual);
  const value = Object.freeze({ located: true, actual, base: repository ? repository.root : actual, git: repository !== null, commonDir: repository ? repository.commonDir : null });
  located.delete(actual);
  located.set(actual, { at: now, value });
  while (located.size > LOCATE_MAX) located.delete(located.keys().next().value);
  return value;
}

// Read paths and drafts create dev-tasks without touching tracked files: the main repository's
// info/exclude keeps it out of Git (setup still writes .gitignore). Idempotent.
function excludeFromGit(where, rules = ["/dev-tasks/"]) {
  if (!where.commonDir) return;
  const info = path.join(where.commonDir, "info");
  fs.mkdirSync(info, { recursive: true });
  const file = path.join(info, "exclude");
  const current = read(file, true) ?? "";
  const present = new Set(current.split(/\r?\n/).map((line) => line.trim()));
  const missing = [...new Set(rules)].filter((rule) => !present.has(rule));
  if (!missing.length) return;
  const newline = current.includes("\r\n") ? "\r\n" : "\n";
  atomic(file, `${current}${current && !current.endsWith("\n") ? newline : ""}${missing.map((rule) => `${rule}${newline}`).join("")}`);
}
/**
 * Keeps check artifacts out of Git status in the repository of `cwd` (shared by all its worktrees):
 * the fixed check dist dir, a linked node_modules (no trailing slash, so a symlink matches) and
 * dev-tasks/. `relative` is the project folder inside the repository ("" at the top). Idempotent.
 */
function excludeArtifacts(cwd, relative = "") {
  const where = locateBase(cwd);
  const prefix = relative ? `/${relative.split(path.sep).join("/")}` : "";
  const rules = ["/.next-dev-tasks/", "/node_modules", "/dev-tasks/"];
  excludeFromGit(where, [...rules, ...(prefix ? [`${prefix}/.next-dev-tasks/`, `${prefix}/node_modules`, `${prefix}/dev-tasks/`] : [])]);
}

function realDirectory(folder) {
  try { const stat = fs.lstatSync(folder); return stat.isDirectory() && !stat.isSymbolicLink(); } catch { return false; }
}
// The nearest folder holding a .git entry: the repository or worktree that contains `dir`.
function ownerTop(dir) {
  for (let current = dir; ; current = path.dirname(current)) {
    if (fs.existsSync(path.join(current, ".git"))) return current;
    if (path.dirname(current) === current) return null;
  }
}

function resolveRoot(cwd, { create = false } = {}) {
  const where = locateBase(cwd);
  const { actual, base } = where;
  const directory = path.join(base, "dev-tasks");
  const warnings = [];
  let migrated = false;
  try {
    const before = fs.existsSync(path.join(base, "dev-notes"));
    const warning = migrate(base, directory);
    if (warning) warnings.push(warning);
    migrated = before && !warning;
  } catch (error) { warnings.push(`Could not migrate dev-notes to dev-tasks: ${error.message}`); }
  // Folders that were not migrated stay readable: their v1 tasks are listed read-only.
  const legacyDirectories = [];
  if (realDirectory(path.join(base, "dev-notes"))) legacyDirectories.push(path.join(base, "dev-notes"));
  if (actual !== base && fs.existsSync(path.join(actual, "dev-notes"))) {
    const legacy = path.join(actual, "dev-notes");
    warnings.push(ownerTop(actual) === base
      ? `${legacy} is in a subfolder of the repository; its records now live in ${directory}, so it was not migrated (its tasks are shown read-only)`
      : `${legacy} belongs to this worktree and was not migrated (its tasks are shown read-only)`);
    if (realDirectory(legacy)) legacyDirectories.push(legacy);
  }
  const exists = safeDirectory(directory, create);
  const resolved = { cwd: actual, base, directory, exists, git: where.git, warnings, legacyDirectories };
  if (exists && (migrated || create)) {
    try { excludeFromGit(where); } catch (error) { warnings.push(`Could not add dev-tasks to .git/info/exclude: ${error.message}`); }
  }
  if (!migrated) refreshManagedCopies(resolved);
  if (migrated) {
    // The moved helper is the old full-module CLI; refresh only the managed assets.
    try {
      const skillSource = skillSourceFile();
      installAssets(resolved, skillSource);
      refreshNativeSkills([...new Set([base, actual])], skillSource);
    } catch (error) { warnings.push(`Migrated dev-notes but could not refresh the managed workflow files: ${error.message}`); }
  }
  return resolved;
}

// Process-wide (HMR-safe): dev-tasks directory -> the stamp of the sources it was last refreshed from.
const refreshStamps = (globalThis.__devTasksManagedRefresh ??= new Map());
/**
 * A project that already has the application's workflow files follows the application: when it reads
 * the project and the bundled Skill or core files changed since this process last looked, the managed
 * copies are refreshed (dev-tasks/SKILL.md, tool/*.cjs, the .agents/.claude Skill copies). Only copies
 * the application wrote and nobody edited are overwritten (writeAsset), nothing is created in a project
 * that was never set up (only "new task" / setup installs), and a copy running as the installed CLI
 * never refreshes from itself. Costs a few stat calls per read; a failure is reported once as a warning.
 */
function refreshManagedCopies(resolved) {
  if (!resolved.exists || path.basename(__dirname) === "tool") return;
  if (read(path.join(resolved.directory, "SKILL.md"), true) === null) return;
  try {
    const skillSource = skillSourceFile();
    const sources = [skillSource, ...CORE_FILES.map((name) => path.join(coreSourceDirectory(), name))];
    const stamp = sources.map((file) => { const info = fs.statSync(file); return `${info.size}:${info.mtimeMs}`; }).join("|");
    if (refreshStamps.get(resolved.directory) === stamp) return;
    // Remembered before the attempt: a failing write is not retried on every poll.
    refreshStamps.set(resolved.directory, stamp);
    installAssets(resolved, skillSource);
    refreshNativeSkills([...new Set([resolved.base, resolved.cwd])], skillSource);
  } catch (error) { resolved.warnings.push(`Could not refresh the managed workflow files: ${error.message}`); }
}

// Updates already-present, untouched native Skill copies; never creates or overwrites user files.
function refreshNativeSkills(folders, skillSource) {
  for (const folder of folders) for (const skill of NATIVE_SKILLS) {
    const file = path.join(folder, skill, "SKILL.md");
    if (read(file, true) !== null) writeAsset(file, skillSource, true);
  }
}

function ignoreRules(folders, cwd, tracked) {
  const ignoreFile = path.join(cwd, ".gitignore");
  const ignore = read(ignoreFile, true) ?? "";
  const newline = ignore.includes("\r\n") ? "\r\n" : "\n";
  const rules = folders.filter((folder) => {
    const hasRule = ignore.split(/\r?\n/).some((line) => line.trim() === `/${folder}/`);
    const ignored = tracked.status === 0 ? spawnSync("git", ["-C", cwd, "check-ignore", "-q", "--no-index", "--", `${folder}/`], { timeout: 3000 }).status === 0 : true;
    return !hasRule || !ignored;
  });
  if (rules.length) {
    atomic(ignoreFile, `${ignore}${ignore && !ignore.endsWith("\n") ? newline : ""}${newline}# Local development workflow${newline}${rules.map((folder) => `/${folder}/`).join(newline)}${newline}`);
  }
}
function checkTracked(cwd, folders) {
  const tracked = spawnSync("git", ["--no-optional-locks", "-C", cwd, "ls-files", "--", ...folders], { encoding: "utf8", timeout: 3000, maxBuffer: 64 * 1024 });
  if (tracked.error && tracked.error.code !== "ENOENT") fail(409, "Could not check whether development records are tracked by Git");
  if (tracked.status === 0 && tracked.stdout.trim()) fail(409, "Development records or task Skill contain Git-tracked files; remove them from tracking before installing local workflow files");
  return tracked;
}

function writeAsset(target, source, markdown) {
  const current = read(target, true);
  const raw = fs.readFileSync(source, "utf8");
  // An installed copy carries its own marker; compare the original content.
  const content = stripManaged(raw, markdown) ?? raw;
  const digest = hash(content);
  const next = markdown ? `${content}\n<!-- tianforge-managed:${digest} -->\n` : `// tianforge-managed:${digest}\n${content}`;
  // Update only untouched generated assets. A user's custom workflow remains theirs.
  if (current === null || (isManaged(current, markdown) && current !== next)) atomic(target, next);
}

function skillSourceFile() {
  const installedCopy = path.basename(__dirname) === "tool" && fs.existsSync(path.join(__dirname, "..", "SKILL.md"));
  const source = installedCopy
    ? path.join(__dirname, "..", "SKILL.md")
    : [path.join(__dirname, "../../public/skills/development-tasks/SKILL.md"), path.join(process.cwd(), "public/skills/development-tasks/SKILL.md")].find((file) => fs.existsSync(file));
  if (!source) fail(500, "The development-tasks Skill source is missing");
  return source;
}

// Inside a Next.js route bundle `__dirname` is a placeholder path that does not exist; the
// core files are then read from the project tree the server runs in.
function coreSourceDirectory(dirname = __dirname) {
  const complete = (folder) => CORE_FILES.every((name) => fs.existsSync(path.join(folder, name)));
  if (complete(dirname)) return dirname;
  const fallback = path.join(process.cwd(), "server", "dev-tasks");
  if (complete(fallback)) return fallback;
  return fail(500, "The development-tasks core source is missing");
}

// Managed files inside dev-tasks only: shim, SKILL.md and tool/*.cjs.
function installAssets(root, skillSource) {
  const source = coreSourceDirectory();
  safeDirectory(root.directory, true);
  const tool = path.join(root.directory, "tool");
  safeDirectory(tool, true);
  const target = (file) => path.join(root.directory, file);
  const shimContent = 'require("./tool/cli.cjs");\n';
  const current = read(target("task.cjs"), true);
  const marked = `// tianforge-managed:${hash(shimContent)}\n${shimContent}`;
  if (current === null || (isManaged(current, false) && current !== marked)) atomic(target("task.cjs"), marked);
  writeAsset(target("SKILL.md"), skillSource, true);
  for (const name of fs.readdirSync(source).filter((file) => file.endsWith(".cjs")).sort()) {
    const file = path.join(tool, name);
    if (file !== path.join(source, name)) writeAsset(file, path.join(source, name), false);
  }
}

function install(root) {
  const skillSource = skillSourceFile();
  if (root.cwd === root.base) {
    const folders = ["dev-tasks", ...NATIVE_SKILLS];
    ignoreRules(folders, root.base, checkTracked(root.base, folders));
  } else {
    ignoreRules(["dev-tasks"], root.base, checkTracked(root.base, ["dev-tasks"]));
    ignoreRules(NATIVE_SKILLS, root.cwd, checkTracked(root.cwd, NATIVE_SKILLS));
  }
  installAssets(root, skillSource);
  const skillPaths = [path.join(root.directory, "SKILL.md")];
  for (const folder of NATIVE_SKILLS) {
    let parent = root.cwd;
    for (const part of folder.split("/")) { parent = path.join(parent, part); safeDirectory(parent, true); }
    const file = path.join(root.cwd, folder, "SKILL.md");
    writeAsset(file, skillSource, true);
    skillPaths.push(file);
  }
  return { directory: root.directory, skillPaths };
}

module.exports = { locateBase, resolveRoot, install, migrate, isManaged, coreSourceDirectory, gitCallCount, excludeArtifacts };
