import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { AgentSession, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { interruptedPiSubagents, savePiSubagents } from "./pi-subagent-store";
import type { WriteScopeReport } from "./tracked-write";
import { SUBMIT_REVIEW_TOOL } from "./dev-tasks-submit-review";
import { PI_SUBAGENT_MAX_JOBS, PI_SUBAGENT_MAX_RESULT, PI_SUBAGENT_MAX_STEPS, piSubagentSummary, type PiSubagent, type PiSubagentResult } from "./pi-subagent-types";

/** Built-ins that can change files. */
export const PI_SUBAGENT_WRITERS = ["write", "edit", "bash", "powershell"];
/**
 * A role that must change files (a plan author, an implementer) cannot work without a writing tool: refuse before
 * spawning, naming the cause, instead of starting an agent that can only say it was unable to do the work.
 */
export function requireWriterTools(role: string, tools: string[]): void {
  if (!tools.some((tool) => PI_SUBAGENT_WRITERS.includes(tool))) throw new Error(`${role}需要能修改文件的工具（write、edit 或 bash），但这个会话没有启用任何一个：请在聊天的工具设置里启用后再试（当前可用：${tools.join("、") || "无"}）`);
}

/** The SDK built-ins that cannot change anything. */
export const PI_SUBAGENT_READ_ONLY = ["read", "grep", "find", "ls"];

export interface PiSubagentRequest {
  agent?: string;
  task: string;
  provider?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  tools?: string[];
  timeoutSeconds?: number;
  /** Internal only (dev-task role runs); never part of the public spawn tool schema. */
  maxTurns?: number;
  /**
   * Internal only (dev-task reviewers): `tools` are the SDK's read-only built-ins (read, grep, find, ls) and are
   * granted whatever the parent has enabled or replaced: a reviewer that cannot read the change cannot review it.
   */
  readOnlyBuiltins?: boolean;
  /** Internal only (dev-task reviewers): the child gets the dev_task_submit_review tool for this kind of verdict. */
  verdictKind?: "tests" | "code" | "final";
  /** Internal only: absolute directory the child runs in (defaults to the parent cwd). */
  cwd?: string;
  /** Internal only: built-in edit/write may only modify files inside this absolute directory. */
  writeRoot?: string;
  /**
   * Internal only: called with the usage of every child assistant message (children are in-memory
   * sessions, so this is the only place their usage is visible). Errors are ignored.
   */
  onUsage?: (job: PiSubagent, usage: PiSubagentUsage) => void;
  /** Internal only: called once when the job has ended (after its final state is published). */
  onEnd?: (job: PiSubagent) => void;
}
/** Usage of one child assistant message; cost is the provider-reported total (0 when unknown). */
export interface PiSubagentUsage { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number }
/** Public spawn limit; internal callers (dev-task pipelines) may use up to PI_SUBAGENT_MAX_TIMEOUT. */
export const PI_SUBAGENT_PUBLIC_MAX_TIMEOUT = 1800;
export const PI_SUBAGENT_MAX_TIMEOUT = 3600;
export interface PiChildOptions { verdictKind?: "tests" | "code" | "final"; ctx: ExtensionContext; model: Model<Api>; thinkingLevel: ThinkingLevel; tools: string[]; name: string; signal: AbortSignal; cwd?: string; writeRoot?: string;
  /** Called after the write scope is installed (and after reloads) with the guarded/refused write-like tools. */
  onWriteScope?(report: WriteScopeReport): void }
export type PiChildSession = Pick<AgentSession, "model" | "thinkingLevel" | "subscribe" | "prompt" | "abort" | "dispose" | "getLastAssistantText" | "extensionRunner">;
type StopReason = "cancelled" | "timed_out" | "interrupted";
type Execution = { abort: AbortController; done: Promise<void>; ready(): void; reason?: StopReason; child?: PiChildSession;
  onUsage?: PiSubagentRequest["onUsage"]; onEnd?: PiSubagentRequest["onEnd"] };
declare global { var __piWebSubagentSlots: Set<string> | undefined; var __piWebActiveSubagentOwners: Set<string> | undefined; }
const slots = () => globalThis.__piWebSubagentSlots ??= new Set();
const clean = (value: unknown, max = 2000) => typeof value === "string" ? value.slice(0, max) : "";
const tokens = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
function usageOf(value: unknown): PiSubagentUsage {
  const usage = (value ?? {}) as { input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown; cost?: { total?: unknown } };
  return { input: tokens(usage.input), output: tokens(usage.output), cacheRead: tokens(usage.cacheRead), cacheWrite: tokens(usage.cacheWrite), cost: tokens(usage.cost?.total) };
}

export class PiSubagentRuntime {
  private jobs: PiSubagentResult[];
  private executions = new Map<string, Execution>();
  private closed = false;
  private change: (jobs: PiSubagent[]) => void = () => {};
  private settled: (job: PiSubagentResult) => void = () => {};
  constructor(readonly sessionId: string, private options: {
    createChild(options: PiChildOptions): Promise<PiChildSession>;
    allowedTools(): string[];
    beforeStart?(): Promise<void>;
    now?: () => number;
  }) { this.jobs = interruptedPiSubagents(sessionId); }
  attach(change: (jobs: PiSubagent[]) => void, settled: (job: PiSubagentResult) => void) { this.change = change; this.settled = settled; }
  list(): PiSubagent[] { return this.jobs.map(piSubagentSummary); }
  /** Built-in tools a child may receive (the parent's enabled built-ins). */
  enabledTools(): string[] { return [...this.options.allowedTools()]; }
  get(id: string): PiSubagentResult | undefined {
    const job = this.jobs.find((item) => item.id === id);
    return job ? { ...job, tools: [...job.tools], ...(job.steps ? { steps: job.steps.map((step) => ({ ...step })) } : {}) } : undefined;
  }
  hasActive(): boolean { return this.executions.size > 0; }
  pendingNotifications(): PiSubagentResult[] {
    return this.jobs.filter((job) => job.status !== "running" && job.notificationDelivered !== true).map((job) => this.get(job.id)!);
  }
  acknowledgeNotifications(ids: Set<string>): void {
    let changed = false;
    for (const job of this.jobs) {
      if (job.status === "running" || job.notificationDelivered === true || !ids.has(job.id)) continue;
      job.notificationDelivered = true; changed = true;
    }
    // Saved parent messages remain the dedupe evidence if this acknowledgement cannot be saved.
    if (changed) { try { savePiSubagents(this.sessionId, this.jobs); } catch { /* Never disrupt the parent prompt or cleanup. */ } }
  }
  private now() { return this.options.now?.() ?? Date.now(); }
  private publish() {
    try { savePiSubagents(this.sessionId, this.jobs); } catch { /* Storage failure must never defeat cancellation/cleanup. */ }
    try { this.change(this.list()); } catch { /* A disconnected viewer doesn't own the task. */ }
  }
  async spawn(args: PiSubagentRequest, ctx: ExtensionContext, signal?: AbortSignal): Promise<PiSubagent> {
    if (this.closed) throw new Error("Sub-agent runtime is closing");
    if (signal?.aborted) throw new Error("Sub-agent launch cancelled");
    if (!args.task?.trim() || args.task.length > 16000) throw new Error("A task of at most 16000 characters is required");
    const provider = args.provider ?? ctx.model?.provider, modelId = args.model ?? ctx.model?.id;
    if (!provider || !modelId) throw new Error("Select a model before starting a sub-agent");
    const model = ctx.modelRegistry.find(provider, modelId);
    if (!model) throw new Error(`Model not found: ${provider}/${modelId}`);
    const allowed = this.options.allowedTools();
    const tools = [...new Set(args.tools ?? allowed)];
    if (args.readOnlyBuiltins === true) {
      if (!tools.length || tools.some((tool) => !PI_SUBAGENT_READ_ONLY.includes(tool) && !(args.verdictKind && tool === SUBMIT_REVIEW_TOOL))) throw new Error("Read-only children get only the read, grep, find and ls built-in tools (and a reviewer's submit tool)");
    } else if (tools.some((tool) => !allowed.includes(tool))) throw new Error("Child tools must be enabled built-in tools of the parent session");
    const timeoutSeconds = args.timeoutSeconds ?? 600;
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > PI_SUBAGENT_MAX_TIMEOUT) throw new Error(`timeoutSeconds must be between 1 and ${PI_SUBAGENT_MAX_TIMEOUT}`);
    const directory = (value: unknown, field: "cwd" | "writeRoot") => {
      if (value === undefined) return undefined;
      let ok = false;
      try { ok = typeof value === "string" && isAbsolute(value) && statSync(value).isDirectory(); } catch { /* Reported below. */ }
      if (!ok) throw new Error(`${field} must be an existing absolute directory`);
      return value as string;
    };
    const cwd = directory(args.cwd, "cwd"), writeRoot = directory(args.writeRoot, "writeRoot");
    const maxTurns = args.maxTurns ?? 20;
    if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 200) throw new Error("maxTurns must be between 1 and 200");
    await this.options.beforeStart?.();
    if (this.closed || signal?.aborted) throw new Error("Sub-agent launch cancelled");
    if (this.executions.size >= 2 || slots().size >= 4) throw new Error("Sub-agent limit reached (2 per session, 4 across the server)");
    const id = randomUUID(), startedAt = this.now();
    const job: PiSubagentResult = { id, name: clean(args.agent?.trim() || "Worker", 80), status: "running", task: args.task, result: "", truncated: false,
      model: model.id, provider: model.provider, modelSource: "configured", thinkingLevel: args.thinkingLevel ?? ctx.thinkingLevel ?? "medium", thinkingSource: "configured",
      tools, turns: 0, timeoutSeconds, cwd: cwd ?? ctx.cwd, startedAt, updatedAt: startedAt, activity: "Starting", steps: [], stepsVersion: 0, stepsTruncated: false };
    while (this.jobs.length >= PI_SUBAGENT_MAX_JOBS) {
      const index = this.jobs.findIndex((item) => !this.executions.has(item.id));
      if (index < 0) throw new Error("Sub-agent history is full");
      this.jobs.splice(index, 1);
    }
    this.jobs.push(job);
    let ready: () => void = () => {};
    const initialized = new Promise<void>((resolve) => { ready = resolve; });
    const execution: Execution = { abort: new AbortController(), done: Promise.resolve(), ready, onUsage: args.onUsage, onEnd: args.onEnd };
    this.executions.set(id, execution); slots().add(id); (globalThis.__piWebActiveSubagentOwners ??= new Set()).add(this.sessionId); this.publish();
    execution.done = this.run(job, execution, ctx, model, job.thinkingLevel as ThinkingLevel, maxTurns, { cwd, writeRoot, ...(args.verdictKind ? { verdictKind: args.verdictKind } : {}) });
    // Creation resolves after SDK capabilities have clamped thinking, before returning the tool result.
    await initialized;
    return piSubagentSummary(job);
  }
  private async run(job: PiSubagentResult, execution: Execution, ctx: ExtensionContext, model: Model<Api>, thinkingLevel: ThinkingLevel, maxTurns: number, scope: { cwd?: string; writeRoot?: string; verdictKind?: "tests" | "code" | "final" }) {
    const signal = execution.abort.signal;
    let unsubscribe: (() => void) | undefined;
    let lastProgress = 0;
    let progressTimer: ReturnType<typeof setTimeout> | undefined;
    let runtimeModel = "";
    const timer = setTimeout(() => this.stop(job.id, "timed_out"), job.timeoutSeconds * 1000);
    timer.unref?.();
    const refresh = () => {
      if (!execution.child) return;
      const current = execution.child.model;
      const identity = `${current?.provider}/${current?.id}`;
      if (identity !== runtimeModel) {
        job.model = current?.id ?? job.model; job.provider = current?.provider ?? job.provider; runtimeModel = identity;
      }
      job.thinkingLevel = execution.child.thinkingLevel; job.modelSource = "reported"; job.thinkingSource = "reported";
    };
    const publishProgress = () => {
      const elapsed = this.now() - lastProgress;
      if (elapsed >= 1000) {
        clearTimeout(progressTimer); progressTimer = undefined;
        lastProgress = this.now(); this.publish();
      } else if (!progressTimer) {
        progressTimer = setTimeout(() => {
          progressTimer = undefined;
          if (!signal.aborted) { lastProgress = this.now(); this.publish(); }
        }, 1000 - elapsed);
        progressTimer.unref?.();
      }
    };
    try {
      const childPromise = this.options.createChild({ ctx, model, thinkingLevel, tools: job.tools, name: job.name, signal, ...(scope.verdictKind ? { verdictKind: scope.verdictKind } : {}),
        ...(scope.cwd ? { cwd: scope.cwd } : {}), ...(scope.writeRoot ? { writeRoot: scope.writeRoot, onWriteScope: (report: WriteScopeReport) => {
          if (signal.aborted) return;
          const notice = writeScopeNotice(report);
          if (notice === job.writeScopeNotice) return;
          job.writeScopeNotice = notice; job.updatedAt = this.now(); this.publish();
        } } : {}) });
      const child = await abortable(childPromise, signal, (late) => { void disposeChild(late); });
      execution.child = child; refresh(); job.activity = "Working"; job.updatedAt = this.now(); lastProgress = this.now(); this.publish(); execution.ready();
      const submitAttempts = new Map<string, string>();
      unsubscribe = child.subscribe((event) => {
        if (signal.aborted) return;
        refresh(); job.updatedAt = this.now();
        // A reviewer's verdict: the arguments of its first dev_task_submit_review call that the tool accepted, kept as
        // JSON text. Later calls never replace it, so a reviewer cannot shop for a better verdict.
        if (event.type === "tool_execution_start" && event.toolName === SUBMIT_REVIEW_TOOL) {
          try { submitAttempts.set(event.toolCallId, JSON.stringify(event.args ?? {}).slice(0, PI_SUBAGENT_MAX_RESULT)); } catch { /* No verdict recorded. */ }
        }
        if (event.type === "tool_execution_end" && event.toolName === SUBMIT_REVIEW_TOOL) {
          const attempt = submitAttempts.get(event.toolCallId);
          submitAttempts.delete(event.toolCallId);
          if (attempt !== undefined && !event.isError && job.submitted === undefined) job.submitted = attempt;
        }
        if (event.type === "tool_execution_start") {
          job.activity = `Running ${clean(event.toolName, 80)}`;
          if (event.toolCallId && !job.steps!.some((step) => step.id === event.toolCallId)) {
            job.steps!.push({ id: clean(event.toolCallId, 200), tool: clean(event.toolName, 80), status: "running", startedAt: this.now() });
            if (job.steps!.length > PI_SUBAGENT_MAX_STEPS) { job.steps!.shift(); job.stepsTruncated = true; }
            job.stepsVersion!++;
          }
        }
        if (event.type === "tool_execution_end") {
          const step = job.steps!.find((step) => step.id === event.toolCallId);
          if (step?.status === "running") {
            step.status = event.isError ? "failed" : "completed"; step.completedAt = this.now(); job.stepsVersion!++;
          }
          const active = job.steps!.findLast((step) => step.status === "running");
          job.activity = active ? `Running ${active.tool}` : event.isError ? `Failed ${clean(event.toolName, 80)}` : "Working";
        }
        if (event.type === "turn_end" && ++job.turns >= maxTurns && event.message.role === "assistant" && event.message.content.some((block) => block.type === "toolCall")) { job.error = `Sub-agent reached its ${maxTurns}-turn limit`; this.stop(job.id, "cancelled"); }
        if (event.type === "message_end" && event.message.role === "assistant") {
          if (event.message.provider) job.provider = clean(event.message.provider, 200);
          job.model = clean(event.message.responseModel ?? event.message.model ?? job.model, 200);
          if (event.message.stopReason === "error") job.error = clean(event.message.errorMessage || "Child model request failed");
          else job.error = undefined;
          const measured = usageOf(event.message.usage);
          const amount = measured.input + measured.output + measured.cacheRead + measured.cacheWrite;
          const current = job.metering ?? { tokens: 0, cost: 0, partial: false };
          job.metering = { tokens: current.tokens + amount, cost: current.cost + measured.cost,
            partial: current.partial || !amount || !Number.isFinite(event.message.usage?.cost?.total) };
          try { execution.onUsage?.(piSubagentSummary(job), measured); } catch { /* Counting never disturbs the child. */ }
        }
        if (event.type !== "message_update") publishProgress();
      });
      await abortable(child.prompt(job.task), signal);
      const output = child.getLastAssistantText() ?? "";
      job.result = output.slice(0, PI_SUBAGENT_MAX_RESULT); job.truncated = output.length > PI_SUBAGENT_MAX_RESULT;
      job.status = job.error ? "failed" : "completed";
    } catch (error) {
      job.status = execution.reason ?? "failed";
      if (!signal.aborted) job.error = clean(error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timer); clearTimeout(progressTimer); unsubscribe?.();
      if (execution.child) { await disposeChild(execution.child); execution.child = undefined; }
      if (execution.reason) job.status = execution.reason;
      job.completedAt = job.updatedAt = this.now();
      job.notificationDelivered = false;
      for (const step of job.steps!) {
        if (step.status !== "running") continue;
        step.status = job.status === "cancelled" || job.status === "timed_out" ? job.status : "interrupted";
        step.completedAt = job.completedAt; job.stepsVersion!++;
      }
      job.activity = job.status === "completed" ? "Done" : job.status === "timed_out" ? "Timed out" : job.status === "cancelled" ? "Stopped" : job.status === "interrupted" ? "Runtime ended" : "Failed";
      this.executions.delete(job.id); slots().delete(job.id);
      if (!this.executions.size) globalThis.__piWebActiveSubagentOwners?.delete(this.sessionId);
      execution.ready(); this.publish();
      try { execution.onEnd?.(piSubagentSummary(job)); } catch { /* Counting never disturbs the job's settlement. */ }
      try { if (!this.closed) this.settled(this.get(job.id)!); } catch { /* Result stays available even when notification fails. */ }
    }
  }
  private stop(id: string, reason: StopReason) {
    const execution = this.executions.get(id);
    const job = this.jobs.find((item) => item.id === id);
    if (!execution || execution.abort.signal.aborted || job?.status !== "running") return;
    execution.reason = reason;
    execution.abort.abort(new Error(reason === "timed_out" ? "Sub-agent timed out" : "Sub-agent cancelled"));
    if (job) { job.activity = "Stopping"; job.updatedAt = this.now(); this.publish(); }
  }
  async cancel(id: string): Promise<PiSubagentResult> {
    if (!this.get(id)) throw new Error("Sub-agent not found");
    this.stop(id, "cancelled"); await this.executions.get(id)?.done;
    return this.get(id)!;
  }
  async result(id: string, waitSeconds = 0, signal?: AbortSignal): Promise<PiSubagentResult> {
    if (!this.get(id)) throw new Error("Sub-agent not found");
    const execution = this.executions.get(id);
    if (execution && waitSeconds > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { await abortable(Promise.race([execution.done, new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.min(30, waitSeconds) * 1000); })]), signal); }
      finally { if (timer) clearTimeout(timer); }
    }
    return this.get(id)!;
  }
  async dispose() {
    this.closed = true;
    // Shutdown/deletion is not a user cancellation: the jobs end interrupted (their runtime ended).
    for (const id of this.executions.keys()) this.stop(id, "interrupted");
    await Promise.all([...this.executions.values()].map((execution) => execution.done));
    this.change = () => {}; this.settled = () => {};
  }
}

