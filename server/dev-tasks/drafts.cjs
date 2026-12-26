"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

// Alignment drafts (dev-tasks/drafts/<id>/draft.json + draft.md): lifecycle only.
// Copied with the core to <project>/dev-tasks/tool/.
const fs = require("node:fs");
const path = require("node:path");
const { fail, hash, newId, segment, text, safeDirectory, read, atomic, lock } = require("./fsutil.cjs");
const { normalizeRoles, readConfig } = require("./config.cjs");
const tasks = require("./tasks.cjs");

const DRAFT_STATES = ["aligning", "planning", "reviewing", "awaiting_confirmation", "confirmed", "abandoned"];
const MAX_DRAFTS = 200;
const TEMPLATE = "# 决策\n\n## 待定问题\n\n## 术语\n\n## 非目标\n";
// awaiting_confirmation is entered only through planReady; the user can send a
// plan back to the reviewer or the author from there.
const FORWARD = { aligning: ["planning"], planning: ["reviewing"], reviewing: ["planning"], awaiting_confirmation: ["reviewing", "planning"] };
const HASH = /^[a-f0-9]{64}$/;

const draftsDirectory = (base) => path.join(base.directory, "drafts");
function draftFolder(base, id) {
  const folder = path.join(draftsDirectory(base), segment(id));
  if (!safeDirectory(draftsDirectory(base)) || !safeDirectory(folder)) fail(404, "Draft not found");
  return folder;
}
function mainSession(session) {
  if (!session || session.engine !== "pi") fail(400, "Invalid main session");
  const id = text(session.id, "session ID", 200);
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) fail(400, "Invalid session ID");
  return { engine: "pi", id };
}
function normalize(value, id) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.schemaVersion !== 1 || value.id !== id) fail(400, "Unsupported or malformed draft.json");
  if (!DRAFT_STATES.includes(value.state)) fail(400, "Invalid draft state");
  if (![value.createdAt, value.updatedAt].every((date) => typeof date === "string" && date.length <= 40 && Number.isFinite(Date.parse(date)))) fail(400, "Invalid draft dates");
  const record = { schemaVersion: 1, id, title: text(value.title, "draft title", 120), state: value.state, mainSession: mainSession(value.mainSession), roles: normalizeRoles(value.roles) };
  // A revision draft (phase 3) revises an existing task; confirming it updates that task.
  if (value.revisionOf !== undefined) record.revisionOf = segment(value.revisionOf);
  if (value.taskId !== undefined) record.taskId = segment(value.taskId);
  // The person's choice, made after the alignment is clear, to leave the rest to the agents ("hands-off"): the plan is
  // confirmed from the recommended answers, one-way specs are approved after their review and the task completes itself.
  if (value.autonomy === "hands-off") record.autonomy = "hands-off";
  for (const key of ["planVersion", "reviewVersion"]) {
    if (value[key] === undefined) continue;
    if (typeof value[key] !== "string" || !HASH.test(value[key])) fail(400, `Invalid ${key}`);
    record[key] = value[key];
  }
  record.createdAt = value.createdAt;
  record.updatedAt = value.updatedAt;
  return record;
}
function load(base, id) {
  const content = read(path.join(draftFolder(base, id), "draft.json"));
  let parsed;
  try { parsed = JSON.parse(content); } catch { fail(400, "draft.json is not valid JSON"); }
  return { ...normalize(parsed, id), version: hash(content) };
}
function save(base, record) {
  const rest = { ...record };
  delete rest.version;
  const content = JSON.stringify(rest, null, 2) + "\n";
  atomic(path.join(draftFolder(base, record.id), "draft.json"), content);
  return { ...rest, version: hash(content) };
}

