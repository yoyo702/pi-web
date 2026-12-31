// Routes belong to this installation and the Hub machine id, never to an
// exported Bot, a display name, or the target machine's global Pi settings.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { botsRoot, writePrivate } from "./bot-store";
import { badRequest, conflict } from "./http-error";
import type { BotModelMapping, BotModelMappings } from "./bot-types";

function file(machineId: string) {
  if (!/^[\w-]{1,100}$/.test(machineId)) throw badRequest("Invalid machine");
  return join(botsRoot(), `model-mappings-${machineId}.json`);
}

function rulesOf(input: unknown): BotModelMapping[] {
  if (!Array.isArray(input) || input.length > 100) throw badRequest("Invalid model mappings");
  const keys = new Set<string>();
  const name = (v: unknown) => {
    if (typeof v !== "string" || !v.trim() || v.length > 200 || /[\r\n]/.test(v)) throw badRequest("Invalid model mapping");
    return v.trim();
  };
  return input.map(rule => {
    const from = name(rule?.from), to = name(rule?.to);
    // Omitting both model ids binds the provider, keeping the requested model id.
    const model = rule.model === undefined ? undefined : name(rule.model);
    const target = rule.target === undefined ? undefined : name(rule.target);
    const key = JSON.stringify([from, model]);
    if (!!model !== !!target || (from === to && model === target) || keys.has(key)) throw badRequest("Invalid or duplicate model mapping");
    keys.add(key);
    return { from, to, ...(model && target ? { model, target } : {}) };
  });
}

export function readModelMappings(machineId: string): BotModelMappings {
  let text;
  try { text = readFileSync(file(machineId), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { revision: 0, rules: [] };
    throw error;
  }
  const data = JSON.parse(text);
  if (!Number.isSafeInteger(data?.revision) || data.revision < 1) throw conflict("Damaged model mapping file");
  return { revision: data.revision, rules: rulesOf(data.rules) };
}

export function saveModelMappings(machineId: string, revision: unknown, rules: unknown): BotModelMappings {
  const current = readModelMappings(machineId);
  if (revision !== current.revision) throw conflict("Model mappings changed");
  const next = { revision: current.revision + 1, rules: rulesOf(rules) };
  writePrivate(file(machineId), JSON.stringify(next, null, 2));
  return next;
}
