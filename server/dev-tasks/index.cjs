"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

// Public entry of the development-task core (also copied to <project>/dev-tasks/tool/).
// Every `cwd` argument may be a path or a `locateBase()` result, so a request resolves it once.
const fs = require("node:fs");
const path = require("node:path");
const { fail, lock, safeDirectory } = require("./fsutil.cjs");
const { resolveRoot, locateBase, install, excludeArtifacts } = require("./root.cjs");
const tasks = require("./tasks.cjs");
const config = require("./config.cjs");
const drafts = require("./drafts.cjs");
const pipeline = require("./pipeline.cjs");

const existing = (cwd) => resolveRoot(cwd);
function required(cwd) {
  const base = cwd && typeof cwd === "object" && typeof cwd.directory === "string" ? cwd : existing(cwd);
  if (!base.exists) fail(404, "Development task not found");
  return base;
}
const taskExists = (base, id) => { try { tasks.taskDirectory(base, id); return true; } catch { return false; } };
// A not-migrated dev-notes folder holding `id` (only when dev-tasks has no task of that id).
function legacyBase(root, id) {
  if (root.exists && taskExists(root, id)) return null;
  for (const directory of root.legacyDirectories ?? []) {
    const legacy = { directory, exists: true };
    if (taskExists(legacy, id)) return legacy;
  }
  return null;
}
// v1 tasks of not-migrated dev-notes folders, marked read-only.
function legacyTasks(root, known) {
  const found = [];
  for (const directory of root.legacyDirectories ?? []) {
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries.filter((item) => item.isDirectory() && !item.name.startsWith(".")).slice(0, tasks.MAX_TASKS)) {
      if (known.has(entry.name)) continue;
      try {
        const task = tasks.load({ directory, exists: true }, entry.name);
        if (task.schemaVersion !== 1) continue;
        known.add(task.id);
        found.push({ ...task, legacy: true });
      } catch { /* not a task folder; the migration warning already explains the folder */ }
    }
  }
  return found;
}
function list(cwd) {
  const base = existing(cwd);
  const result = tasks.list(base);
  const legacy = legacyTasks(base, new Set(result.tasks.map((item) => item.id)));
  const all = [...result.tasks, ...legacy].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  return { ...result, tasks: all, warnings: [...base.warnings, ...result.warnings] };
}
function show(cwd, id) {
  const base = existing(cwd);
  const legacy = legacyBase(base, id);
  return legacy ? { ...tasks.load(legacy, id), legacy: true } : tasks.load(base, id);
}
const update = (cwd, id, version, patch) => tasks.update(required(cwd), id, version, patch);
function readDocument(cwd, id, name) {
  const base = existing(cwd);
  return tasks.readDocument(legacyBase(base, id) ?? required(base), id, name);
}
const writeDocument = (cwd, id, name, content, version) => tasks.writeDocument(required(cwd), id, name, content, version);
const linkSession = (cwd, id, session) => tasks.linkSession(required(cwd), id, session);
function setup(cwd) {
  const base = resolveRoot(cwd, { create: true });
  return lock(base, () => {
    const installed = install(base);
    return { directory: base.directory, skillPath: installed.skillPaths[0] };
  });
}
function prepare(cwd, id) {
  const base = required(cwd);
  return lock(base, () => { tasks.load(base, id); install(base); return tasks.load(base, id); });
}

const { ROLES, sameModelWarning } = config;
const { DRAFT_STATES } = drafts;
const readConfig = (cwd) => config.readConfig(existing(cwd));
// settings (optional): {autoAdvance?, budget?} defaults copied into tasks at confirmation.
const writeConfig = (cwd, roles, version, settings) => config.writeConfig(resolveRoot(cwd, { create: true }), roles, version, settings);
const startDraft = (cwd, input) => drafts.startDraft(resolveRoot(cwd, { create: true }), input);
const listDrafts = (cwd) => drafts.listDrafts(existing(cwd));
const loadDraft = (cwd, id) => drafts.loadDraft(required(cwd), id);
const readAlignment = (cwd, id) => drafts.readAlignment(required(cwd), id);
const setDraftTitle = (cwd, id, version, title) => drafts.setDraftTitle(required(cwd), id, version, title);
const enterRoleStage = (cwd, id, role) => drafts.enterRoleStage(required(cwd), id, role);
const setDraftState = (cwd, id, version, state) => drafts.setDraftState(required(cwd), id, version, state);
const setDraftRoles = (cwd, id, version, roles) => drafts.setDraftRoles(required(cwd), id, version, roles);
const abandonDraft = (cwd, id, version) => drafts.abandonDraft(required(cwd), id, version);