async function abortable<T>(promise: Promise<T>, signal?: AbortSignal, late?: (value: T) => void): Promise<T> {
  if (!signal) return promise;
  let abort: () => void = () => {};
  const guarded = promise.then((value) => { if (signal.aborted) { late?.(value); throw signal.reason; } return value; });
  try { return await Promise.race([guarded, new Promise<never>((_, reject) => { abort = () => reject(signal.reason); signal.addEventListener("abort", abort, { once: true }); if (signal.aborted) abort(); })]); }
  finally { signal.removeEventListener("abort", abort); }
}

/** Which extension write-like tools were confined by a path pre-check or refused outright. */
export function writeScopeNotice(report: WriteScopeReport): string | undefined {
  const parts = [report.wrapped.length ? `path-checked extension tools: ${report.wrapped.join(", ")}` : "",
    report.refused.length ? `refused (cannot be confined): ${report.refused.join(", ")}` : ""].filter(Boolean);
  return parts.length ? clean(`Write scope ${report.root}: ${parts.join("; ")}.`, 1000) : undefined;
}

export async function disposeChild(child: PiChildSession): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([(async () => { await child.abort(); await child.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" }); })(),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, 4000); })]);
  } catch { /* The SDK must still detach after a broken extension/provider. */ }
  finally { if (timer) clearTimeout(timer); try { child.dispose(); } catch { /* Always release runtime ownership. */ } }
}
