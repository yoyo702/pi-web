"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

// Role model configuration (dev-tasks/config.json). Copied with the core to <project>/dev-tasks/tool/.
const path = require("node:path");
const { fail, hash, text, read, atomic, lock } = require("./fsutil.cjs");

// finalReviewer (phase 4): the whole-task final review; null (the default) follows the main chat.
const ROLES = ["author", "reviewer", "implementer", "codeReviewer", "finalReviewer"];
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function roleModel(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object" || Array.isArray(value)) fail(400, "Invalid role model");
  if (!THINKING_LEVELS.includes(value.thinkingLevel)) fail(400, "Invalid thinking level");
  return { provider: text(value.provider, "provider", 200), model: text(value.model, "model", 200), thinkingLevel: value.thinkingLevel };
}
function normalizeRoles(value) {
  if (value === null || value === undefined) value = {};
  if (typeof value !== "object" || Array.isArray(value)) fail(400, "Invalid roles");
  for (const key of Object.keys(value)) if (!ROLES.includes(key)) fail(400, `Unknown role ${key}`);
  return Object.fromEntries(ROLES.map((role) => [role, roleModel(value[role])]));
}
// Task control defaults copied into each task at confirmation (phase 3).
const DEFAULT_BUDGET = Object.freeze({ maxCalls: 300, maxCost: null });
const MAX_BUDGET_CALLS = 1000000, MAX_BUDGET_COST = 1000000;
/** `{maxCalls, maxCost}`: a positive integer / positive number, or null for no limit. Shared with tasks.cjs. */
function normalizeBudget(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => key !== "maxCalls" && key !== "maxCost")) fail(400, "Invalid budget");
  if (!Object.hasOwn(value, "maxCalls") || !Object.hasOwn(value, "maxCost")) fail(400, "Invalid budget: maxCalls and maxCost are required (null for no limit)");
  const { maxCalls, maxCost } = value;
  if (maxCalls !== null && (!Number.isSafeInteger(maxCalls) || maxCalls < 1 || maxCalls > MAX_BUDGET_CALLS)) fail(400, "Invalid budget: maxCalls must be a positive integer or null");
  if (maxCost !== null && (typeof maxCost !== "number" || !Number.isFinite(maxCost) || maxCost <= 0 || maxCost > MAX_BUDGET_COST)) fail(400, "Invalid budget: maxCost must be a positive number or null");
  return { maxCalls, maxCost };
}
function normalizeSettings(value) {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => key !== "autoAdvance" && key !== "budget")) fail(400, "Invalid task settings");
  const settings = {};
  if (value.autoAdvance !== undefined) {
    if (typeof value.autoAdvance !== "boolean") fail(400, "Invalid autoAdvance");
    settings.autoAdvance = value.autoAdvance;
  }
  if (value.budget !== undefined) settings.budget = normalizeBudget(value.budget);
  return settings;
}
const configFile = (base) => path.join(base.directory, "config.json");

function readConfig(base) {
  const content = read(configFile(base), true);
  if (content === null) return { roles: normalizeRoles(null), autoAdvance: true, budget: { ...DEFAULT_BUDGET }, budgetSet: false, version: "missing" };
  let parsed;
  try { parsed = JSON.parse(content); } catch { fail(400, "config.json is not valid JSON"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail(400, "Malformed config.json");
  // Configs written before phase 3 have neither setting.
  const settings = normalizeSettings({ autoAdvance: parsed.autoAdvance, budget: parsed.budget });
  return { roles: normalizeRoles(parsed.roles), autoAdvance: settings.autoAdvance ?? true, budget: settings.budget ?? { ...DEFAULT_BUDGET }, budgetSet: settings.budget !== undefined, version: hash(content) };
}
/** `settings` (optional): `{autoAdvance?, budget?}`; omitted keys keep their stored values. */
function writeConfig(base, roles, version, settings) {
  const next = normalizeRoles(roles);
  const changes = normalizeSettings(settings);
  if (typeof version !== "string" || !version) fail(400, "Invalid config version");
  return lock(base, () => {
    const current = readConfig(base);
    if (current.version !== version) fail(409, "Role configuration changed; reload and retry");
    const record = { schemaVersion: 1, roles: next, autoAdvance: changes.autoAdvance ?? current.autoAdvance, budget: changes.budget ?? current.budget };
    atomic(configFile(base), JSON.stringify(record, null, 2) + "\n");
    return readConfig(base);
  });
}
function sameModelWarning(roles, main) {
  const pick = (role) => (roles && roles[role]) || main;
  const a = pick("author"), b = pick("reviewer");
  if (!a || !b) return null;
  return a.provider === b.provider && a.model === b.model && a.thinkingLevel === b.thinkingLevel
    ? "The author and reviewer share a model and reasoning level. Their assessments may be less independent." : null;
}

module.exports = { ROLES, THINKING_LEVELS, DEFAULT_BUDGET, normalizeRoles, normalizeBudget, readConfig, writeConfig, sameModelWarning };