const { validatePlan } = drafts;
const recordReview = (cwd, id, version, round) => drafts.recordReview(required(cwd), id, version, round);
const planReady = (cwd, id, version) => drafts.planReady(required(cwd), id, version);
// { plan|null, planVersion, errors, review, disputes } for the confirmation view.
const loadPlan = (cwd, id) => drafts.loadPlan(required(cwd), id);
const loadReview = loadPlan;
const confirmDraft = (cwd, id, version, input) => drafts.confirmDraft(required(cwd), id, version, input);
// Phase 3 "改需求": the user opens a revision draft of a task (web PATCH only) and later confirms it
// (`{task, revision}`; options `{cancelledJobs?, dryRun?}`). confirmDraft on a revision draft does the same.
const startRevision = (cwd, taskId, version) => drafts.startRevision(required(cwd), taskId, version);
const confirmRevision = (cwd, id, version, input, options) => drafts.confirmRevision(required(cwd), id, version, input, options);
const updateSpec = (cwd, id, version, specId, patch, by) => tasks.updateSpec(required(cwd), id, version, specId, patch, by);
const setSpecDoor = (cwd, id, version, specId, door, by) => tasks.setSpecDoor(required(cwd), id, version, specId, door, by);
// The user's final acceptance: web PATCH only, deliberately absent from the CLI and the Pi extension.
// `gate.targetHead`: the target branch's current HEAD (the caller reads it; the core stays git-free).
const completeTask = (cwd, id, version, gate) => tasks.completeTask(required(cwd), id, version, gate);
// List clean-up of finished tasks (web PATCH only, like completeTask): hide/restore, or delete the records.
const summaryWritten = (cwd, id) => tasks.summaryWritten(required(cwd), id);
const setTaskAutonomy = (cwd, id, version, autonomy) => tasks.setTaskAutonomy(required(cwd), id, version, autonomy);
const setDraftAutonomy = (cwd, id, version, autonomy) => drafts.setDraftAutonomy(required(cwd), id, version, autonomy);
const archiveTask = (cwd, id, version, archived) => tasks.archiveTask(required(cwd), id, version, archived);
const deleteTask = (cwd, id, version) => tasks.deleteTask(required(cwd), id, version);
// The whole-task final review (phase 4): server-side steps of the Pi extension's final review tools.
const { finalReviewCheck } = pipeline;
const { finalReviewGate } = tasks;
const finalReviewDispatched = (cwd, id, version, data) => pipeline.finalReviewDispatched(required(cwd), id, version, data);
const finalReviewJobEnded = (cwd, id, version, data) => pipeline.finalReviewJobEnded(required(cwd), id, version, data);
const recordFinalReview = (cwd, id, version, data) => pipeline.recordFinalReview(required(cwd), id, version, data);
const finalReviewUnusable = (cwd, id, version, data) => pipeline.finalReviewUnusable(required(cwd), id, version, data);
const readFinalReviewIssues = (cwd, id, round) => tasks.readFinalReviewIssues(required(cwd), id, round);
// After a fix_then_complete verdict: the cycle's one fix spec (agent-callable, version-checked).
const addFixSpec = (cwd, id, version, input) => drafts.addFixSpec(required(cwd), id, version, input);
// The user's escape from a blocked final review: web PATCH only (never the CLI or the Pi extension).
const acceptFinalReview = (cwd, id, version, input) => tasks.acceptFinalReview(required(cwd), id, version, input);
// The user's check commands (web PATCH only, like completeTask).
const setChecks = (cwd, id, version, checks) => tasks.setChecks(required(cwd), id, version, checks);
// Read-only spec artifacts for the web tab: check logs and review diff packages.
const readSpecArtifact = (cwd, id, specId, kind, name) => tasks.readSpecArtifact(required(cwd), id, specId, kind, name);
const listSpecArtifacts = (cwd, id, specId) => tasks.listSpecArtifacts(required(cwd), id, specId);
// Spec pipeline (phase 2). transition is the server runner's step; approveSpec/rejectSpec are the user's
// web PATCH decisions (absent from the CLI and the Pi extension, like completeTask).
const transition = (cwd, id, version, specId, event, data) => pipeline.transition(required(cwd), id, version, specId, event, data);
const approveSpec = (cwd, id, version, specId) => pipeline.approveSpec(required(cwd), id, version, specId);
const rejectSpec = (cwd, id, version, specId, reason) => pipeline.rejectSpec(required(cwd), id, version, specId, reason);
const retryReview = (cwd, id, version, specId) => pipeline.retryReview(required(cwd), id, version, specId);
const { canMerge, deriveStage, checkTransition } = pipeline;
// Task control (phase 3). canProceed: why a task may not start new work (empty when it may).
const { canProceed } = tasks;
// The user's controls: web PATCH only (version-checked, recorded as user decisions).
const pauseTask = (cwd, id, version) => tasks.pauseTask(required(cwd), id, version);
const resumeTask = (cwd, id, version) => tasks.resumeTask(required(cwd), id, version);
const setBudget = (cwd, id, version, budget) => tasks.setBudget(required(cwd), id, version, budget);
const setAutoAdvance = (cwd, id, version, enabled) => tasks.setAutoAdvance(required(cwd), id, version, enabled);
const setTaskRoles = (cwd, id, version, roles) => tasks.setTaskRoles(required(cwd), id, version, roles);
const cancelTask = (cwd, id, version, reason) => tasks.cancelTask(required(cwd), id, version, reason);
const recordRevert = (cwd, id, version, result) => tasks.recordRevert(required(cwd), id, version, result);
// Server-side usage counter (not version-checked); pauses the task at its budget.
const addUsage = (cwd, id, usage) => tasks.addUsage(required(cwd), id, usage);
// The main agent's rulings: append-only, not version-checked, stored outside the task version.
const addRuling = (cwd, id, ruling) => tasks.addRuling(required(cwd), id, ruling);
// Server-side pipeline bookkeeping (Pi extension and API read paths), not exposed to the CLI.
/**
 * Cheap check (stat calls only, no git): records could belong to `cwd` — a `dev-tasks` folder in it or
 * an ancestor up to its repository top, or a linked worktree (a `.git` file) whose main repository
 * may hold them. A missing cwd or a folder outside any such place answers false.
 */
