"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

// Task records (task.json + documents): v1 tasks and v2 spec-tracked tasks.
// Copied with the core to <project>/dev-tasks/tool/.
const fs = require("node:fs");
const path = require("node:path");
const { fail, hash, segment, text, safeDirectory, read, atomic, lock } = require("./fsutil.cjs");

const STATUSES = ["planned", "in_progress", "blocked", "review", "completed"];
const DOCUMENTS = ["requirements", "research", "progress", "summary"];
const MAX_TASKS = 200;
const STALE = "任务已被其他会话修改，请刷新后重试；当前草稿仍保留。";

function taskDirectory(base, id) {
  const folder = path.join(base.directory, segment(id));
  if (!safeDirectory(folder)) fail(404, "Development task not found");
  return folder;
}

// Checklist and step rules shared by v1 tasks and v2 specs.
function normalizeChecklist(value, limit = 100) {
  if (!Array.isArray(value) || value.length > limit) fail(400, `A task supports at most ${limit} acceptance items`);
  const ids = new Set();
  return value.map((item) => {
    if (!item || typeof item !== "object" || typeof item.done !== "boolean") fail(400, "Invalid acceptance item");
    const key = segment(item.id);
    if (ids.has(key)) fail(400, "Duplicate acceptance item ID");
    ids.add(key);
    return { id: key, text: text(item.text, "acceptance item", 500), done: item.done };
  });
}
function normalizeSteps(value) {
  const raw = value === undefined ? [] : value;
  if (!Array.isArray(raw) || raw.length > 100) fail(400, "A task supports at most 100 development steps");
  const ids = new Set();
  return raw.map((item) => {
    if (!item || !["pending", "in_progress", "completed"].includes(item.status)) fail(400, "Invalid development step");
    const key = segment(item.id);
    if (ids.has(key)) fail(400, "Duplicate development step ID");
    ids.add(key);
    return { id: key, text: text(item.text, "development step", 500), status: item.status };
  });
}
// Edited (or new) acceptance text is unticked; a renamed (or new) step returns to pending.
function applyEditRules(current, next, patch) {
  if (Object.hasOwn(patch, "checklist")) {
    const prior = new Map(current.checklist.map((item) => [item.id, item]));
    next.checklist = next.checklist.map((item) => {
      const previous = prior.get(item.id);
      return !previous || previous.text !== item.text ? { ...item, done: false } : item;
    });
  }
  if (Object.hasOwn(patch, "steps")) {
    const prior = new Map(current.steps.map((item) => [item.id, item]));
    next.steps = next.steps.map((item) => prior.get(item.id)?.text === item.text ? item : { ...item, status: "pending" });
  }
  return next;
}
const unfinished = (record) => record.checklist.some((item) => !item.done) || record.steps.some((item) => item.status !== "completed");
function requireFinished(record) {
  if (!record.checklist.length || record.checklist.some((item) => !item.done)) fail(400, "完成任务前，需要通过所有验收项。");
  if (record.steps.some((item) => item.status !== "completed")) fail(400, "完成任务前，需要完成所有开发步骤。");
}
function checkDates(value) {
  if (![value.createdAt, value.updatedAt].every((date) => typeof date === "string" && date.length <= 40 && Number.isFinite(Date.parse(date)))) fail(400, "Invalid task dates");
}

function normalize(value, id) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.schemaVersion !== 1 || value.id !== id) fail(400, "Unsupported or malformed task.json");
  const title = text(value.title, "task title", 120);
  if (!STATUSES.includes(value.status)) fail(400, "Invalid task status");
  const nextAction = text(value.nextAction, "next action", 2000, true);
  const checklist = normalizeChecklist(value.checklist);
  if (!Array.isArray(value.sessions) || value.sessions.length > 30) fail(400, "Invalid linked sessions");
  const sessions = value.sessions.map((session) => {
    if (!session || !["pi", "codex", "claude"].includes(session.engine)) fail(400, "Invalid session engine");
    const sessionId = text(session.id, "session ID", 200);
    if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) fail(400, "Invalid session ID");
    return { engine: session.engine, id: sessionId };
  });
  checkDates(value);
  const steps = normalizeSteps(value.steps);
  return { ...value, title, nextAction, checklist, steps, sessions };
}