// Creates a draft folder (inside the lock): draft.md from `markdown`, draft.json from `fields`.
function createDraft(base, fields, markdown) {
  const parent = draftsDirectory(base);
  safeDirectory(parent, true);
  if (fs.readdirSync(parent, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length >= MAX_DRAFTS) fail(409, "This project has reached the 200-draft limit");
  const id = newId(fields.title);
  const now = new Date().toISOString();
  fs.mkdirSync(path.join(parent, id), { mode: 0o700 });
  try {
    atomic(path.join(parent, id, "draft.md"), markdown);
    return save(base, { schemaVersion: 1, id, ...fields, state: "aligning", createdAt: now, updatedAt: now });
  } catch (error) { fs.rmSync(path.join(parent, id), { recursive: true, force: true }); throw error; }
}
function startDraft(base, input) {
  const title = text(input && input.title, "draft title", 120);
  const session = mainSession(input && input.mainSession);
  return lock(base, () => createDraft(base, { title, mainSession: session, roles: readConfig(base).roles }, TEMPLATE));
}
const isOpen = (draft) => draft.state !== "confirmed" && draft.state !== "abandoned";
/**
 * The user's "改需求" on a running task (web PATCH only): a revision draft (`revisionOf`) seeded with
 * the task's requirements, owned by the task's main chat with the task's roles, and the task paused
 * (`paused.reason` revision, naming the draft) until the revision is confirmed or abandoned.
 */
function startRevision(base, taskId, version) {
  return lock(base, () => {
    const task = tasks.load(base, taskId);
    if (typeof version !== "string" || task.version !== version) fail(409, "任务已被其他会话修改，请刷新后重试");
    if (task.schemaVersion !== 2) fail(400, "只有按子 Spec 跟踪的任务可以修订需求");
    if (tasks.ENDED.includes(task.status)) fail(409, `${tasks.closedMessage(task)}，不能再修订需求`);
    // A revision pause whose draft is gone (a failed cleanup) does not block a new revision.
    if (list(base).some((draft) => draft.revisionOf === task.id && isOpen(draft))) fail(409, "这个任务已有未完成的需求修订：先确认或放弃它");
    const requirements = read(path.join(tasks.taskDirectory(base, task.id), "requirements.md"), true) ?? TEMPLATE;
    const draft = createDraft(base, { title: `Revision · ${task.title}`.slice(0, 120), mainSession: task.mainSession, roles: normalizeRoles(task.roles), revisionOf: task.id }, requirements);
    try {
      const at = new Date().toISOString();
      // The user's or the budget's pause survives the revision (restored when it ends); a stale
      // revision pause (its draft gone) passes on the pause it had replaced.
      const prior = task.paused?.reason === "revision" ? task.paused.prior ?? null : task.paused ? { reason: task.paused.reason, at: task.paused.at } : null;
      tasks.saveV2(base, task.id, { ...task, paused: { reason: "revision", draftId: draft.id, prior, at },
        decisions: tasks.addDecision(task.decisions, { at, kind: "revise", detail: `用户开始修订需求（草稿 ${draft.id}）`, by: "user" }) });
    } catch (error) { fs.rmSync(draftFolder(base, draft.id), { recursive: true, force: true }); throw error; }
    return draft;
  });
}
function list(base) {
  const parent = draftsDirectory(base);
  if (!base.exists || !safeDirectory(parent)) return [];
  const drafts = [];
  for (const entry of fs.readdirSync(parent, { withFileTypes: true }).filter((item) => !item.name.startsWith(".") && item.isDirectory()).slice(0, MAX_DRAFTS)) {
    try { drafts.push(load(base, entry.name)); } catch { /* skip malformed drafts */ }
  }
  return drafts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
}
function mutate(base, id, version, change) {
  return lock(base, () => {
    const current = load(base, id);
    if (current.version !== version) fail(409, "Draft changed; reload and retry");
    return save(base, { ...change(current), updatedAt: new Date().toISOString() });
  });
}
function allowed(from, to) {
  if (to === "abandoned") return from !== "confirmed" && from !== "abandoned";
  return (FORWARD[from] || []).includes(to);
}
// A draft starts under a placeholder name because the goal is not known yet. Alignment ends with the goal agreed,
// so a draft cannot leave it (plan, review) while it still carries a placeholder name.
const PLACEHOLDER_TITLE = /待明确|未命名|^\s*需求对齐|^\s*新任务\s*$|^\s*untitled/i;
const placeholderTitle = (title) => PLACEHOLDER_TITLE.test(title);
const TITLE_REQUIRED = "对齐已完成就该有任务名：先用 dev_task_draft_state {draftId, version, title} 给任务起一个具体的名字，再进入方案阶段";
function setDraftState(base, id, version, state, byUser = false) {
  if (!DRAFT_STATES.includes(state)) fail(400, "Invalid draft state");
  if (state === "confirmed") fail(400, "A draft can only be confirmed by the user's confirmation");
  return mutate(base, id, version, (current) => {
    if (!allowed(current.state, state)) fail(400, `Cannot move a draft from ${current.state} to ${state}`);
    if (current.state === "aligning" && state !== "abandoned" && placeholderTitle(current.title)) fail(409, TITLE_REQUIRED);
    // A revision draft holds its task paused: only the user ends it (abandonDraft).
    if (state === "abandoned" && current.revisionOf && !byUser) fail(403, "需求修订草稿只能由用户在任务卡片中放弃");
    // Leaving awaiting_confirmation unpins the plan/review: planReady must run again.
    const next = { ...current, state };
    delete next.planVersion;
    delete next.reviewVersion;
    return next;
  });
}
// Starting a plan role is itself the stage change: running the author means planning, running the reviewer means
// plan review, whether or not the model remembered to call dev_task_draft_state first.
function enterRoleStage(base, id, role) {
  const target = role === "reviewer" ? "reviewing" : "planning";
  const current = load(base, id);
  if (current.state === target) return current;
  const steps = current.state === "aligning" && target === "reviewing" ? ["planning", "reviewing"] : [target];
  let draft = current;
  for (const state of steps) {
    if (!allowed(draft.state, state)) return draft;
    draft = setDraftState(base, id, draft.version, state);
  }
  return draft;
}
// The alignment record the chat keeps in draft.md (decisions so far); null until the chat wrote it.
function readAlignment(base, id) {
  load(base, id);
  return read(path.join(draftFolder(base, id), "draft.md"), true);
}
// The draft starts with a placeholder title; the chat names it once the goal is clear.
function setDraftTitle(base, id, version, title) {
  const value = text(title, "draft title", 120);
  if (placeholderTitle(value)) fail(400, "Replace the placeholder with a specific task name.");
  return mutate(base, id, version, (current) => {
    if (current.state === "confirmed" || current.state === "abandoned") fail(400, "This draft is closed");
    return { ...current, title: value };
  });
}
/** The user's hands-off choice (web PATCH only: neither the CLI nor the Pi extension can set it). */
function setDraftAutonomy(base, id, version, autonomy) {
  if (!["manual", "hands-off"].includes(autonomy)) fail(400, "autonomy must be manual or hands-off");
  return mutate(base, id, version, (current) => {
    if (current.state === "confirmed" || current.state === "abandoned") fail(400, "This draft is closed");
    if (current.revisionOf) fail(400, "需求修订由你确认，不能设为无人介入");
    const next = { ...current };
    if (autonomy === "hands-off") next.autonomy = "hands-off"; else delete next.autonomy;
    return next;
  });
}
function setDraftRoles(base, id, version, roles) {
  const next = normalizeRoles(roles);
  return mutate(base, id, version, (current) => {
    if (current.state === "confirmed" || current.state === "abandoned") fail(400, "This draft is closed");
    return { ...current, roles: next };
  });
}
// The user's abandon: state check, deletion and the end of a revision pause in one lock.
function abandonDraft(base, id, version) {
  return lock(base, () => {
    const current = load(base, id);
    if (current.version !== version) fail(409, "Draft changed; reload and retry");
    if (!allowed(current.state, "abandoned")) fail(400, `Cannot move a draft from ${current.state} to abandoned`);
    const record = { ...current, state: "abandoned", updatedAt: new Date().toISOString() };
    delete record.version;
    delete record.planVersion;
    delete record.reviewVersion;
    fs.rmSync(draftFolder(base, id), { recursive: true, force: true });
    if (record.revisionOf) endRevisionPause(base, record.revisionOf, id);
    return record;
  });
}
// An abandoned revision draft ends its task's revision pause (inside the lock). A task that is closed,
// gone, or paused for another reason (or by another draft) is left as it is.
function endRevisionPause(base, taskId, draftId) {
  let task;
  try { task = tasks.load(base, taskId); } catch { return; }
  if (task.schemaVersion !== 2 || tasks.ENDED.includes(task.status) || task.paused?.reason !== "revision" || task.paused.draftId !== draftId) return;
  const at = new Date().toISOString();
  tasks.saveV2(base, taskId, { ...task, paused: tasks.restorePause(task, at), decisions: tasks.addDecision(task.decisions, { at, kind: "revise", detail: `用户放弃了需求修订（草稿 ${draftId}）`, by: "user" }) });
}

// ---- Plan (drafts/<id>/plan.json, written by the author agent) ----
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const SEGMENT = /^[a-z0-9][a-z0-9_-]{0,89}$/;
const FILE_ACTIONS = ["create", "modify", "test"];

function validatePlan(plan) {
  const errors = [];
  const str = (value, name, limit, empty = false) => {
    if (typeof value !== "string" || value.length > limit || (!empty && !value.trim())) errors.push(`${name} 无效：需要${empty ? "" : "非空"}文本，最多 ${limit} 字符`);
  };
  const list = (value, name, min, max) => {
    if (Array.isArray(value) && value.length >= min && value.length <= max) return true;
    errors.push(`${name} 需要 ${min}–${max} 项`);
    return false;
  };
  const strings = (value, name, min, max, limit) => { if (list(value, name, min, max)) value.forEach((item, index) => str(item, `${name}[${index}]`, limit)); };
  if (!isObject(plan)) return ["方案必须是 JSON 对象"];
  if (plan.schemaVersion !== 1) errors.push("schemaVersion 必须为 1");
  if (!["small", "full"].includes(plan.size)) errors.push("size 必须为 small 或 full");
  if (!list(plan.specs, "specs", 1, 20)) return errors;
  if ((plan.size === "small") !== (plan.specs.length === 1)) errors.push("size 为 small 当且仅当恰好 1 个子 Spec");
  const ids = new Set();
  plan.specs.forEach((spec, index) => {
    const at = `specs[${index}]`;
    if (!isObject(spec)) { errors.push(`${at} 必须是对象`); return; }
    if (typeof spec.id !== "string" || !SEGMENT.test(spec.id)) errors.push(`${at}.id 无效`);
    else if (ids.has(spec.id)) errors.push(`子 Spec ID ${spec.id} 重复`);
    else ids.add(spec.id);
    // docs / docs-<n> belong to the server's documentation sub-spec, whatever the plan's docs.
    if (typeof spec.id === "string" && DOCS_ID.test(spec.id)) errors.push(`子 Spec ID ${spec.id} 保留给服务器追加的文档子 Spec，请换一个`);
    // final-fix / final-fix-<n> belong to the final review's fix spec (addFixSpec).
    if (typeof spec.id === "string" && FIX_ID.test(spec.id)) errors.push(`子 Spec ID ${spec.id} 保留给整体审查的修复子 Spec，请换一个`);
    // A spec's kind is assigned by the server (code; docs/fix specs are added by the server itself).
    if (Object.hasOwn(spec, "kind")) errors.push(`${typeof spec.id === "string" ? spec.id : at}.kind 不能由方案指定：子 Spec 类型由服务器决定`);
    const name = typeof spec.id === "string" ? spec.id : at;
    str(spec.title, `${name}.title`, 120);
    str(spec.position, `${name}.position`, 500, true);
    str(spec.goal, `${name}.goal`, 4000);
    str(spec.scope, `${name}.scope`, 4000);
    strings(spec.acceptance, `${name}.acceptance`, 1, 8, 500);
    strings(spec.steps, `${name}.steps`, 1, 12, 500);
    if (list(spec.files, `${name}.files`, 0, 200)) spec.files.forEach((file, i) => {
      if (!isObject(file) || !FILE_ACTIONS.includes(file.action)) errors.push(`${name}.files[${i}] 需要 path 与 action（create/modify/test）`);
      else str(file.path, `${name}.files[${i}].path`, 300);
    });
    if (!isObject(spec.interfaces)) errors.push(`${name}.interfaces 需要 consumes 与 produces`);
    else for (const key of ["consumes", "produces"]) strings(spec.interfaces[key], `${name}.interfaces.${key}`, 0, 50, 500);
    strings(spec.constraints, `${name}.constraints`, 0, 50, 500);
    strings(spec.reviewFocus, `${name}.reviewFocus`, 0, 50, 500);
    // Optional files the sub-agents get inlined (bounded) in their brief: conventions, interfaces, examples.
    if (spec.context !== undefined && list(spec.context, `${name}.context`, 0, 20)) {
      const seenContext = new Set();
      spec.context.forEach((item, i) => {
        if (!isObject(item)) { errors.push(`${name}.context[${i}] 需要 path 与 reason`); return; }
        str(item.path, `${name}.context[${i}].path`, 300);
        str(item.reason, `${name}.context[${i}].reason`, 300);
        const bare = typeof item.path === "string" ? item.path.replace(/\/$/, "") : "";
        if (typeof item.path === "string" && item.path.trim() && !docsPathOk(bare)) errors.push(`${name}.context[${i}].path 无效：需要仓库内的相对路径（不含 .、.. 或空段，不在 dev-tasks/ 下）`);
        else if (seenContext.has(item.path)) errors.push(`${name}.context 路径 ${item.path} 重复`);
        seenContext.add(item.path);
      });
    }
    if (!tasks.DOORS.includes(spec.door)) errors.push(`${name}.door 必须为 one-way 或 two-way`);
    str(spec.doorReason, `${name}.doorReason`, 500);
    list(spec.dependsOn, `${name}.dependsOn`, 0, 20);
    if (!list(spec.testCases, `${name}.testCases`, 1, 12)) return;
    const caseIds = new Set();
    const covered = new Set();
    spec.testCases.forEach((item, i) => {
      const where = `${name}.testCases[${i}]`;
      if (!isObject(item)) { errors.push(`${where} 必须是对象`); return; }
      if (typeof item.id !== "string" || !SEGMENT.test(item.id) || caseIds.has(item.id)) errors.push(`${where}.id 无效或重复`);
      caseIds.add(item.id);
      const count = Array.isArray(spec.acceptance) ? spec.acceptance.length : 0;
      if (!Number.isSafeInteger(item.acceptance) || item.acceptance < 0 || item.acceptance >= count) errors.push(`${where}.acceptance 必须是 acceptance 的有效索引`);
      else covered.add(item.acceptance);
      for (const key of ["given", "when", "then"]) str(item[key], `${where}.${key}`, 500);
      if (!tasks.TEST_KINDS.includes(item.kind)) errors.push(`${where}.kind 必须为 unit、api 或 browser`);
      str(item.file, `${where}.file`, 300);
    });
    if (Array.isArray(spec.acceptance)) spec.acceptance.forEach((_, i) => { if (!covered.has(i)) errors.push(`${name}.acceptance[${i}] 没有测试用例覆盖`); });
  });
  const specs = plan.specs.filter((spec) => isObject(spec) && ids.has(spec.id));
  const depends = new Map(specs.map((spec) => [spec.id, Array.isArray(spec.dependsOn) ? spec.dependsOn : []]));
  for (const [id, deps] of depends) for (const dep of deps) {
    if (dep === id) errors.push(`${id} 不能依赖自身`);
    else if (!depends.has(dep)) errors.push(`${id} 依赖不存在的子 Spec ${String(dep)}`);
  }
  // Report each dependency cycle once.
  const state = new Map();
  const visit = (id, trail) => {
    state.set(id, "visiting");
    for (const dep of depends.get(id)) {
      if (!depends.has(dep) || dep === id) continue;
      if (state.get(dep) === "visiting") errors.push(`依赖存在环：${[...trail.slice(trail.indexOf(dep)), dep].join(" → ")}`);
      else if (!state.has(dep)) visit(dep, [...trail, dep]);
    }
    state.set(id, "done");
  };
  for (const id of depends.keys()) if (!state.has(id)) visit(id, [id]);
  const reaches = (from, to, seen = new Set()) => (depends.get(from) || []).some((dep) => dep === to || (!seen.has(dep) && seen.add(dep) && reaches(dep, to, seen)));
  const writers = new Map();
  for (const spec of specs) for (const file of Array.isArray(spec.files) ? spec.files : []) {
    if (!isObject(file) || typeof file.path !== "string" || (file.action !== "create" && file.action !== "modify")) continue;
    const owners = writers.get(file.path) || [];
    if (!owners.includes(spec.id)) owners.push(spec.id);
    writers.set(file.path, owners);
  }
  for (const [file, owners] of writers) for (let i = 0; i < owners.length; i++) for (let j = i + 1; j < owners.length; j++) {
    const [a, b] = [owners[i], owners[j]];
    if (!reaches(a, b) && !reaches(b, a)) errors.push(`${file} 被 ${a} 与 ${b} 同时修改但没有先后依赖`);
  }
  if (list(plan.conflicts, "conflicts", 0, 50)) plan.conflicts.forEach((item, i) => {
    if (!isObject(item) || !Array.isArray(item.specIds) || item.specIds.some((id) => !depends.has(id))) { errors.push(`conflicts[${i}] 需要 path、已有的 specIds 与 note`); return; }
    str(item.path, `conflicts[${i}].path`, 300);
    str(item.note, `conflicts[${i}].note`, 2000, true);
  });
  if (list(plan.docs, "docs", 0, 50)) {
    const seen = new Set();
    plan.docs.forEach((item, i) => {
      if (!isObject(item)) { errors.push(`docs[${i}] 需要 path 与 change`); return; }
      str(item.path, `docs[${i}].path`, 300);
      if (typeof item.path === "string" && item.path.trim() && !docsPathOk(item.path)) errors.push(`docs[${i}].path 无效：需要仓库内的相对路径（不含 .、.. 或空段，不在 dev-tasks/ 下）`);
      else if (seen.has(item.path)) errors.push(`docs 路径 ${item.path} 重复`);
      seen.add(item.path);
      str(item.change, `docs[${i}].change`, 2000);
      if (item.door !== undefined && !tasks.DOORS.includes(item.door)) errors.push(`docs[${i}].door 必须为 one-way 或 two-way`);
      if (item.action !== undefined && !DOCS_ACTIONS.includes(item.action)) errors.push(`docs[${i}].action 必须为 create 或 modify`);
    });
    // Full plans with docs get the synthetic docs sub-spec at confirmation (docsPlanSpec).
    if (plan.size === "full" && plan.docs.length) {
      if (plan.specs.length >= 20) errors.push("加上自动追加的文档子 Spec 后会超过 20 个子 Spec：请合并子 Spec 或减少 docs");
    }
  }
  // Optional: plans written before phase 2 have no checks (their tasks ask the user later).
  if (plan.checks !== undefined) errors.push(...tasks.checksErrors(plan.checks));
  return errors;
}

// ---- The documentation sub-spec (phase 4) ----
// Full-size plans with docs get one more spec at confirmation: id `docs` (a revision that must
// change a merged one adds `docs-2`, `docs-3`, …), depending on every other spec, without tests.
const DOCS_ID = /^docs(-[0-9]+)?$/;
const FIX_ID = /^final-fix(-[0-9]+)?$/;
const DOCS_ACTIONS = ["create", "modify"];
const DOCS_TITLE = "Update documentation";
// The docs sub-specs this module built (never a plan.json object): the only specs recorded as kind docs.
const DOCS_SPECS = new WeakSet();
const kindOf = (spec) => DOCS_SPECS.has(spec) ? "docs" : "code";
/** A plan.docs path: relative to the repository top level, no ./../empty segments, not under dev-tasks/. */
function docsPathOk(value) {
  if (path.isAbsolute(value) || /^[A-Za-z]:/.test(value) || value.includes("\\")) return false;
  const parts = value.split("/");
  return parts.every((part) => part !== "" && part !== "." && part !== "..") && parts[0] !== "dev-tasks";
}
// AGENTS.md and docs/ are always two-way; another path's entry may ask for a one-way door explicitly.
const standardDoc = (file) => file === "AGENTS.md" || file.endsWith("/AGENTS.md") || file.startsWith("docs/");
const hasDocs = (plan) => plan.size === "full" && Array.isArray(plan.docs) && plan.docs.length > 0;
const clipText = (value, max) => value.length > max ? `${value.slice(0, max - 1)}…` : value;
/** The docs sub-spec in plan-spec shape (rendered and recorded like any other plan spec). */
function docsPlanSpec(plan, id) {
  const entries = plan.docs;
  const oneWay = entries.filter((item) => !standardDoc(item.path) && item.door === "one-way").map((item) => item.path);
  const spec = {
    id, title: DOCS_TITLE,
    position: "所有其他子 Spec 合并之后，按已合并的代码更新正式文档；不写测试。",
    goal: "让正式文档与已合并的代码一致，完成方案中的每一条文档条目。",
    scope: entries.map((item) => `- \`${item.path}\`（${item.action ?? "modify"}）：${item.change}`).join("\n"),
    acceptance: entries.map((item) => clipText(`Updated ${item.path} — ${item.change}`, 500)),
    steps: ["Check each spec and the merged code against the documentation", "Update only the documentation files listed in the plan", "Commit documentation changes"],
    files: entries.map((item) => ({ path: item.path, action: item.action ?? "modify" })),
    interfaces: { consumes: [], produces: [] },
    constraints: ["只修改列出的文档路径，不改代码、测试或 dev-tasks/", "依据已合并的代码核对事实，不写未实现的行为", "遵循项目现有的文档写法与 AGENTS.md"],
    reviewFocus: ["文档与合并后的代码一致", "每条文档条目都已覆盖", "符合项目文档写法"],
    door: oneWay.length ? "one-way" : "two-way",
    doorReason: oneWay.length ? `方案把这些文档标为单向门：${oneWay.join("、")}` : "只改文档，可以随时修改",
    dependsOn: plan.specs.map((item) => item.id), testCases: [],
  };
  DOCS_SPECS.add(spec);
  return spec;
}

function readPlan(base, id) {
  const content = read(path.join(draftFolder(base, id), "plan.json"), true);
  if (content === null) return { plan: null, version: null, errors: ["还没有方案（plan.json）"] };
  let plan;
  try { plan = JSON.parse(content); } catch { return { plan: null, version: hash(content), errors: ["plan.json 不是合法 JSON"] }; }
  return { plan, version: hash(content), errors: validatePlan(plan) };
}

// ---- Review rounds (drafts/<id>/review.json, cumulative) ----
const SEVERITIES = ["critical", "important", "minor"];
const MAX_ROUNDS = 3;
const reviewFile = (base, id) => path.join(draftFolder(base, id), "review.json");
// The stored file is re-validated round by round with the same rules as new
// rounds, so a hand edit cannot smuggle in a shape the gate never accepted.
function readReview(base, id) {
  const content = read(reviewFile(base, id), true);
  if (content === null) return { review: { schemaVersion: 1, rounds: [] }, version: null };
  let parsed;
  try { parsed = JSON.parse(content); } catch { fail(400, "review.json is not valid JSON"); }
  if (!isObject(parsed) || !Array.isArray(parsed.rounds) || parsed.rounds.length > MAX_ROUNDS) fail(400, "Malformed review.json: expected { rounds: [...] } with at most 3 rounds");
  const rounds = [];
  for (const [index, round] of parsed.rounds.entries()) {
    try { rounds.push(normalizeRound(round, rounds, true)); }
    catch (error) { fail(400, `Malformed review.json: round ${index + 1}: ${error.message}`); }
  }
  return { review: { schemaVersion: 1, rounds }, version: hash(content) };
}
function normalizeRound(input, rounds, stored = false) {
  if (!isObject(input)) fail(400, "Invalid review round");
  if (!Number.isSafeInteger(input.round) || input.round < 1 || input.round > MAX_ROUNDS) fail(400, `方案评审最多 ${MAX_ROUNDS} 轮`);
  if (input.round !== rounds.length + 1) fail(400, `下一轮评审应为第 ${rounds.length + 1} 轮`);
  if (stored && (typeof input.at !== "string" || input.at.length > 40 || !Number.isFinite(Date.parse(input.at)))) fail(400, "Invalid review date");
  // Verdicts and replies may only refer to issues raised in earlier rounds.
  const previous = new Set(rounds.flatMap((round) => round.issues.map((issue) => issue.id)));
  const known = new Set(previous);
  const array = (value, name, max) => { if (!Array.isArray(value) || value.length > max) fail(400, `Invalid ${name}`); return value; };
  const earlier = (issueId) => { if (!previous.has(issueId)) fail(400, `Unknown review issue ${String(issueId)}`); return issueId; };
  const verdicts = array(input.verdicts, "verdicts", 200).map((item) => {
    if (!isObject(item) || typeof item.resolved !== "boolean") fail(400, "Invalid verdict");
    return { issueId: earlier(item.issueId), resolved: item.resolved };
  });
  const issues = array(input.issues, "issues", 100).map((item) => {
    if (!isObject(item) || !SEVERITIES.includes(item.severity) || !["plan", "tests"].includes(item.target)) fail(400, "Invalid review issue");
    const id = segment(item.id);
    if (known.has(id)) fail(400, `Duplicate review issue ${id}`);
    known.add(id);
    const issue = { id, severity: item.severity, target: item.target };
    if (item.specId !== undefined) issue.specId = segment(item.specId);
    return { ...issue, text: text(item.text, "review issue", 2000) };
  });
  const replies = array(input.replies ?? [], "replies", 200).map((item) => {
    if (!isObject(item) || !["changed", "rebutted"].includes(item.action)) fail(400, "Invalid reply");
    return { issueId: earlier(item.issueId), action: item.action, note: text(item.note, "reply", 2000) };
  });
  return { round: input.round, at: stored ? input.at : new Date().toISOString(), verdicts, issues, replies };
}
// Disputes: critical/important issues whose latest verdict is not "resolved".
function disputesOf(review) {
  const issues = new Map(), resolved = new Map(), replies = new Map();
  for (const round of review.rounds) {
    for (const issue of round.issues || []) issues.set(issue.id, issue);
    for (const verdict of round.verdicts || []) resolved.set(verdict.issueId, verdict.resolved);
    for (const reply of round.replies || []) replies.set(reply.issueId, { action: reply.action, note: reply.note });
  }
  return [...issues.values()].filter((issue) => issue.severity !== "minor" && resolved.get(issue.id) !== true).map((issue) => {
    const dispute = { id: issue.id, severity: issue.severity, text: issue.text };
    if (replies.has(issue.id)) dispute.lastReply = replies.get(issue.id);
    return dispute;
  });
}
function recordReview(base, id, version, input) {
  return mutate(base, id, version, (current) => {
    if (current.state !== "reviewing") fail(409, "Only a draft under review accepts review rounds");
    const { review } = readReview(base, id);
    review.rounds.push(normalizeRound(input, review.rounds));
    atomic(reviewFile(base, id), JSON.stringify(review, null, 2) + "\n");
    return current;
  });
}
function loadPlan(base, id) {
  load(base, id);
  const { plan, version, errors } = readPlan(base, id);
  const { review } = readReview(base, id);
  return { plan, planVersion: version, errors, review, disputes: disputesOf(review) };
}
function planReady(base, id, version) {
  return lock(base, () => {
    const current = load(base, id);
    if (current.version !== version) fail(409, "Draft changed; reload and retry");
    if (current.state !== "reviewing") fail(409, "Only a draft under review can be submitted for confirmation");
    const plan = readPlan(base, id);
    const { review, version: reviewVersion } = readReview(base, id);
    const errors = [...plan.errors];
    if (!review.rounds.length) errors.push("至少需要一轮方案评审");
    if (errors.length) return { draft: current, errors, disputes: [] };
    // Pin both files: the user confirms exactly this plan and these disputes.
    const draft = save(base, { ...current, state: "awaiting_confirmation", planVersion: plan.version, reviewVersion, updatedAt: new Date().toISOString() });
    return { draft, errors: [], disputes: disputesOf(review) };
  });
}

// ---- Markdown renderers ----
const bullets = (items, empty = "- 无") => items.length ? items.map((item) => `- ${item}`).join("\n") : empty;
function renderSpec(spec, door) {
  const cases = spec.testCases.map((item) => `### ${item.id} · ${item.kind} · \`${item.file}\`\n\n- 验收：${item.acceptance + 1}. ${spec.acceptance[item.acceptance]}\n- Given：${item.given}\n- When：${item.when}\n- Then：${item.then}`);
  return [
    `# ${spec.title}`, "",
    `- ID：${spec.id}`, `- 门类：${door}（${spec.doorReason}）`, `- 依赖：${spec.dependsOn.join("、") || "无"}`, "",
    "## 在整体中的位置", "", spec.position || "（未说明）", "",
    "## 目标", "", spec.goal, "", "## 范围", "", spec.scope, "",
    "## 验收标准", "", spec.acceptance.map((item, i) => `${i + 1}. ${item}`).join("\n"), "",
    "## 开发步骤", "", spec.steps.map((item, i) => `${i + 1}. ${item}`).join("\n"), "",
    "## 文件", "", bullets(spec.files.map((file) => `\`${file.path}\`（${file.action}）`)), "",
    "## 接口", "", "### 依赖", "", bullets(spec.interfaces.consumes), "", "### 产出", "", bullets(spec.interfaces.produces), "",
    "## 约束", "", bullets(spec.constraints), "", "## 评审重点", "", bullets(spec.reviewFocus), "",
    ...(spec.context?.length ? ["## 上下文", "", bullets(spec.context.map((item) => `\`${item.path}\`：${item.reason}`)), ""] : []),
    "## 测试用例", "", kindOf(spec) === "docs" ? "文档子 Spec 没有测试用例：不做红灯验证、测试审查与绿灯验证。" : cases.join("\n\n"), "",
  ].join("\n");
}
const SEVERITY_LABEL = { critical: "严重", important: "重要", minor: "次要" };
function renderReview(review, disputes, rulings) {
  const out = ["# 方案评审记录", ""];
  if (!review.rounds.length) out.push("没有评审记录。", "");
  for (const round of review.rounds) {
    out.push(`## 第 ${round.round} 轮`, "", "### 意见", "", bullets(round.issues.map((issue) => `**${issue.id}**（${SEVERITY_LABEL[issue.severity]} · ${issue.target}${issue.specId ? ` · ${issue.specId}` : ""}）${issue.text}`)), "");
    out.push("### 作者回复", "", bullets(round.replies.map((reply) => `${reply.issueId} ${reply.action === "changed" ? "已改" : "反驳"}：${reply.note}`)), "");
    out.push("### 评审判定", "", bullets(round.verdicts.map((verdict) => `${verdict.issueId} ${verdict.resolved ? "已解决" : "未解决"}`)), "");
  }
  out.push("## 分歧与用户裁决", "");
  if (!disputes.length) out.push("没有未解决的分歧。", "");
  for (const dispute of disputes) {
    out.push(`- **${dispute.id}**（${SEVERITY_LABEL[dispute.severity]}）${dispute.text}`);
    if (dispute.lastReply) out.push(`  - 作者最后回复：${dispute.lastReply.action === "changed" ? "已改" : "反驳"}：${dispute.lastReply.note}`);
    out.push(`  - 用户裁决：${rulings[dispute.id]}`);
  }
  return out.join("\n") + "\n";
}
const DOCUMENT_TEMPLATES = { research: "# 调研\n", progress: "# 进度\n", summary: tasks.SUMMARY_TEMPLATE };

// ---- User confirmation: draft → v2 task ----
function record(value, name, keys, check) {
  if (value === undefined) value = {};
  if (!isObject(value)) fail(400, `Invalid ${name}`);
  for (const [key, item] of Object.entries(value)) {
    if (!keys.has(key)) fail(400, `${name} 引用了未知项 ${key}`);
    check(item, key);
  }
  return value;
}
/**
 * Validates the user's confirmation of a draft's pinned plan (inside the lock): the draft version,
 * the plan/review pins from planReady, door choices, one-way test approvals and dispute rulings.
 */
function confirmation(base, id, version, input) {
  if (!isObject(input)) fail(400, "Invalid confirmation");
  const current = load(base, id);
  if (current.version !== version) fail(409, "Draft changed; reload and retry");
  if (current.state !== "awaiting_confirmation") fail(409, "Only a draft awaiting confirmation can be confirmed");
  const { plan, version: planVersion, errors } = readPlan(base, id);
  // Compare raw bytes first so even an unreadable edit reports the same conflict.
  const reviewContent = read(reviewFile(base, id), true);
  const reviewChanged = !current.reviewVersion || reviewContent === null || hash(reviewContent) !== current.reviewVersion;
  if (!current.planVersion || planVersion !== current.planVersion || reviewChanged) fail(409, "方案在提交确认后被修改，请重新评审后再确认");
  if (errors.length) fail(400, errors.join("\n"));
  const { review } = readReview(base, id);
  const disputes = disputesOf(review);
  const specIds = new Set(plan.specs.map((spec) => spec.id));
  const doors = record(input.doors, "doors", specIds, (door) => { if (!tasks.DOORS.includes(door)) fail(400, "Invalid door"); });
  const approved = record(input.approvedTestCases, "approvedTestCases", specIds, (value) => { if (value !== true) fail(400, "Invalid test approval"); });
  const rulings = record(input.rulings, "rulings", new Set(disputes.map((item) => item.id)), (value, key) => text(value, `ruling ${key}`, 2000));
  for (const dispute of disputes) if (typeof rulings[dispute.id] !== "string" || !rulings[dispute.id].trim()) fail(400, `分歧 ${dispute.id} 需要你的裁决`);
  // A revision never lowers a door on its own: a live spec keeps at least its current door (one-way
  // stays one-way even if the revised plan says two-way) unless the user lowers it explicitly here.
  const live = new Map();
  if (current.revisionOf) {
    let task = null;
    try { task = tasks.load(base, current.revisionOf); } catch { /* applyRevision reports a missing task */ }
    for (const spec of task?.specs ?? []) if (spec.status !== "dropped" && spec.status !== "cancelled") live.set(spec.id, spec);
  }
  const defaultDoor = (spec) => live.get(spec.id)?.door === "one-way" ? "one-way" : spec.door;
  const finalDoor = (spec) => doors[spec.id] ?? defaultDoor(spec);
  // The door a door decision is measured from: the live spec's current door, else the plan's.
  const priorDoor = (spec) => live.get(spec.id)?.door ?? spec.door;
  for (const spec of plan.specs) if (finalDoor(spec) === "one-way" && approved[spec.id] !== true) fail(400, `子 Spec ${spec.id} 是单向门，需要先逐个通过测试用例`);
  return { current, plan, review, disputes, specIds, doors, approved, rulings, finalDoor, defaultDoor, priorDoor, live };
}
/** The user's door (only when they chose one that changes it), test approval and ruling decisions. */
function choiceDecisions({ plan, review, disputes, specIds, doors, approved, rulings, finalDoor, priorDoor }, now) {
  const decision = (kind, detail, specId) => ({ at: now, kind, ...(specId ? { specId } : {}), detail, by: "user" });
  const decisions = [];
  for (const spec of plan.specs) {
    if (doors[spec.id] !== undefined && finalDoor(spec) !== priorDoor(spec)) decisions.push(decision("door", `${priorDoor(spec)} → ${finalDoor(spec)}`, spec.id));
    if (approved[spec.id]) decisions.push(decision("tests", `通过 ${spec.testCases.length} 个测试用例`, spec.id));
  }
  for (const dispute of disputes) {
    const issue = review.rounds.flatMap((round) => round.issues).find((item) => item.id === dispute.id);
    decisions.push(decision("ruling", `${dispute.id}: ${rulings[dispute.id].trim()}`, issue && issue.specId && specIds.has(issue.specId) ? issue.specId : undefined));
  }
  return decisions;
}
/** A plan spec as a new (pending) task spec. */
// doorSetBy: an unchanged door keeps who set it; a door the user chose (differing from the default) is the user's.
// `kind` is the server's: kindOf(spec) for confirmed plans (plan.json cannot set it).
function specRecord(spec, { doors, finalDoor, defaultDoor, live }, kind) {
  if (!tasks.SPEC_KINDS.includes(kind)) fail(500, "Spec kind missing");
  const prior = live.get(spec.id), door = finalDoor(spec);
  const doorSetBy = prior && prior.door === door ? prior.doorSetBy : doors[spec.id] !== undefined && door !== defaultDoor(spec) ? "user" : "ai";
  return {
    id: spec.id, kind, title: spec.title, door, doorSetBy,
    dependsOn: spec.dependsOn, status: "pending", ...(kind === "docs" ? { files: spec.files } : {}),
    ...(Array.isArray(spec.context) && spec.context.length ? { context: spec.context.map((item) => ({ path: item.path, reason: item.reason })) } : {}),
    steps: spec.steps.map((item, i) => ({ id: `step-${i + 1}`, text: item, status: "pending" })),
    checklist: spec.acceptance.map((item, i) => ({ id: `acceptance-${i + 1}`, text: item, done: false })),
    testCases: spec.testCases,
  };
}

/** Calls for a pipeline plan: 100 for the main chat's own work plus 130 per code spec and 60 for the docs spec; at least 300. */
function scaledBudget(specs) {
  const docs = specs.filter((spec) => kindOf(spec) === "docs").length;
  const code = specs.length - docs;
  return { maxCalls: Math.max(300, 100 + 130 * code + 60 * docs), maxCost: null };
}

function confirmDraft(base, id, version, input) {
  return lock(base, () => {
    const checked = confirmation(base, id, version, input);
    // A revision draft updates its task in place (confirmRevision); the target stays the task's own.
    if (checked.current.revisionOf) return applyRevision(base, checked, {}).task;
    const { current, plan, review, disputes, rulings, finalDoor } = checked;
    const taskCount = fs.readdirSync(base.directory, { withFileTypes: true }).filter((entry) => !entry.name.startsWith(".") && entry.name !== "tool" && entry.name !== "drafts" && entry.isDirectory()).length;
    if (taskCount >= tasks.MAX_TASKS) fail(409, `This project has reached the ${tasks.MAX_TASKS}-task limit`);

    const now = new Date().toISOString();
    const planned = hasDocs(plan) ? [...plan.specs, docsPlanSpec(plan, "docs")] : plan.specs;
    const handsOff = current.autonomy === "hands-off";
    const decisions = [...choiceDecisions(checked, now), { at: now, kind: "confirm", detail: (handsOff ? "按你选择的“无人介入”确认方案（分歧按推荐处理，单向门验收标准视为已通过）" : "用户确认方案") + (input.workspace === "main" && plan.size === "full" ? "；实施环境：主工作区（子 Spec 一个接一个，不建 worktree）" : ""), by: "user" },
      ...(handsOff ? [{ at: now, kind: "autonomy", detail: "无人介入：方案确认、单向门通过与任务完成都由你的预授权自动完成；预算用完、受阻、冲突、审查未通过仍会停下等你", by: "user" }] : [])];
    const taskId = newId(current.title);
    // The caller (the web API) supplies the main chat cwd's current branch and real path; the
    // pipeline later merges only into that branch. Validated by normalizeV2 (a detached HEAD is 400).
    const locked = {};
    if (input.targetBranch !== undefined) locked.targetBranch = input.targetBranch;
    if (input.targetPath !== undefined) locked.targetPath = input.targetPath;
    // targetPath relative to its repository's top level: the same folder inside spec worktrees.
    if (input.targetRelative !== undefined) locked.targetRelative = input.targetRelative;
    if (plan.checks !== undefined) locked.checks = plan.checks;
    // The person's choice to run the specs one after another in their own workspace instead of in worktrees.
    if (input.workspace !== undefined && input.workspace !== null && input.workspace !== "worktree") {
      if (input.workspace !== "main") fail(400, "workspace must be worktree or main");
      if (locked.targetBranch === undefined) fail(400, "主工作区模式需要一个 Git 目标分支：这个目录不是 Git 仓库或还没有提交");
      if (plan.size === "full") locked.workspace = "main";
    }
    // Pipeline tasks end with the whole-task final review, which gates the user's completion.
    if (locked.targetBranch !== undefined) locked.finalReview = { cycleStart: 1, rounds: [], job: null };
    // Task control defaults from the project configuration (phase 3).
    const config = readConfig(base);
    const { autoAdvance } = config;
    // The built-in 300-call default cannot cover a pipeline: a real 3-spec task needed ~65 sub-agent calls per spec in the
    // happy path (tests, test review, implementation, code review), more with fix rounds, plus the main chat's own calls.
    // Unless the project set its own budget, a pipeline task gets one sized from its plan (never below the default).
    const budget = locked.targetBranch !== undefined && !config.budgetSet ? scaledBudget(planned) : config.budget;
    const task = tasks.normalizeV2({
      schemaVersion: 2, id: taskId, title: current.title, status: "planned", stage: "implementation", mainSession: current.mainSession,
      size: plan.size, roles: current.roles, ...locked, ...(handsOff ? { autonomy: "hands-off" } : {}), autoAdvance, budget, paused: null, revert: null, decisions, createdAt: now, updatedAt: now,
      specs: planned.map((spec) => specRecord(spec, checked, kindOf(spec))),
    }, taskId);

    // Build the folder under a transient name so a failure never leaves a half-made task.
    const staging = path.join(base.directory, `.create-${taskId}`);
    const target = path.join(base.directory, taskId);
    try {
      fs.mkdirSync(staging, { mode: 0o700 });
      const write = (name, content) => atomic(path.join(staging, name), content);
      write("task.json", tasks.serialize(task));
      write("requirements.md", read(path.join(draftFolder(base, id), "draft.md"), true) ?? TEMPLATE);
      write("plan-review.md", renderReview(review, disputes, rulings));
      for (const [name, content] of Object.entries(DOCUMENT_TEMPLATES)) write(`${name}.md`, content);
      fs.mkdirSync(path.join(staging, "specs"), { mode: 0o700 });
      for (const spec of planned) {
        fs.mkdirSync(path.join(staging, "specs", spec.id), { mode: 0o700 });
        write(path.join("specs", spec.id, "spec.md"), renderSpec(spec, finalDoor(spec)));
      }
      fs.renameSync(staging, target);
    } finally { fs.rmSync(staging, { recursive: true, force: true }); }
    try { save(base, { ...current, state: "confirmed", taskId, updatedAt: new Date().toISOString() }); }
    catch (error) { fs.rmSync(target, { recursive: true, force: true }); throw error; }
    return tasks.load(base, taskId);
  });
}

// ---- Revision confirmation: a revision draft → its existing task ----
// The parts of spec.md that hold goal + scope and the file list (renderSpec layout); null when missing.
function specSections(markdown) {
  if (typeof markdown !== "string") return null;
  const between = (start, end) => {
    const from = markdown.indexOf(`\n${start}\n`);
    const to = from < 0 ? -1 : markdown.indexOf(`\n${end}\n`, from + 1);
    return to < 0 ? null : markdown.slice(from, to);
  };
  const parts = [between("## 目标", "## 验收标准"), between("## 文件", "## 接口")];
  return parts.includes(null) ? null : JSON.stringify(parts);
}
// Title, door, dependencies, steps, acceptance and test cases as task.json keeps them (trimmed).
const trimmed = (value) => typeof value === "string" ? value.trim() : value;
const comparable = (spec) => JSON.stringify([trimmed(spec.title), spec.door, spec.dependsOn, spec.steps.map((item) => trimmed(item.text)), spec.checklist.map((item) => trimmed(item.text)),
  spec.testCases.map((item) => [item.id, item.acceptance, trimmed(item.given), trimmed(item.when), trimmed(item.then), item.kind, trimmed(item.file)])]);
function readOptional(file) { try { return read(file, true); } catch { return null; } }
/**
 * Unchanged: a live spec (not dropped/cancelled) whose title, door, dependencies, steps, acceptance and
 * test cases match, and whose spec.md goal/scope and file sections match the newly rendered ones.
 */
function unchanged(prior, fresh, oldMarkdown, newMarkdown) {
  if (prior.status === "dropped" || prior.status === "cancelled") return false;
  const sections = specSections(oldMarkdown);
  return comparable(prior) === comparable(fresh) && sections !== null && sections === specSections(newMarkdown);
}
/**
 * A merged docs spec is unchanged when its doc entries (paths and change text: the acceptance items and
 * the spec.md goal/scope sections) and files match. Its dependencies do not count: a revision that only
 * adds or removes code specs keeps it as it is instead of adding a docs-<n> with nothing to write.
 */
function sameDocs(prior, fresh, oldMarkdown, newMarkdown) {
  const entries = (spec) => JSON.stringify([spec.checklist.map((item) => trimmed(item.text)), (spec.files || []).map((file) => [file.path, file.action])]);
  const sections = specSections(oldMarkdown);
  return entries(prior) === entries(fresh) && sections !== null && sections === specSections(newMarkdown);
}
const BUSY = ["preparing", "merging"];
/**
 * Applies a confirmed revision to its task (inside the lock). Specs are matched by id: unchanged ones
 * keep their state; changed or new ones restart at `pending` (tests gate, green check, reviews, fix
 * rounds and the approval they carried cleared; worktree and check records kept; a merged spec may not
 * change, 400); specs the plan no longer has become `dropped` (merged ones keep their merge record and
 * are listed in `droppedMerged` for the user to decide whether to revert). Running jobs of changed or
 * removed specs are recorded `cancelled` when the runtime stopped them (`cancelledJobs`), else
 * `interrupted`. The revision pause ends, restoring the pause it replaced (tasks.restorePause).
 * `dryRun`: validate and classify only, writing nothing.
 */
function applyRevision(base, checked, { cancelledJobs = [], dryRun = false } = {}) {
  const { current, plan, review, disputes, rulings, finalDoor } = checked;
  const task = tasks.load(base, current.revisionOf);
  if (task.schemaVersion !== 2) fail(400, "只有按子 Spec 跟踪的任务可以修订需求");
  if (tasks.ENDED.includes(task.status)) fail(409, `${tasks.closedMessage(task)}，不能再修订需求：请放弃这个修订草稿`);
  if (task.paused?.reason !== "revision" || task.paused.draftId !== current.id) fail(409, "任务已不在这个草稿的需求修订中：请放弃这个修订草稿");
  if (plan.size !== task.size) fail(400, `修订不能改变任务规模（${task.size} → ${plan.size}）：完整任务至少保留 2 个子 Spec，小任务只能有 1 个`);
  const folder = tasks.taskDirectory(base, task.id);
  const specFile = (id) => path.join(folder, "specs", id, "spec.md");
  const now = new Date().toISOString();
  const stopped = new Set(Array.isArray(cancelledJobs) ? cancelledJobs : []);
  const settle = (spec) => ({ ...spec, jobs: spec.jobs.map((job) => job.status === "running" ? { ...job, status: stopped.has(job.jobId) ? "cancelled" : "interrupted", endedAt: now } : job) });
  const clearState = (spec) => {
    const next = { ...spec };
    for (const key of ["blockedReason", "blockedFrom", "blockedBy", "interruptedFrom", "testReview", "unusableReviews"]) delete next[key];
    return next;
  };
  const existing = new Map(task.specs.map((spec) => [spec.id, spec]));
  const revision = { kept: [], changed: [], added: [], dropped: [], droppedMerged: [], stopJobs: [] };
  const restarted = [];
  const docs = revisionDocs(plan, task, checked, specFile);
  const planned = [...plan.specs, ...docs.extra];
  const ids = new Set([...planned.map((spec) => spec.id), ...docs.keep]);
  const specs = planned.map((spec) => {
    const fresh = specRecord(spec, checked, kindOf(spec));
    const prior = existing.get(spec.id);
    if (!prior) { revision.added.push(spec.id); return fresh; }
    if (unchanged(prior, fresh, readOptional(specFile(spec.id)), renderSpec(spec, finalDoor(spec)))) { revision.kept.push(spec.id); return prior; }
    // Restarting a merged spec would lose its merge record on the next merge (and with it the
    // whole-task revert of that commit): it may only be dropped and replaced under a new id.
    if (prior.status === "merged" || (prior.status === "dropped" && prior.merge)) fail(400, `已合并的子 Spec 不能修改：请删除它并用新的 id 新增（${spec.id}）`);
    revision.changed.push(spec.id);
    restarted.push(prior);
    return { ...clearState(settle(prior)), ...fresh, testGate: null, green: null, reviews: [], fixRounds: 0 };
  });
  for (const prior of task.specs) {
    // A merged docs spec that stays as it is (unchanged docs, or replaced by a newer docs-<n>).
    if (docs.keep.includes(prior.id)) { revision.kept.push(prior.id); specs.push(prior); continue; }
    // A merged final-review fix spec is part of the code; an unmerged one is dropped below (the new
    // review cycle decides again).
    if (prior.kind === "fix" && prior.status === "merged") { revision.kept.push(prior.id); specs.push(prior); continue; }
    if (ids.has(prior.id)) continue;
    if (prior.status === "dropped") { specs.push(prior); continue; }
    revision.dropped.push(prior.id);
    if (prior.merge) revision.droppedMerged.push(prior.id);
    restarted.push(prior);
    specs.push({ ...clearState(settle(prior)), status: "dropped" });
  }
  const busy = restarted.filter((spec) => BUSY.includes(spec.status));
  if (busy.length) fail(409, `子 Spec ${busy.map((spec) => spec.id).join("、")} 正在准备或合并，结束后再确认修订`);
  if (specs.length > 20) fail(400, "修订后的任务最多 20 个子 Spec（包括已删除的）");
  revision.stopJobs = restarted.flatMap((spec) => spec.jobs.filter((job) => job.status === "running").map((job) => job.jobId));
  // The revision starts a new final review cycle: a running final review stops, a block ends.
  const finalReview = task.finalReview ? nextCycle(task.finalReview, stopped, now) : undefined;
  if (task.finalReview?.job?.status === "running") revision.stopJobs.push(task.finalReview.job.jobId);

  const named = (label, ids) => ids.length ? [`${label} ${ids.join("、")}`] : [];
  const summary = [...named("保留", revision.kept), ...named("重新开始", revision.changed), ...named("新增", revision.added), ...named("删除", revision.dropped),
    ...named("已合并的删除项（可整体撤回）", revision.droppedMerged)].join("；");
  const decisions = [...choiceDecisions(checked, now), { at: now, kind: "revise", detail: `用户确认需求修订：${summary}`, by: "user" }];
  let next = { ...task, specs, checks: plan.checks ?? task.checks, paused: tasks.restorePause(task, now), status: tasks.taskStatus(task.status === "blocked" ? "in_progress" : task.status, specs), ...(finalReview ? { finalReview } : {}) };
  next = { ...next, decisions: decisions.reduce((all, item) => tasks.addDecision(all, item), task.decisions) };
  if (next.checks === undefined) delete next.checks;
  // Validated before any file changes.
  tasks.normalizeV2({ ...next, stage: tasks.deriveStage(next), updatedAt: now }, task.id);
  if (dryRun) return { task, revision };

  // Documents first, task.json last; a failure restores every document written.
  const previous = new Map();
  const write = (file, content) => { if (!previous.has(file)) previous.set(file, read(file, true)); atomic(file, content); };
  try {
    write(path.join(folder, "requirements.md"), read(path.join(draftFolder(base, current.id), "draft.md"), true) ?? TEMPLATE);
    const reviewLog = read(path.join(folder, "plan-review.md"), true) ?? "";
    write(path.join(folder, "plan-review.md"), `${reviewLog}${reviewLog && !reviewLog.endsWith("\n") ? "\n" : ""}\n# 需求修订（${now.slice(0, 10)}，草稿 ${current.id}）\n\n${summary}\n\n${renderReview(review, disputes, rulings)}`);
    for (const spec of planned) {
      for (const part of [path.join(folder, "specs"), path.join(folder, "specs", spec.id)]) safeDirectory(part, true);
      write(specFile(spec.id), renderSpec(spec, finalDoor(spec)));
    }
    tasks.saveV2(base, task.id, next);
  } catch (error) {
    for (const [file, content] of previous) {
      try { if (content === null) fs.rmSync(file, { force: true }); else atomic(file, content); } catch { /* best effort */ }
    }
    throw error;
  }
  save(base, { ...current, state: "confirmed", taskId: task.id, updatedAt: new Date().toISOString() });
  return { task: tasks.load(base, task.id), revision };
}
/**
 * The docs sub-spec of a revised full-size plan: `extra` (the docs spec to match by id like a plan
 * spec) and `keep` (merged docs specs that stay as they are). Without docs nothing is kept, so every
 * docs spec is dropped. A merged docs spec never changes: if the docs differ, a new `docs-<n>` is
 * added beside it; an unmerged one is matched by its own id (kept, or restarted when changed).
 */
function revisionDocs(plan, task, checked, specFile) {
  if (!hasDocs(plan)) return { extra: [], keep: [] };
  // The newest docs spec is the one with the highest sequence number (docs = 1, docs-<n> = n).
  const sequence = (id) => { const match = DOCS_ID.exec(id); return match ? Number(match[1]?.slice(1) ?? 1) : 0; };
  const live = task.specs.filter((spec) => spec.kind === "docs" && spec.status !== "dropped" && spec.status !== "cancelled").sort((a, b) => sequence(a.id) - sequence(b.id));
  const current = live.at(-1);
  // Older merged docs specs remain part of the task; an older unmerged one is dropped.
  const keep = live.filter((spec) => spec !== current && spec.status === "merged").map((spec) => spec.id);
  if (current && current.status !== "merged") return { extra: [docsPlanSpec(plan, current.id)], keep };
  if (current) {
    keep.push(current.id);
    const fresh = docsPlanSpec(plan, current.id);
    if (sameDocs(current, specRecord(fresh, checked, "docs"), readOptional(specFile(current.id)), renderSpec(fresh, checked.finalDoor(fresh)))) return { extra: [], keep };
  }
  // The first docs id that is free or held by a dropped docs spec that never merged.
  for (let n = 1; n <= 21; n++) {
    const id = n === 1 ? "docs" : `docs-${n}`;
    const prior = task.specs.find((spec) => spec.id === id);
    if (!prior || (prior.kind === "docs" && prior.status === "dropped" && !prior.merge)) return { extra: [docsPlanSpec(plan, id)], keep };
  }
  return fail(400, "文档子 Spec 的 id 已用完");
}
/** A new final review cycle after a confirmed revision: earlier rounds stay as history. */
function nextCycle(finalReview, stopped, now) {
  let job = finalReview.job && finalReview.job.status === "running" ? { ...finalReview.job, status: stopped.has(finalReview.job.jobId) ? "cancelled" : "interrupted", endedAt: now } : finalReview.job;
  // A completed review never recorded belongs to the old requirements: superseded, so the new cycle
  // neither owes nor records its verdict.
  if (job && job.status === "completed" && !job.unusable && !finalReview.rounds.some((item) => item.jobId === job.jobId)) job = { ...job, superseded: true };
  return { cycleStart: (finalReview.rounds.at(-1)?.round ?? finalReview.cycleStart - 1) + 1, rounds: finalReview.rounds, job };
}

// ---- The final review's fix spec (phase 4) ----
const FIX_KEYS = ["title", "reason", "goal", "acceptance", "steps", "testCases"];
/**
 * After a fix_then_complete final review: adds the cycle's one fix spec (`kind:"fix"`, id final-fix or
 * final-fix-<n>) that depends on every other live spec, takes the highest existing door and goes through
 * the full pipeline gates. `input`: `{title, goal, acceptance[], steps[], testCases[]}`, validated like a
 * plan spec. Agent-callable (dev_task_add_fix_spec); version-checked.
 */
function addFixSpec(base, id, version, input) {
  if (!isObject(input) || Object.keys(input).some((key) => !FIX_KEYS.includes(key))) fail(400, `修复子 Spec 只接受 ${FIX_KEYS.join("、")}`);
  // Why the fix spec is added (the final review issues it addresses): recorded as a decision.
  if (typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 500) fail(400, "修复子 Spec 需要说明原因 reason（最多 500 字）");
  if (!base.exists) fail(404, "Development task not found");
  // Like tasks.mutateV2, but spec.md is written only together with a successful task.json save: a
  // failed save removes the spec.md (and the spec folder) it wrote.
  return lock(base, () => {
    const current = tasks.load(base, id);
    if (typeof version !== "string" || current.version !== version) fail(409, "任务已被其他会话修改，请刷新后重试；当前草稿仍保留。");
    if (current.schemaVersion !== 2) fail(400, "Only v2 tasks have specs");
    const { next, specId, markdown } = fixSpecChange(current, input);
    const folder = tasks.taskDirectory(base, current.id);
    const specs = path.join(folder, "specs"), specFolder = path.join(specs, specId), file = path.join(specFolder, "spec.md");
    const created = !fs.existsSync(specFolder);
    for (const part of [specs, specFolder]) safeDirectory(part, true);
    atomic(file, markdown);
    try { return tasks.saveV2(base, current.id, next); }
    catch (error) {
      try { if (created) fs.rmSync(specFolder, { recursive: true, force: true }); else fs.rmSync(file, { force: true }); } catch { /* best effort */ }
      throw error;
    }
  });
}
/** The task with the cycle's fix spec added (no file writes): `{next, specId, markdown}` (its spec.md). */
function fixSpecChange(current, input) {
  tasks.requireOpen(current);
  if (current.status === "completed") fail(409, "任务已完成");
  if (!current.finalReview) fail(409, "这个任务没有整体审查，不能追加修复子 Spec");
  const reasons = tasks.canProceed(current);
  if (reasons.length) fail(409, `不能追加修复子 Spec：${reasons.join("；")}`);
  if (current.finalReview.blockedReason || current.status === "blocked") fail(409, `任务已受阻，等你处理：${current.finalReview.blockedReason ?? "整体审查未通过"}`);
  if (current.finalReview.acceptedHead) fail(409, "你已经接受了整体审查结果：不能再追加修复子 Spec");
  const last = tasks.finalCycle(current).at(-1);
  if (!last || last.verdict !== "fix_then_complete") fail(409, "只有整体审查结论为修复后可完成（fix_then_complete）时才能追加修复子 Spec");
  if (current.finalReview.fixSpecId) fail(409, `这一轮整体审查已经追加过修复子 Spec ${current.finalReview.fixSpecId}：只允许一轮修复`);
  if (current.finalReview.job?.status === "running") fail(409, "整体审查正在进行");
  if (current.specs.length >= 20) fail(409, "任务已有 20 个子 Spec，不能再追加修复子 Spec");
  const live = current.specs.filter((spec) => spec.status !== "dropped" && spec.status !== "cancelled");
  const door = live.some((spec) => spec.door === "one-way") ? "one-way" : "two-way";
  let n = 1;
  while (current.specs.some((spec) => spec.id === (n === 1 ? "final-fix" : `final-fix-${n}`))) n++;
  const specId = n === 1 ? "final-fix" : `final-fix-${n}`;
  const shape = {
    id: specId, title: input.title, position: "整体审查之后的修复：在所有其他子 Spec 合并之后修复整体审查发现的问题。",
    goal: input.goal, scope: input.goal, acceptance: input.acceptance, steps: input.steps, files: [],
    interfaces: { consumes: [], produces: [] }, constraints: ["只修复整体审查指出的问题，不扩大范围"], reviewFocus: ["整体审查问题已修复", "没有破坏已合并的子 Spec"],
    door, doorReason: door === "one-way" ? "任务中有单向门子 Spec：修复取已有的最高门类" : "修复取已有的最高门类（双向门）",
    dependsOn: live.map((spec) => spec.id), testCases: input.testCases,
  };
  // Validated like a plan spec (placeholder id: the real one is the server's).
  const errors = validatePlan({ schemaVersion: 1, size: "small", specs: [{ ...shape, id: "fix", dependsOn: [] }], conflicts: [], docs: [] });
  if (errors.length) fail(400, `修复子 Spec 无效：${errors.join("；")}`);
  const spec = {
    id: specId, kind: "fix", title: shape.title, door, doorSetBy: "ai", dependsOn: shape.dependsOn, status: "pending",
    steps: shape.steps.map((item, i) => ({ id: `step-${i + 1}`, text: item, status: "pending" })),
    checklist: shape.acceptance.map((item, i) => ({ id: `acceptance-${i + 1}`, text: item, done: false })),
    testCases: shape.testCases,
  };
  const specs = [...current.specs, spec];
  const decision = { at: new Date().toISOString(), kind: "fix-spec", specId, detail: `追加修复子 Spec「${clipText(shape.title, 120)}」（第 ${last.round} 轮整体审查：修复后可完成）：${input.reason.trim()}`, by: "agent" };
  const next = { ...current, specs, status: tasks.taskStatus(current.status, specs), finalReview: { ...current.finalReview, fixSpecId: specId }, decisions: tasks.addDecision(current.decisions, decision) };
  return { next, specId, markdown: renderSpec(shape, door) };
}

/**
 * The user's confirmation of a revision draft (web PATCH only, the same rules as confirmDraft):
 * `{task, revision: {kept, changed, added, dropped, droppedMerged, stopJobs}}`. `options`:
 * `{cancelledJobs?, dryRun?}` (see applyRevision); the caller stops `stopJobs` between a dry run and
 * the real confirmation.
 */
function confirmRevision(base, id, version, input, options = {}) {
  return lock(base, () => {
    const checked = confirmation(base, id, version, input);
    if (!checked.current.revisionOf) fail(400, "这不是需求修订草稿");
    return applyRevision(base, checked, options);
  });
}

module.exports = { setDraftAutonomy, DRAFT_STATES, addFixSpec, startDraft, startRevision, listDrafts: list, loadDraft: load, setDraftState, enterRoleStage, readAlignment, setDraftTitle, setDraftRoles, abandonDraft, validatePlan, recordReview, planReady, loadPlan, confirmDraft, confirmRevision };
