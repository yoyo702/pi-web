"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

// Public entry of the development-task core (also copied to <project>/dev-tasks/tool/).
// Every `cwd` argument may be a path or a `locateBase()` result, so a request resolves it once.
const fs = require("node:fs");
const { fail, lock } = require("./fsutil.cjs");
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
const completeTask = (cwd, id, version) => tasks.completeTask(required(cwd), id, version);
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
const { canMerge, deriveStage, checkTransition } = pipeline;
// Task control (phase 3). canProceed: why a task may not start new work (empty when it may).
const { canProceed } = tasks;
// The user's controls: web PATCH only (version-checked, recorded as user decisions).
const pauseTask = (cwd, id, version) => tasks.pauseTask(required(cwd), id, version);
const resumeTask = (cwd, id, version) => tasks.resumeTask(required(cwd), id, version);
const setBudget = (cwd, id, version, budget) => tasks.setBudget(required(cwd), id, version, budget);
const setAutoAdvance = (cwd, id, version, enabled) => tasks.setAutoAdvance(required(cwd), id, version, enabled);
const cancelTask = (cwd, id, version, reason) => tasks.cancelTask(required(cwd), id, version, reason);
const recordRevert = (cwd, id, version, result) => tasks.recordRevert(required(cwd), id, version, result);
// Server-side usage counter (not version-checked); pauses the task at its budget.
const addUsage = (cwd, id, usage) => tasks.addUsage(required(cwd), id, usage);
// Server-side pipeline bookkeeping (Pi extension and API read paths), not exposed to the CLI.
const markInterrupted = (cwd, id, activeJobIds, activeOperations) => pipeline.markInterrupted(required(cwd), id, activeJobIds, activeOperations);
const recordCheck = (cwd, id, specId, entry) => pipeline.recordCheck(required(cwd), id, specId, entry);

module.exports = { locateBase, resolveRoot, excludeArtifacts, readConfig, writeConfig, sameModelWarning, ROLES, DRAFT_STATES, startDraft, listDrafts, loadDraft, setDraftState, setDraftRoles, abandonDraft, validatePlan, recordReview, planReady, loadPlan, loadReview, confirmDraft, startRevision, confirmRevision, updateSpec, setSpecDoor, completeTask, setChecks, readSpecArtifact, listSpecArtifacts, transition, checkTransition, markInterrupted, canProceed, pauseTask, resumeTask, setBudget, setAutoAdvance, cancelTask, recordRevert, addUsage, recordCheck, approveSpec, rejectSpec, canMerge, deriveStage, list, show, update, readDocument, writeDocument, linkSession, prepare, setup };