// v2 tasks: created only from a user-confirmed plan; work is tracked per spec.
const DOORS = ["one-way", "two-way"];
const SPEC_STATUSES = ["pending", "in_progress", "completed", "blocked"];
const TEST_KINDS = ["unit", "api", "browser"];
const DECISION_KINDS = ["door", "tests", "ruling", "confirm"];
const object = (value, name) => { if (!value || typeof value !== "object" || Array.isArray(value)) fail(400, `Invalid ${name}`); return value; };
function normalizeTestCase(value) {
  object(value, "test case");
  if (!Number.isSafeInteger(value.acceptance) || value.acceptance < 0 || !TEST_KINDS.includes(value.kind)) fail(400, "Invalid test case");
  return { id: segment(value.id), acceptance: value.acceptance, given: text(value.given, "test case", 500), when: text(value.when, "test case", 500), then: text(value.then, "test case", 500), kind: value.kind, file: text(value.file, "test file", 300) };
}
function normalizeSpec(value) {
  object(value, "spec");
  if (!DOORS.includes(value.door) || !["ai", "user"].includes(value.doorSetBy) || !SPEC_STATUSES.includes(value.status)) fail(400, "Invalid spec");
  if (!Array.isArray(value.dependsOn) || value.dependsOn.length > 20 || !Array.isArray(value.testCases) || value.testCases.length > 100) fail(400, "Invalid spec");
  const checklist = normalizeChecklist(value.checklist, 50);
  const testCases = value.testCases.map(normalizeTestCase);
  // Each test case covers one confirmed acceptance item (by index), as validatePlan required.
  if (testCases.some((item) => item.acceptance >= checklist.length)) fail(400, "A test case refers to a missing acceptance item");
  return {
    id: segment(value.id), title: text(value.title, "spec title", 120), door: value.door, doorSetBy: value.doorSetBy,
    dependsOn: value.dependsOn.map(segment), status: value.status,
    steps: normalizeSteps(value.steps), checklist, testCases,
  };
}
function normalizeV2(value, id) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.schemaVersion !== 2 || value.id !== id) fail(400, "Unsupported or malformed task.json");
  if (!STATUSES.includes(value.status) || !["implementation", "done"].includes(value.stage) || !["small", "full"].includes(value.size)) fail(400, "Invalid task status");
  const main = object(value.mainSession, "main session");
  const mainId = text(main.id, "session ID", 200);
  if (main.engine !== "pi" || !/^[a-zA-Z0-9_-]+$/.test(mainId)) fail(400, "Invalid main session");
  object(value.roles, "roles");
  if (!Array.isArray(value.specs) || value.specs.length < 1 || value.specs.length > 20) fail(400, "Invalid specs");
  const specs = value.specs.map(normalizeSpec);
  if (new Set(specs.map((item) => item.id)).size !== specs.length) fail(400, "Duplicate spec ID");
  if (!Array.isArray(value.decisions) || value.decisions.length > 500) fail(400, "Invalid decisions");
  const decisions = value.decisions.map((item) => {
    object(item, "decision");
    if (!DECISION_KINDS.includes(item.kind) || !["user", "agent"].includes(item.by) || typeof item.at !== "string" || !Number.isFinite(Date.parse(item.at))) fail(400, "Invalid decision");
    const decision = { at: item.at, kind: item.kind };
    if (item.specId !== undefined) decision.specId = segment(item.specId);
    return { ...decision, detail: text(item.detail, "decision", 2000, true), by: item.by };
  });
  checkDates(value);
  return {
    schemaVersion: 2, id, title: text(value.title, "task title", 120), status: value.status, stage: value.stage,
    mainSession: { engine: "pi", id: mainId }, size: value.size, roles: value.roles, specs, decisions,
    createdAt: value.createdAt, updatedAt: value.updatedAt,
  };
}
function serialize(task) {
  const rest = { ...task };
  delete rest.version;
  return JSON.stringify(rest, null, 2) + "\n";
}

