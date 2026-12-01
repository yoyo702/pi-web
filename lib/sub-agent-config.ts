import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getAgentDir, parseFrontmatter, type ExtensionContext, type InlineExtension } from "@earendil-works/pi-coding-agent";
import { mergeSubAgentModelInfo, piSubAgentModels, type SubAgentModelInfo, type SubAgentModelRow } from "./sub-agent-model";

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim().slice(0, 200) : undefined;
const thinking = (value: unknown) => typeof value === "string" && /^(off|minimal|low|medium|high|xhigh|max)$/.test(value) ? value : undefined;

/** Small configuration reads only. Never load child transcripts or execute plugin code. */
function read(path: string): string | undefined {
  let fd;
  try {
    if (!statSync(path).isFile()) return;
    fd = openSync(path, "r");
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 256 * 1024) return;
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const received = readSync(fd, bytes, length, bytes.length - length, length);
      if (!received) break;
      length += received;
    }
    if (length > stat.size) return;
    return bytes.subarray(0, length).toString("utf8");
  } catch { return; } finally { if (fd !== undefined) closeSync(fd); }
}
function json(path: string): Record<string, unknown> {
  const source = read(path);
  if (source === undefined && existsSync(path)) throw new Error("Configuration could not be inspected");
  try { return object(JSON.parse(source ?? "null")); } catch { return {}; }
}