/**
 * A `.git` file (linked worktree or submodule) at `top`: whether the main repository may hold records,
 * read with plain fs (`.git` → gitdir → commondir), no process. A common dir named `.git` puts the
 * main repository at its parent: records exist only if `<parent>/dev-tasks` does. Otherwise (a
 * submodule: the records would be at `top`, already checked) none. Unreadable layouts answer true,
 * leaving the decision to locateBase.
 */
function linkedRecords(top) {
  try {
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(path.join(top, ".git"), "utf8"));
    if (!match) return true;
    const gitDir = path.resolve(top, match[1]);
    let common = gitDir;
    try { common = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim()); } catch (error) { if (error.code !== "ENOENT") return true; }
    try { common = fs.realpathSync(common); } catch { /* keep the unresolved path */ }
    if (path.basename(common) !== ".git") return false;
    return fs.existsSync(path.join(path.dirname(common), "dev-tasks"));
  } catch { return true; }
}
function mayHoldRecords(cwd) {
  let current;
  try { current = path.resolve(cwd); if (!fs.statSync(current).isDirectory()) return false; } catch { return false; }
  for (;;) {
    if (fs.existsSync(path.join(current, "dev-tasks"))) return true;
    let dotGit = null;
    try { dotGit = fs.lstatSync(path.join(current, ".git")); } catch { /* not a repository top */ }
    if (dotGit) return dotGit.isFile() ? linkedRecords(current) : false;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}
/**
 * The open (not completed/cancelled/reverted) v2 task whose main chat is `sessionId`, among the records
 * of `cwd`'s project: `{id, title}` or null. Read-only (no migration, no folder creation); folders
 * without records cost only mayHoldRecords().
 */
function mainSessionTask(cwd, sessionId) {
  if (typeof cwd !== "string" || typeof sessionId !== "string" || !mayHoldRecords(cwd)) return null;
  const where = locateBase(cwd);
  const directory = path.join(where.base, "dev-tasks");
  let exists = false;
  try { exists = safeDirectory(directory); } catch { /* not a real folder: no usable records */ }
  if (!exists) return null;
  const found = tasks.list({ cwd: where.actual, base: where.base, directory, exists: true }).tasks
    .find((task) => task.schemaVersion === 2 && !tasks.ENDED.includes(task.status) && task.mainSession?.id === sessionId);
  return found ? { id: found.id, title: found.title } : null;
}
const markInterrupted = (cwd, id, activeJobIds, activeOperations) => pipeline.markInterrupted(required(cwd), id, activeJobIds, activeOperations);
const recordCheck = (cwd, id, specId, entry) => pipeline.recordCheck(required(cwd), id, specId, entry);

module.exports = { mainSessionTask, setTaskRoles, addRuling, acceptFinalReview, finalReviewCheck, finalReviewGate, finalReviewDispatched, finalReviewJobEnded, recordFinalReview, finalReviewUnusable, readFinalReviewIssues, addFixSpec, locateBase, resolveRoot, excludeArtifacts, readConfig, writeConfig, sameModelWarning, ROLES, DRAFT_STATES, startDraft, listDrafts, loadDraft, setDraftState, enterRoleStage, readAlignment, setDraftTitle, setDraftRoles, abandonDraft, validatePlan, recordReview, planReady, loadPlan, loadReview, confirmDraft, startRevision, confirmRevision, updateSpec, setSpecDoor, completeTask, summaryWritten, setTaskAutonomy, setDraftAutonomy, archiveTask, deleteTask, setChecks, readSpecArtifact, listSpecArtifacts, transition, checkTransition, markInterrupted, canProceed, pauseTask, resumeTask, setBudget, setAutoAdvance, cancelTask, recordRevert, addUsage, recordCheck, approveSpec, rejectSpec, retryReview, canMerge, deriveStage, list, show, update, readDocument, writeDocument, linkSession, prepare, setup };
