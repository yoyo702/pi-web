"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

// Also copied to <project>/dev-notes/task.cjs: no application dependencies.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

const STATUSES = ["planned", "in_progress", "blocked", "review", "completed"];
const DOCUMENTS = ["requirements", "research", "progress", "summary"];
const MAX_FILE = 128 * 1024;
const MAX_TASKS = 200;
const LEGACY_ASSET_HASHES = new Set([
  "d2abfd3bbc85fff572074f59077d3c8a2df3dec274033b55a7828f7a64df8563",
  "ef07e687b05be937804e4aae316c9c8a1fe1aa7415fd29c87f598d9f1ba721ae",
]);
const fail = (status, message) => { const error = new Error(message); error.status = status; throw error; };
const hash = (text) => crypto.createHash("sha256").update(text).digest("hex");
const missing = (error) => error && error.code === "ENOENT";

function segment(value) {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9_-]{0,89}$/.test(value)) fail(400, "Invalid task ID");
  return value;
}
function text(value, name, limit, empty = false) {
  if (typeof value !== "string" || value.length > limit || (!empty && !value.trim())) fail(400, `Invalid ${name}`);
  return value.trim();
}
function safeDirectory(folder, create = false) {
  try {
    const stat = fs.lstatSync(folder);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail(400, "Development record folders must be real directories, not symbolic links");
  } catch (error) {
    if (!missing(error)) throw error;
    if (!create) return false;
    try { fs.mkdirSync(folder, { mode: 0o700 }); }
    catch (cause) { if (cause.code !== "EEXIST") throw cause; }
    return safeDirectory(folder);
  }
  return true;
}
function root(cwd, create = false) {
  const actual = fs.realpathSync(cwd);
  const directory = path.join(actual, "dev-notes");
  return { cwd: actual, directory, exists: safeDirectory(directory, create) };
}
function taskDirectory(base, id) {
  const folder = path.join(base.directory, segment(id));
  if (!safeDirectory(folder)) fail(404, "Development task not found");
  return folder;
}
function read(file, optional = false) {
  let fd;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) fail(400, "Development records must be regular files, not symbolic links");
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const current = fs.fstatSync(fd);
    if (!current.isFile() || current.size > MAX_FILE) fail(400, "Development record exceeds 128 KiB");
    const buffer = Buffer.alloc(MAX_FILE + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const count = fs.readSync(fd, buffer, bytes, buffer.length - bytes, bytes);
      if (count === 0) break;
      bytes += count;
    }
    if (bytes > MAX_FILE) fail(400, "Development record exceeds 128 KiB");
    return buffer.subarray(0, bytes).toString("utf8");
  } catch (error) { if (optional && missing(error)) return null; throw error; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
function atomic(file, content) {
  if (Buffer.byteLength(content) > MAX_FILE) fail(400, "Development record exceeds 128 KiB");
  // Validate an existing target before replacing it (including links and devices).
  const previous = read(file, true);
  const mode = previous === null ? 0o600 : fs.lstatSync(file).mode & 0o777;
  const temp = path.join(path.dirname(file), `.write-${crypto.randomUUID()}`);
  try { fs.writeFileSync(temp, content, { flag: "wx", mode }); fs.chmodSync(temp, mode); fs.renameSync(temp, file); }
  finally { fs.rmSync(temp, { force: true }); }
}
function releaseOwned(file, fd) {
  try {
    const owned = fs.fstatSync(fd);
    let current;
    try { current = fs.lstatSync(file); } catch (error) { if (!missing(error)) throw error; }
    if (current && owned.dev === current.dev && owned.ino === current.ino) fs.unlinkSync(file);
  } finally { fs.closeSync(fd); }
}
function lock(base, operation) {
  const file = path.join(base.directory, ".write.lock");
  let fd;
  try {
    try { fd = fs.openSync(file, "wx", 0o600); }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      // Serialize stale-lock recovery: two reclaimers must never unlink a
      // replacement lock acquired by a live writer after checking the old PID.
      const recoveryFile = path.join(base.directory, ".write-reclaim.lock");
      let recoveryFd;
      try {
        try { recoveryFd = fs.openSync(recoveryFile, "wx", 0o600); }
        catch (cause) { if (cause.code === "EEXIST") fail(409, "Development records are recovering a write lock; retry shortly"); throw cause; }
        fs.writeFileSync(recoveryFd, String(process.pid));
        const value = read(file, true);
        if (value !== null) {
          const pid = Number(value);
          if (!Number.isSafeInteger(pid) || pid < 1) fail(409, "Development records are locked; retry shortly");
          let dead = false;
          try { process.kill(pid, 0); } catch (cause) { dead = cause.code === "ESRCH"; }
          if (!dead) fail(409, "Development records are being updated; retry shortly");
          fs.unlinkSync(file);
        }
        try { fd = fs.openSync(file, "wx", 0o600); }
        catch (cause) { if (cause.code === "EEXIST") fail(409, "Development records are being updated; retry shortly"); throw cause; }
      } finally { if (recoveryFd !== undefined) releaseOwned(recoveryFile, recoveryFd); }
    }
    fs.writeFileSync(fd, String(process.pid));
    return operation();
  } finally { if (fd !== undefined) releaseOwned(file, fd); }
}
function normalize(value, id) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.schemaVersion !== 1 || value.id !== id) fail(400, "Unsupported or malformed task.json");
  const title = text(value.title, "task title", 120);
  if (!STATUSES.includes(value.status)) fail(400, "Invalid task status");
  const nextAction = text(value.nextAction, "next action", 2000, true);
  if (!Array.isArray(value.checklist) || value.checklist.length > 100) fail(400, "A task supports at most 100 acceptance items");
  const ids = new Set();
  const checklist = value.checklist.map((item) => {
    if (!item || typeof item !== "object" || typeof item.done !== "boolean") fail(400, "Invalid acceptance item");
    const key = segment(item.id);
    if (ids.has(key)) fail(400, "Duplicate acceptance item ID");
    ids.add(key);
    return { id: key, text: text(item.text, "acceptance item", 500), done: item.done };
  });
  if (!Array.isArray(value.sessions) || value.sessions.length > 30) fail(400, "Invalid linked sessions");
  const sessions = value.sessions.map((session) => {
    if (!session || !["pi", "codex", "claude"].includes(session.engine)) fail(400, "Invalid session engine");
    const sessionId = text(session.id, "session ID", 200);
    if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) fail(400, "Invalid session ID");
    return { engine: session.engine, id: sessionId };
  });
  if (![value.createdAt, value.updatedAt].every((date) => typeof date === "string" && date.length <= 40 && Number.isFinite(Date.parse(date)))) fail(400, "Invalid task dates");
  const rawSteps = value.steps === undefined ? [] : value.steps;
  if (!Array.isArray(rawSteps) || rawSteps.length > 100) fail(400, "A task supports at most 100 development steps");
  const stepIds = new Set();
  const steps = rawSteps.map((item) => {
    if (!item || !["pending", "in_progress", "completed"].includes(item.status)) fail(400, "Invalid development step");
    const key = segment(item.id);
    if (stepIds.has(key)) fail(400, "Duplicate development step ID");
    stepIds.add(key);
    return { id: key, text: text(item.text, "development step", 500), status: item.status };
  });
  return { ...value, title, nextAction, checklist, steps, sessions };
}
function load(base, id) {
  const file = path.join(taskDirectory(base, id), "task.json");
  const content = read(file);
  let parsed;
  try { parsed = JSON.parse(content); } catch { fail(400, "task.json is not valid JSON"); }
  return { ...normalize(parsed, id), version: hash(content) };
}
function list(cwd) {
  const base = root(cwd);
  const tasks = [], warnings = [];
  if (base.exists) {
    const entries = fs.readdirSync(base.directory, { withFileTypes: true });
    const candidates = entries.filter((entry) => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()));
    for (const entry of candidates.slice(0, MAX_TASKS)) {
      try { tasks.push(load(base, entry.name)); }
      catch (error) { warnings.push(`${entry.name}: ${error.message}`); }
    }
    if (candidates.length > MAX_TASKS) warnings.push(`Only the first ${MAX_TASKS} task folders are shown`);
  }
  tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  return { cwd: base.cwd, directory: base.directory, initialized: base.exists && read(path.join(base.directory, "SKILL.md"), true) !== null, tasks, warnings };
}
function initialize(base, nativeSkills = false) {
  const folders = ["dev-notes", ...(nativeSkills ? [".agents/skills/development-tasks", ".claude/skills/development-tasks"] : [])];
  const tracked = spawnSync("git", ["--no-optional-locks", "-C", base.cwd, "ls-files", "--", ...folders], { encoding: "utf8", timeout: 3000, maxBuffer: 64 * 1024 });
  if (tracked.error && tracked.error.code !== "ENOENT") fail(409, "Could not check whether development records are tracked by Git");
  if (tracked.status === 0 && tracked.stdout.trim()) fail(409, "Development records or task Skill contain Git-tracked files; remove them from tracking before installing local workflow files");
  const ignoreFile = path.join(base.cwd, ".gitignore");
  const ignore = read(ignoreFile, true) ?? "";
  const newline = ignore.includes("\r\n") ? "\r\n" : "\n";
  const rules = folders.filter((folder) => {
    const hasRule = ignore.split(/\r?\n/).some((line) => line.trim() === `/${folder}/`);
    const ignored = tracked.status === 0 ? spawnSync("git", ["-C", base.cwd, "check-ignore", "-q", "--no-index", "--", `${folder}/`], { timeout: 3000 }).status === 0 : true;
    return !hasRule || !ignored;
  });
  if (rules.length) {
    atomic(ignoreFile, `${ignore}${ignore && !ignore.endsWith("\n") ? newline : ""}${newline}# Local development workflow${newline}${rules.map((folder) => `/${folder}/`).join(newline)}${newline}`);
  }
  const assets = [
    ["SKILL.md", fs.existsSync(path.join(__dirname, "SKILL.md")) ? path.join(__dirname, "SKILL.md") : path.join(process.cwd(), "public/skills/development-tasks/SKILL.md")],
    ["task.cjs", fs.existsSync(path.join(__dirname, "SKILL.md")) ? __filename : path.join(process.cwd(), "server/development-tasks.cjs")],
  ];
  if (nativeSkills) {
    for (const folder of folders.slice(1)) {
      let parent = base.cwd;
      for (const part of folder.split("/")) { parent = path.join(parent, part); safeDirectory(parent, true); }
      assets.push([`${folder}/SKILL.md`, assets[0][1]]);
    }
  }
  for (const [name, source] of assets) {
    const target = name.includes("/") ? path.join(base.cwd, name) : path.join(base.directory, name);
    if (target === source) continue;
    const current = read(target, true);
    const content = fs.readFileSync(source, "utf8");
    const digest = hash(content);
    const markdown = name.endsWith("SKILL.md");
    const next = markdown ? `${content}\n<!-- tianforge-managed:${digest} -->\n` : `// tianforge-managed:${digest}\n${content}`;
    let managed = current !== null && LEGACY_ASSET_HASHES.has(hash(current));
    if (current !== null) {
      const marker = markdown ? /\n<!-- tianforge-managed:([a-f0-9]{64}) -->\n$/.exec(current) : /^\/\/ tianforge-managed:([a-f0-9]{64})\n/.exec(current);
      if (marker) managed = hash(markdown ? current.slice(0, marker.index) : current.slice(marker[0].length)) === marker[1];
    }
    // Update only untouched generated assets. A user's custom workflow remains theirs.
    if (current === null || (managed && current !== next)) atomic(target, next);
  }
}
function setup(cwd) {
  const base = root(cwd, true);
  return lock(base, () => {
    initialize(base, true);
    return { directory: base.directory, skillPath: path.join(base.directory, "SKILL.md") };
  });
}
function prepare(cwd, id) {
  const base = root(cwd);
  if (!base.exists) fail(404, "Development task not found");
  return lock(base, () => { load(base, id); initialize(base); return load(base, id); });
}
function create(cwd, input) {
  if (input.confirmed !== true) fail(400, "Discuss and confirm the task in chat before creating it");
  const title = text(input.title, "task title", 120);
  const goal = text(input.goal, "task goal", 8000);
  const acceptance = input.acceptance;
  if (!Array.isArray(acceptance) || acceptance.length < 1 || acceptance.length > 100) fail(400, "Confirm 1–100 acceptance criteria in chat");
  const checklist = acceptance.map((item) => ({ id: crypto.randomUUID(), text: text(item, "acceptance item", 500), done: false }));
  if (input.steps !== undefined && (!Array.isArray(input.steps) || input.steps.length > 100)) fail(400, "Invalid development steps");
  const steps = (input.steps ?? []).map((item) => ({ id: crypto.randomUUID(), text: text(item, "development step", 500), status: "pending" }));
  const base = root(cwd, true);
  return lock(base, () => {
    if (fs.readdirSync(base.directory, { withFileTypes: true }).filter((item) => item.isDirectory()).length >= MAX_TASKS) fail(409, "This project has reached the 200-task limit");
    initialize(base);
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 45) || "task";
    const now = new Date().toISOString();
    const id = `${now.slice(0, 10)}-${slug}-${crypto.randomUUID().slice(0, 8)}`;
    const task = normalize({ schemaVersion: 1, id, title, status: "planned", nextAction: "按聊天中确认的目标与验收标准继续工作。", checklist, steps, sessions: input.sessions ?? [], createdAt: now, updatedAt: now }, id);
    const temp = path.join(base.directory, `.create-${crypto.randomUUID()}`);
    fs.mkdirSync(temp, { mode: 0o700 });
    try {
      atomic(path.join(temp, "task.json"), JSON.stringify(task, null, 2) + "\n");
      atomic(path.join(temp, "requirements.md"), `# ${title}\n\n## 聊天中确认的目标与范围\n\n${goal}\n\n## 验收条件\n\n${checklist.map((item) => `- ${item.text}`).join("\n")}\n`);
      atomic(path.join(temp, "research.md"), "# 调查与方案\n\n尚未开始调查。\n");
      atomic(path.join(temp, "progress.md"), "# 进度与验证\n\n任务已建立，尚未开始实施或验证。\n");
      atomic(path.join(temp, "summary.md"), "# 完结总结\n\n任务尚未完成。\n");
      fs.renameSync(temp, path.join(base.directory, id));
    } finally { fs.rmSync(temp, { force: true, recursive: true }); }
    return load(base, id);
  });
}
function update(cwd, id, version, patch) {
  const base = root(cwd);
  if (!base.exists) fail(404, "Development task not found");
  return lock(base, () => {
    const current = load(base, id);
    if (typeof version !== "string" || current.version !== version) fail(409, "任务已被其他会话修改，请刷新后重试；当前草稿仍保留。");
    const old = { ...current };
    delete old.version;
    const allowed = ["title", "status", "nextAction", "checklist", "steps", "sessions"];
    if (!patch || typeof patch !== "object" || Object.keys(patch).some((key) => !allowed.includes(key))) fail(400, "Invalid task update");
    const task = normalize({ ...old, ...patch, updatedAt: new Date().toISOString() }, id);
    if (Object.hasOwn(patch, "checklist")) {
      const prior = new Map(current.checklist.map((item) => [item.id, item]));
      task.checklist = task.checklist.map((item) => {
        const previous = prior.get(item.id);
        return !previous || previous.text !== item.text ? { ...item, done: false } : item;
      });
    }
    if (Object.hasOwn(patch, "steps")) {
      const prior = new Map(current.steps.map((item) => [item.id, item]));
      task.steps = task.steps.map((item) => prior.get(item.id)?.text === item.text ? item : { ...item, status: "pending" });
    }
    // Changed work or acceptance invalidates an earlier completion.
    if (current.status === "completed" && !Object.hasOwn(patch, "status") && (task.checklist.some((item) => !item.done) || task.steps.some((item) => item.status !== "completed"))) task.status = "review";
    if (task.status === "completed" && (!task.checklist.length || task.checklist.some((item) => !item.done))) fail(400, "完成任务前，需要通过所有验收项。");
    if (task.status === "completed" && task.steps.some((item) => item.status !== "completed")) fail(400, "完成任务前，需要完成所有开发步骤。");
    atomic(path.join(taskDirectory(base, id), "task.json"), JSON.stringify(task, null, 2) + "\n");
    return load(base, id);
  });
}
function documentFile(cwd, id, name) {
  if (!DOCUMENTS.includes(name)) fail(400, "Unknown development document");
  const base = root(cwd);
  if (!base.exists) fail(404, "Development task not found");
  return path.join(taskDirectory(base, id), `${name}.md`);
}
function readDocument(cwd, id, name) {
  const file = documentFile(cwd, id, name);
  const content = read(file, true);
  return { path: file, content: content ?? "", version: content === null ? "missing" : hash(content) };
}
function writeDocument(cwd, id, name, content, version) {
  if (typeof content !== "string") fail(400, "Document content must be text");
  const base = root(cwd);
  if (!base.exists) fail(404, "Development task not found");
  return lock(base, () => {
    const current = readDocument(cwd, id, name);
    if (current.version !== version) fail(409, "文档已被其他会话修改，请刷新后合并；当前草稿仍保留。");
    atomic(current.path, content);
    return readDocument(cwd, id, name);
  });
}

