import type { AgentMessage } from "./types";

export interface SubAgentModelInfo {
  model?: string;
  provider?: string;
  modelSource?: "reported" | "configured";
  thinkingLevel?: string;
  thinkingSource?: "reported" | "configured";
}
export interface SubAgentModelRow extends SubAgentModelInfo { id: string; name: string }
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim().slice(0, 200) : undefined;
const level = (value: unknown) => typeof value === "string" && ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(value) ? value : undefined;

export function mergeSubAgentModelInfo(saved: SubAgentModelInfo, update: SubAgentModelInfo): SubAgentModelInfo {
  const selected = update.model && (update.modelSource === "reported" || saved.modelSource !== "reported") ? update : saved;
  const changedModel = update.modelSource === "reported" && saved.model && update.model !== saved.model;
  const thinking = update.thinkingSource === "reported" ? update : !changedModel && saved.thinkingSource === "reported" ? saved : update.thinkingLevel ? update : !changedModel ? saved : {};
  return { ...(selected.model ? { model: selected.model, provider: selected.provider, modelSource: selected.modelSource } : {}),
    ...(thinking.thinkingLevel ? { thinkingLevel: thinking.thinkingLevel, thinkingSource: thinking.thinkingSource } : {}) };
}

export function subAgentModelLabel(info: SubAgentModelInfo): string {
  const model = info.model && info.provider && !info.model.startsWith(`${info.provider}/`) ? `${info.provider}/${info.model}` : info.model;
  return [model ? `${info.modelSource === "configured" ? "Configured model" : "Model"}: ${model}` : "Model not reported",
    info.thinkingLevel ? `${info.thinkingSource === "configured" ? "Requested thinking" : "Thinking"}: ${info.thinkingLevel}` : ""].filter(Boolean).join(" · ");
}

/** Actual child replies take precedence over requested aliases; never infer from the parent. */
export function readSubAgentModel(value: unknown, requested: unknown = {}): SubAgentModelInfo {
  const row = object(value), args = object(requested);
  const messages = Array.isArray(row.messages) ? row.messages.slice(-200) : [];
  const assistant = [...messages].reverse().map(object).find((message) => message.role === "assistant" && (text(message.responseModel) || text(message.model)));
  const assistantModel = text(assistant?.responseModel) || text(assistant?.model);
  const reported = text(row.actualModel) || text(row.modelId) || assistantModel || (row.modelSource === "reported" ? text(row.model) : undefined);
  const configured = text(row.model) || text(args.model);
  const provider = text(row.actualProvider) || text(row.provider) || (reported === assistantModel ? text(assistant?.provider) : undefined) || (!reported ? text(args.provider) : undefined);
  const actualThinking = level(row.effectiveThinkingLevel) || (row.thinkingSource === "reported" ? level(row.thinkingLevel) : undefined);
  const requestedThinking = level(row.thinkingLevel) || level(args.thinkingLevel);
  return {
    ...(reported ? { model: reported, modelSource: "reported" as const, ...(provider ? { provider } : {}) } : configured ? { model: configured, modelSource: "configured" as const, ...(provider ? { provider } : {}) } : {}),
    ...(actualThinking ? { thinkingLevel: actualThinking, thinkingSource: "reported" as const } : requestedThinking ? { thinkingLevel: requestedThinking, thinkingSource: "configured" as const } : {}),
  };
}

export function isPiSubAgentTool(name: string): boolean {
  return /^(?:subagents?|subagent_(?:spawn|wait|list|result|send|stop|close|manage|await)|tianforge_subagent_(?:spawn|list|result|cancel)|Task(?:Wait|List|Stop)?)$/.test(name);
}

/** Known plugin payloads only; retain bounded identity metadata, never child transcripts. */
export function piSubAgentModels(name: string, input: unknown, details?: unknown): SubAgentModelRow[] {
  if (!isPiSubAgentTool(name)) return [];
  const args = object(input), payload = object(details);
  const snapshots = (Array.isArray(payload.piWebSubAgents) ? payload.piWebSubAgents : []).slice(0, 20).map((value) => {
    const row = object(value);
    return { id: text(row.id), ...readSubAgentModel({ ...row, ...(row.modelSource === "reported" ? { actualModel: row.model } : {}), ...(row.thinkingSource === "reported" ? { effectiveThinkingLevel: row.thinkingLevel } : {}) }) };
  });
  const configured = Array.isArray(args.tasks) ? args.tasks : Array.isArray(args.chain) ? args.chain : [args];
  let rows: unknown[];
  if (Array.isArray(payload.results)) rows = [...payload.results.slice(0, 20), ...(payload.aggregator ? [payload.aggregator] : [])];
  else if (Array.isArray(payload.agents)) rows = payload.agents;
  else if (payload.agent && typeof payload.agent === "object") rows = [payload.agent];
  else if (payload.modelId || payload.actualModel || payload.model) rows = [payload];
  else rows = configured;
  return rows.slice(0, 20).map((value, index) => {
    const row = object(value), request = object(configured[index] ?? args);
    const id = text(row.id) || String(index), info = readSubAgentModel(row, request);
    const snapshot = snapshots.find((item) => item.id === id);
    const metadata = mergeSubAgentModelInfo(snapshot ?? {}, info);
    return { ...metadata, id, name: text(row.agent) || text(row.agentName) || text(row.name) || text(request.agent) || `Agent ${index + 1}` };
  });
}

export function piSubAgentModelUpdate(name: string, result: unknown): SubAgentModelRow[] | undefined {
  const details = object(object(result).details);
  if (!details.results && !details.agents && !details.agent && !details.modelId && !details.actualModel) return;
  const rows = piSubAgentModels(name, undefined, details);
  return rows.length ? rows : undefined;
}


/** Latest loaded user turn only; active runtime metadata overrides saved partial rows. */
export function currentPiSubAgentModels(messages: readonly AgentMessage[], active: readonly { id: string; subAgents?: SubAgentModelRow[] }[] = []): SubAgentModelRow[] {
  const calls = new Map<string, { name: string; input: unknown }>();
  const groups = new Map<string, SubAgentModelRow[]>();
  let start = messages.length - 1;
  while (start >= 0 && messages.length - start <= 1000 && messages[start].role !== "user") start--;
  if (start >= 0 && messages[start].role === "user") for (let index = start + 1; index < messages.length; index++) {
    const message = messages[index];
    if (message.role === "assistant") for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block.type !== "toolCall" || !isPiSubAgentTool(block.toolName) || block.toolName.startsWith("tianforge_subagent_")) continue;
      calls.set(block.toolCallId, { name: block.toolName, input: block.input });
      groups.set(block.toolCallId, piSubAgentModels(block.toolName, block.input));
    }
    if (message.role === "toolResult") {
      const call = calls.get(message.toolCallId);
      if (call) groups.set(message.toolCallId, piSubAgentModels(call.name, call.input, message.details));
    }
  }
  for (const tool of active) if (tool.subAgents?.length) groups.set(tool.id, tool.subAgents.slice(0, 20));
  const rows = new Map<string, SubAgentModelRow>();
  for (const [toolId, group] of groups) for (const [index, row] of group.entries()) {
    const id = row.id === String(index) ? `${toolId}:${row.id}` : row.id;
    rows.set(id, { ...row, id });
  }
  return [...rows.values()].slice(-20);
}