function load(base, id) {
  const file = path.join(taskDirectory(base, id), "task.json");
  const content = read(file);
  let parsed;
  try { parsed = JSON.parse(content); } catch { fail(400, "task.json is not valid JSON"); }
  const record = parsed && parsed.schemaVersion === 2 ? normalizeV2(parsed, id) : normalize(parsed, id);
  return { ...record, version: hash(content) };
}
function list(base) {
  const tasks = [], warnings = [];
  if (base.exists) {
    const entries = fs.readdirSync(base.directory, { withFileTypes: true });
    const candidates = entries.filter((entry) => !entry.name.startsWith(".") && entry.name !== "tool" && entry.name !== "drafts" && (entry.isDirectory() || entry.isSymbolicLink()));
    for (const entry of candidates.slice(0, MAX_TASKS)) {
      try { tasks.push(load(base, entry.name)); }
      catch (error) { warnings.push(`${entry.name}: ${error.message}`); }
    }
    if (candidates.length > MAX_TASKS) warnings.push(`Only the first ${MAX_TASKS} task folders are shown`);
  }
  tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  // Required lazily: drafts.cjs depends on this module.
  const drafts = require("./drafts.cjs").listDrafts(base);
  return { cwd: base.cwd, directory: base.directory, initialized: base.exists && read(path.join(base.directory, "SKILL.md"), true) !== null, tasks, drafts, warnings };
}

function update(base, id, version, patch) {
  if (!base.exists) fail(404, "Development task not found");
  return lock(base, () => {
    const current = load(base, id);
    if (typeof version !== "string" || current.version !== version) fail(409, STALE);
    if (current.schemaVersion !== 1) fail(400, "This task is tracked per spec; update its specs instead");
    const old = { ...current };
    delete old.version;
    const allowed = ["title", "status", "nextAction", "checklist", "steps", "sessions"];
    if (!patch || typeof patch !== "object" || Object.keys(patch).some((key) => !allowed.includes(key))) fail(400, "Invalid task update");
    const task = applyEditRules(current, normalize({ ...old, ...patch, updatedAt: new Date().toISOString() }, id), patch);
    // Changed work or acceptance invalidates an earlier completion.
    if (current.status === "completed" && !Object.hasOwn(patch, "status") && unfinished(task)) task.status = "review";
    if (task.status === "completed") requireFinished(task);
    atomic(path.join(taskDirectory(base, id), "task.json"), JSON.stringify(task, null, 2) + "\n");
    return load(base, id);
  });
}
function documentFile(base, id, name) {
  if (!DOCUMENTS.includes(name) && name !== "plan-review") fail(400, "Unknown development document");
  if (!base.exists) fail(404, "Development task not found");
  if (name === "plan-review" && load(base, id).schemaVersion !== 2) fail(400, "Only v2 tasks have a plan review");
  return path.join(taskDirectory(base, id), `${name}.md`);
}
function readDocument(base, id, name) {
  const file = documentFile(base, id, name);
  const content = read(file, true);
  return { path: file, content: content ?? "", version: content === null ? "missing" : hash(content) };
}
function writeDocument(base, id, name, content, version) {
  if (typeof content !== "string") fail(400, "Document content must be text");
  if (!base.exists) fail(404, "Development task not found");
  return lock(base, () => {
    const current = readDocument(base, id, name);
    if (current.version !== version) fail(409, "文档已被其他会话修改，请刷新后合并；当前草稿仍保留。");
    atomic(current.path, content);
    return readDocument(base, id, name);
  });
}

function linkSession(base, id, session) {
  if (!base.exists) fail(404, "Development task not found");
  return lock(base, () => {
    const current = load(base, id);
    if (current.schemaVersion !== 1) fail(400, "This task records its main session instead of linked sessions");
    if (current.sessions.some((item) => item.engine === session?.engine && item.id === session?.id)) return current;
    const task = normalize({ ...current, sessions: [...current.sessions, session], updatedAt: new Date().toISOString() }, id);
    delete task.version;
    atomic(path.join(taskDirectory(base, id), "task.json"), JSON.stringify(task, null, 2) + "\n");
    return load(base, id);
  });
}