function linkSession(cwd, id, session) {
  const base = root(cwd);
  if (!base.exists) fail(404, "Development task not found");
  return lock(base, () => {
    const current = load(base, id);
    if (current.sessions.some((item) => item.engine === session?.engine && item.id === session?.id)) return current;
    const task = normalize({ ...current, sessions: [...current.sessions, session], updatedAt: new Date().toISOString() }, id);
    delete task.version;
    atomic(path.join(taskDirectory(base, id), "task.json"), JSON.stringify(task, null, 2) + "\n");
    return load(base, id);
  });
}

module.exports = { list, create, update, readDocument, writeDocument, linkSession, prepare, setup };

if (require.main === module) {
  try {
    const [command, ...args] = process.argv.slice(2);
    const id = args[0];
    const option = (name) => { const i = args.indexOf(`--${name}`); return i < 0 ? undefined : args[i + 1]; };
    const cwd = option("cwd") ?? path.dirname(__dirname);
    let result;
    if (command === "create") result = create(cwd, { ...JSON.parse(read(option("file"))), confirmed: args.includes("--confirmed") });
    else if (command === "show") result = load(root(cwd), id);
    else if (command === "read") result = readDocument(cwd, id, args[1]);
    else if (command === "write") result = writeDocument(cwd, id, args[1], read(option("file")), option("version"));
    else if (command === "update") {
      const patch = option("file") ? JSON.parse(read(option("file"))) : {};
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) fail(400, "Expected a task patch object");
      if (option("status") !== undefined) patch.status = option("status");
      if (option("next") !== undefined) patch.nextAction = option("next");
      result = update(cwd, id, option("version"), patch);
    } else if (command === "check") {
      const task = load(root(cwd), id);
      if (!["true", "false"].includes(option("done")) || !task.checklist.some((item) => item.id === args[1])) fail(400, "Choose an existing acceptance item and --done true|false");
      result = update(cwd, id, option("version"), { checklist: task.checklist.map((item) => item.id === args[1] ? { ...item, done: option("done") === "true" } : item) });
    } else fail(400, "Use create, show, read, write, update or check");
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
