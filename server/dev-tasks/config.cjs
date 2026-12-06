"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

// Role model configuration (dev-tasks/config.json). Copied with the core to <project>/dev-tasks/tool/.
const path = require("node:path");
const { fail, hash, text, read, atomic, lock } = require("./fsutil.cjs");

const ROLES = ["author", "reviewer", "implementer", "codeReviewer"];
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
const configFile = (base) => path.join(base.directory, "config.json");

function readConfig(base) {
  const content = read(configFile(base), true);
  if (content === null) return { roles: normalizeRoles(null), version: "missing" };
  let parsed;
  try { parsed = JSON.parse(content); } catch { fail(400, "config.json is not valid JSON"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail(400, "Malformed config.json");
  return { roles: normalizeRoles(parsed.roles), version: hash(content) };
}
function writeConfig(base, roles, version) {
  const next = normalizeRoles(roles);
  if (typeof version !== "string" || !version) fail(400, "Invalid config version");
  return lock(base, () => {
    if (readConfig(base).version !== version) fail(409, "Role configuration changed; reload and retry");
    atomic(configFile(base), JSON.stringify({ schemaVersion: 1, roles: next }, null, 2) + "\n");
    return readConfig(base);
  });
}
function sameModelWarning(roles, main) {
  const pick = (role) => (roles && roles[role]) || main;
  const a = pick("author"), b = pick("reviewer");
  if (!a || !b) return null;
  return a.provider === b.provider && a.model === b.model && a.thinkingLevel === b.thinkingLevel
    ? "评审与作者使用相同模型和思考程度，评审可能缺少独立视角" : null;
}

module.exports = { ROLES, THINKING_LEVELS, normalizeRoles, readConfig, writeConfig, sameModelWarning };