/** This adapter follows 0.30.1's discovery rules, not an arbitrary tool with the same name. */
export function isLegacySubagentSource(path: string | undefined): boolean {
  if (!path) return false;
  let dir = dirname(path);
  for (let depth = 0; depth < 8; depth++) {
    let manifest;
    try { manifest = json(join(dir, "package.json")); } catch { return false; }
    if (manifest.name) return manifest.name === "@narumitw/pi-subagents" && manifest.version === "0.30.1";
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

function findDefinition(dir: string, name: string): Record<string, unknown> | undefined {
  if (!existsSync(dir)) return;
  try {
    let found: Record<string, unknown> | undefined;
    const entries = readdirSync(dir, { withFileTypes: true });
    // Refuse an unbounded scan instead of guessing among a partial set of definitions.
    if (entries.length > 200) throw new Error("Agent directory is too large to inspect");
    for (const entry of entries) {
      if (!entry.name.endsWith(".md") || (!entry.isFile() && !entry.isSymbolicLink())) continue;
      const source = read(join(dir, entry.name));
      if (source === undefined) throw new Error("Agent definition could not be inspected");
      const { frontmatter } = parseFrontmatter<Record<string, unknown>>(source);
      if (frontmatter.name === name && frontmatter.description) found = frontmatter;
    }
    return found;
  } catch { throw new Error("Agent definitions could not be inspected"); }
}

function pluginSettings(agentDir: string): Record<string, unknown> {
  const config = json(join(agentDir, existsSync(join(agentDir, "pi-subagents.json")) ? "pi-subagents.json" : "pi-subagents-config.json"));
  if (config.agents !== undefined && (config.agents === null || typeof config.agents !== "object" || Array.isArray(config.agents))) return {};
  if (config.stateful !== undefined) {
    if (config.stateful === null || typeof config.stateful !== "object" || Array.isArray(config.stateful)) return {};
    const state = object(config.stateful);
    if (state.transport !== undefined && !["subprocess", "in-process"].includes(String(state.transport))) return {};
    if (state.completionDelivery !== undefined && !["next-turn", "auto-resume"].includes(String(state.completionDelivery))) return {};
    if (state.enabled !== undefined && typeof state.enabled !== "boolean") return {};
    for (const key of ["maxAgents", "maxActiveTurns", "maxChildrenPerAgent", "maxMailboxMessages", "maxMailboxMessageBytes", "idleTtlMs", "maxStoredAgents", "maxDepth", "retentionDays"]) {
      if (state[key] === undefined) continue;
      const value = state[key];
      if (typeof value !== "number" || !Number.isFinite(value) || value < (key === "maxDepth" ? 0 : 1) || (key !== "retentionDays" && !Number.isSafeInteger(value))) return {};
    }
  }
  return config;
}
function agentOverride(value: unknown): Record<string, unknown> {
  const row = object(value);
  if (row.model !== undefined && row.model !== null && typeof row.model !== "string") return {};
  if (row.thinkingLevel !== undefined && row.thinkingLevel !== null && !thinking(row.thinkingLevel)) return {};
  if (row.tools !== undefined && (!Array.isArray(row.tools) || !row.tools.every((tool) => typeof tool === "string"))) return {};
  if (row.timeoutMs !== undefined && row.timeoutMs !== null && (typeof row.timeoutMs !== "number" || !Number.isFinite(row.timeoutMs) || row.timeoutMs < 1)) return {};
  return row;
}

/** Capture the child's configured selection. It is never a claim about an actual response. */
function readLegacySubagentConfig(input: unknown, cwd: string, agentDir: string): SubAgentModelInfo {
  const args = object(input), name = text(args.agent);
  if (!name) return {};
  const scope = args.agentScope ?? "user";
  if (!["user", "project", "both"].includes(String(scope))) return {};
  const config = pluginSettings(agentDir);
  const override = agentOverride(object(config.agents)[name]);
  let definition = scope === "project" ? undefined : findDefinition(join(agentDir, "agents"), name);
  if (scope !== "user") {
    let dir = resolve(cwd);
    for (;;) {
      const candidates = join(dir, ".pi", "agents");
      if (existsSync(candidates) && statSync(candidates).isDirectory()) {
        definition = findDefinition(candidates, name) ?? definition;
        break;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  // Unknown agent names cannot receive the defaults of a real child that was never selected.
  if (!definition && !["scout", "planner", "reviewer", "worker", "general", "general-purpose"].includes(name)) return {};
  const configured = Object.hasOwn(override, "model") ? text(override.model) : text(definition?.model);
  const requestedThinking = thinking(args.thinkingLevel) || (Object.hasOwn(override, "thinkingLevel") ? thinking(override.thinkingLevel) : thinking(definition?.thinkingLevel));
  let model = configured, provider: string | undefined;
  let modelThinking: string | undefined;
  if (model) {
    const colon = model.lastIndexOf(":");
    modelThinking = thinking(model.slice(colon + 1));
    if (colon >= 0 && modelThinking) model = model.slice(0, colon);
  } else if (object(config.stateful).transport !== "in-process") {
    // The subprocess chooses its own CLI defaults, not the parent's model picker.
    const defaults = { ...json(join(agentDir, "settings.json")), ...json(join(cwd, ".pi", "settings.json")) };
    model = text(defaults.defaultModel);
    provider = text(defaults.defaultProvider);
  }
  const level = requestedThinking || modelThinking;
  return { ...(model ? { model, modelSource: "configured" as const, ...(provider ? { provider } : {}) } : {}),
    ...(level ? { thinkingLevel: level, thinkingSource: "configured" as const } : {}) };
}

export function legacySubagentConfig(input: unknown, cwd: string, agentDir = getAgentDir()): SubAgentModelInfo {
  try { return readLegacySubagentConfig(input, cwd, agentDir); } catch { return {}; }
}

/** Add bounded metadata using supported SDK hooks; keep plugin contents and execution untouched. */
export function createSubAgentConfigExtension(agentDir?: string): InlineExtension {
  return { name: "tianforge-subagent-config", hidden: true, factory(pi) {
    const pending = new Map<string, SubAgentModelInfo>();
    const saved = new Map<string, SubAgentModelRow>();
    const remember = (row: SubAgentModelRow) => {
      saved.delete(row.id); saved.set(row.id, row);
      if (saved.size > 100) saved.delete(saved.keys().next().value!);
    };
    const restore = (_event: unknown, ctx: ExtensionContext) => {
      pending.clear(); saved.clear();
      for (const entry of ctx.sessionManager.getBranch().slice(-500)) {
        if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
        const details = object(entry.message.details);
        if (Array.isArray(details.piWebSubAgents)) for (const row of piSubAgentModels(entry.message.toolName, {}, details)) remember(row);
      }
    };
    pi.on("session_start", restore);
    pi.on("session_tree", restore);
    pi.on("tool_call", (event, ctx) => {
      if (event.toolName !== "subagent_spawn") return;
      const source = pi.getAllTools().find((tool) => tool.name === event.toolName)?.sourceInfo.path;
      if (!isLegacySubagentSource(source)) return;
      if (pending.size >= 100) pending.delete(pending.keys().next().value!);
      pending.set(event.toolCallId, legacySubagentConfig(event.input, typeof event.input.cwd === "string" ? event.input.cwd : ctx.cwd, agentDir));
    });
    pi.on("tool_result", (event) => {
      const snapshot = pending.get(event.toolCallId);
      pending.delete(event.toolCallId);
      if (event.isError || !["subagent_spawn", "subagent_send", "subagent_manage"].includes(event.toolName)) return;
      if (!isLegacySubagentSource(pi.getAllTools().find((tool) => tool.name === event.toolName)?.sourceInfo.path)) return;
      const details = object(event.details);
      if (!details.agent && !Array.isArray(details.agents)) return;
      const rows = piSubAgentModels(event.toolName, event.input, details).map((row) => {
        // Follow-up turns may re-read a changed agent configuration. Old spawn snapshots
        // cannot establish their new selection.
        if (event.toolName === "subagent_send") saved.delete(row.id);
        const fallback = snapshot ?? saved.get(row.id) ?? {};
        const result = { id: row.id, name: row.name, ...mergeSubAgentModelInfo(fallback, row) };
        remember(result);
        return result;
      });
      if (!rows.length || !rows.some((row) => row.model)) return;
      return { details: { ...details, piWebSubAgents: rows } };
    });
    pi.on("agent_end", () => pending.clear());
    pi.on("session_shutdown", () => { pending.clear(); saved.clear(); });
  } };
}