function mutateV2(base, id, version, change) {
  if (!base.exists) fail(404, "Development task not found");
  return lock(base, () => {
    const current = load(base, id);
    if (typeof version !== "string" || current.version !== version) fail(409, STALE);
    if (current.schemaVersion !== 2) fail(400, "Only v2 tasks have specs");
    const next = change(current);
    if (next === current) return current;
    const task = normalizeV2({ ...next, updatedAt: new Date().toISOString() }, id);
    atomic(path.join(taskDirectory(base, id), "task.json"), serialize(task));
    return load(base, id);
  });
}
function actor(by) {
  if (by !== "agent" && by !== "user") fail(400, "Invalid actor");
  return by;
}
function specIndex(task, specId) {
  const index = task.specs.findIndex((item) => item.id === specId);
  if (index < 0) fail(404, "Spec not found");
  return index;
}
function updateSpec(base, id, version, specId, patch, by) {
  actor(by);
  if (!patch || typeof patch !== "object" || Array.isArray(patch) || Object.keys(patch).some((key) => !["status", "steps", "checklist"].includes(key))) fail(400, "Invalid spec update");
  if (Object.hasOwn(patch, "status") && !SPEC_STATUSES.includes(patch.status)) fail(400, "Invalid spec status");
  return mutateV2(base, id, version, (current) => {
    const index = specIndex(current, specId);
    const previous = current.specs[index];
    // Confirmed acceptance belongs to the user: an agent may only tick existing items.
    if (by === "agent" && Object.hasOwn(patch, "checklist")) frozenChecklist(previous.checklist, patch.checklist);
    const spec = applyEditRules(previous, normalizeSpec({ ...previous, ...patch }), patch);
    // Changed work or acceptance invalidates an earlier completion.
    if (previous.status === "completed" && !Object.hasOwn(patch, "status") && unfinished(spec)) spec.status = "in_progress";
    if (spec.status === "completed") requireFinished(spec);
    const specs = current.specs.map((item, at) => at === index ? spec : item);
    const done = specs.every((item) => item.status === "completed" && !unfinished(item));
    // Finished work waits for the user's final acceptance (completeTask); an already accepted
    // task stays completed while it remains finished.
    let status = current.status;
    if (done) status = status === "completed" ? "completed" : "review";
    else if (status === "completed" || status === "review" || (status === "planned" && specs.some((item) => item.status !== "pending"))) status = "in_progress";
    return { ...current, specs, status, stage: status === "completed" ? "done" : "implementation" };
  });
}
function frozenChecklist(previous, next) {
  const message = "验收项由用户确认，Agent 只能勾选或取消已有验收项，不能修改、增加或删除";
  if (!Array.isArray(next) || next.length !== previous.length) fail(403, message);
  const prior = new Map(previous.map((item) => [item.id, item.text]));
  const seen = new Set();
  for (const item of next) {
    if (!item || typeof item !== "object" || !prior.has(item.id) || prior.get(item.id) !== item.text || seen.has(item.id)) fail(403, message);
    seen.add(item.id);
  }
}
// The user's final acceptance of a task the agents finished (status review).
function completeTask(base, id, version) {
  return mutateV2(base, id, version, (current) => {
    if (current.status !== "review") fail(400, "只有待验收的任务可以确认完成");
    if (current.specs.some((spec) => spec.status !== "completed" || unfinished(spec))) fail(400, "确认完成前，所有子 Spec 需要完成且验收项全部通过");
    const decision = { at: new Date().toISOString(), kind: "confirm", detail: "用户确认任务完成", by: "user" };
    return { ...current, status: "completed", stage: "done", decisions: [...current.decisions, decision] };
  });
}
function setSpecDoor(base, id, version, specId, door, by) {
  actor(by);
  if (!DOORS.includes(door)) fail(400, "Invalid door");
  return mutateV2(base, id, version, (current) => {
    const index = specIndex(current, specId);
    const spec = current.specs[index];
    if (spec.door === door) return current;
    if (by === "agent" && door === "two-way") fail(403, "只有用户可以把单向门降为双向门");
    const decision = { at: new Date().toISOString(), kind: "door", specId, detail: `${spec.door} → ${door}`, by };
    return { ...current, specs: current.specs.map((item, at) => at === index ? { ...item, door, doorSetBy: by === "user" ? "user" : "ai" } : item), decisions: [...current.decisions, decision] };
  });
}

module.exports = { STATUSES, DOCUMENTS, MAX_TASKS, DOORS, TEST_KINDS, normalize, normalizeV2, serialize, load, list, update, updateSpec, setSpecDoor, completeTask, readDocument, writeDocument, linkSession, taskDirectory };
