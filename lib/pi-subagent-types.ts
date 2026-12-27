import type { SubAgentModelInfo } from "./sub-agent-model";

export type PiSubagentStatus = "running" | "completed" | "failed" | "cancelled" | "timed_out" | "interrupted";
export interface PiSubagent extends SubAgentModelInfo {
  id: string;
  name: string;
  status: PiSubagentStatus;
  startedAt: number;
  updatedAt: number;
  completedAt?: number;
  activity?: string;
  error?: string;
  tools: string[];
  metering?: { tokens: number; cost: number; partial: boolean };
  turns: number;
  timeoutSeconds: number;
  /** Working directory of the child; absent on records saved before it was recorded. */
  cwd?: string;
  /** Extension write-like tools that were path-checked or refused under a write scope. */
  writeScopeNotice?: string;
  stepsVersion?: number;
}
export interface PiSubagentStep {
  id: string;
  tool: string;
  status: "running" | "completed" | "failed" | "cancelled" | "timed_out" | "interrupted";
  startedAt: number;
  completedAt?: number;
}
export interface PiSubagentResult extends PiSubagent {
  task: string;
  result: string;
  truncated: boolean;
  steps?: PiSubagentStep[];
  stepsTruncated?: boolean;
  /** Durable acknowledgement; false/absent terminal records await the next parent prompt. */
  notificationDelivered?: boolean;
  /** Dev-task reviewers: the arguments of their dev_task_submit_review call (JSON text, at most 32 KiB). Internal. */
  submitted?: string;
}
export const PI_SUBAGENT_PREFIX = "tianforge_subagent_";
export const PI_SUBAGENT_MAX_RESULT = 32 * 1024;
export const PI_SUBAGENT_MAX_JOBS = 20;
export const PI_SUBAGENT_MAX_STEPS = 50;

/** Tool metadata only. Arguments, tool output and model text stay out of the trace. */
export function normalizePiSubagentSteps(value: unknown): PiSubagentStep[] {
  if (!Array.isArray(value)) return [];
  return value.slice(-PI_SUBAGENT_MAX_STEPS).flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as PiSubagentStep;
    if (typeof row.id !== "string" || !row.id || typeof row.tool !== "string" || !row.tool
      || !["running", "completed", "failed", "cancelled", "timed_out", "interrupted"].includes(row.status)
      || !Number.isFinite(row.startedAt) || row.startedAt < 0) return [];
    return [{ id: row.id.slice(0, 200), tool: row.tool.slice(0, 80), status: row.status, startedAt: row.startedAt,
      ...(typeof row.completedAt === "number" && Number.isFinite(row.completedAt) && row.completedAt >= row.startedAt ? { completedAt: row.completedAt } : {}) }];
  });
}

export function piSubagentSummary(job: PiSubagentResult): PiSubagent {
  return { id: job.id, name: job.name, status: job.status, startedAt: job.startedAt, updatedAt: job.updatedAt, completedAt: job.completedAt,
    model: job.model, provider: job.provider, modelSource: job.modelSource, thinkingLevel: job.thinkingLevel, thinkingSource: job.thinkingSource,
    ...(job.metering && { metering: { ...job.metering } }),
    activity: job.activity, error: job.error, tools: [...job.tools], turns: job.turns, timeoutSeconds: job.timeoutSeconds,
    ...(job.cwd !== undefined ? { cwd: job.cwd } : {}),
    ...(job.writeScopeNotice !== undefined ? { writeScopeNotice: job.writeScopeNotice } : {}),
    ...(job.stepsVersion !== undefined ? { stepsVersion: job.stepsVersion } : {}) };
}

/** Validate saved/wire metadata and keep arbitrary plugin/transcript fields out of the UI. */
export function normalizePiSubagents(value: unknown): PiSubagent[] {
  if (!Array.isArray(value)) return [];
  return value.slice(-PI_SUBAGENT_MAX_JOBS).flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as PiSubagent;
    if (typeof row.id !== "string" || !/^[a-f0-9-]{36}$/.test(row.id) || typeof row.name !== "string"
      || !["running", "completed", "failed", "cancelled", "timed_out", "interrupted"].includes(row.status)
      || !Number.isFinite(row.startedAt) || !Number.isFinite(row.updatedAt)) return [];
    const text = (value: unknown, limit = 200) => typeof value === "string" ? value.slice(0, limit) : undefined;
    return [{ id: row.id, name: row.name.slice(0, 80), status: row.status, startedAt: row.startedAt, updatedAt: row.updatedAt,
      ...(Number.isFinite(row.completedAt) ? { completedAt: row.completedAt } : {}),
      model: text(row.model), provider: text(row.provider), modelSource: row.modelSource === "reported" ? "reported" as const : "configured" as const,
      thinkingLevel: text(row.thinkingLevel, 20), thinkingSource: row.thinkingSource === "reported" ? "reported" as const : "configured" as const,
      activity: text(row.activity), error: text(row.error, 2000),
      tools: Array.isArray(row.tools) ? row.tools.filter((tool): tool is string => typeof tool === "string").slice(0, 10).map((tool) => tool.slice(0, 80)) : [],
      ...(row.metering && Number.isSafeInteger(row.metering.tokens) && row.metering.tokens >= 0 && Number.isFinite(row.metering.cost) && row.metering.cost >= 0 &&
        { metering: { tokens: row.metering.tokens, cost: row.metering.cost, partial: row.metering.partial !== false } }),
      turns: Number.isSafeInteger(row.turns) && row.turns >= 0 ? row.turns : 0,
      timeoutSeconds: Number.isFinite(row.timeoutSeconds) ? row.timeoutSeconds : 600,
      ...(typeof row.cwd === "string" && row.cwd ? { cwd: row.cwd.slice(0, 4096) } : {}),
      ...(typeof row.writeScopeNotice === "string" && row.writeScopeNotice ? { writeScopeNotice: row.writeScopeNotice.slice(0, 1000) } : {}),
      ...(Number.isSafeInteger(row.stepsVersion) && row.stepsVersion! >= 0 ? { stepsVersion: row.stepsVersion } : {}) }];
  });
}

/** A delayed cancel/state response cannot turn a newer completed task back into running. */
export function mergePiSubagents(current: PiSubagent[], incoming: unknown): PiSubagent[] {
  const next = normalizePiSubagents(incoming), previous = new Map(current.map((job) => [job.id, job]));
  if (!next.length) return [];
  const latest = Math.max(...next.map((job) => job.updatedAt));
  const ids = new Set(next.map((job) => job.id));
  return [...next.map((job) => {
    const old = previous.get(job.id);
    return old && (old.updatedAt > job.updatedAt || (old.updatedAt === job.updatedAt && ((old.stepsVersion ?? -1) > (job.stepsVersion ?? -1) || (old.status !== "running" && job.status === "running")))) ? old : job;
  }), ...current.filter((job) => !ids.has(job.id) && job.updatedAt > latest)].sort((a, b) => a.startedAt - b.startedAt).slice(-PI_SUBAGENT_MAX_JOBS);
}

/** Explicit reads and pushed-revision reads may settle in either order. */
export function mergePiSubagentResult(current: PiSubagentResult | null, incoming: PiSubagentResult): PiSubagentResult {
  if (!current || current.id !== incoming.id) return incoming;
  if (current.updatedAt > incoming.updatedAt || (current.stepsVersion ?? -1) > (incoming.stepsVersion ?? -1)
    || (current.status !== "running" && incoming.status === "running")) return current;
  return incoming;
}
