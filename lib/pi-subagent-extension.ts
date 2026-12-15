import { createAgentSessionFromServices, createAgentSessionServices, getAgentDir, SessionManager, type AgentSession, type ExtensionContext, type ExtensionUIContext, type InlineExtension, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { AgentSessionLike } from "./pi-types";
import { createBashWatchdogExtension } from "./bash-watchdog";
import { createSubmitReviewExtension } from "./dev-tasks-submit-review";
import { createQuestionIntegrityExtension } from "./question-integrity";
import { installTrackedWrite, installWriteScope, writeScopeReport } from "./tracked-write";
import { normalizeConfiguredModelCompat } from "./models-config-file";
import { disposeChild, PI_SUBAGENT_PUBLIC_MAX_TIMEOUT, PiSubagentRuntime, type PiChildOptions, type PiSubagentRequest } from "./pi-subagent-runtime";

export const PI_SUBAGENT_BUILTINS = ["read", "bash", "edit", "write", "grep", "find", "ls", "powershell"];

/** SDK sessions load the same native instruction/resource and extension policy path. */
export async function createPiSubagentChild(options: PiChildOptions, parent: AgentSessionLike): Promise<AgentSession> {
  const cwd = options.cwd ?? options.ctx.cwd;
  const services = await createAgentSessionServices({ cwd, agentDir: getAgentDir(),
    modelRuntime: parent.modelRuntime as ModelRuntime, modelRuntimeSignal: options.signal,
    resourceLoaderOptions: { extensionFactories: [createBashWatchdogExtension(), createQuestionIntegrityExtension(), ...(options.verdictKind ? [createSubmitReviewExtension(options.verdictKind)] : [])],
      appendSystemPrompt: [`You are the ${options.name} sub-agent. Complete the self-contained assigned task. Return a concise result with evidence. You have only the specified built-in tools; do not start other agents.`] },
  });
  if (options.signal.aborted) throw options.signal.reason;
  const { session } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.inMemory(cwd),
    model: normalizeConfiguredModelCompat(options.model), thinkingLevel: options.thinkingLevel, tools: options.tools });
  try {
    // Dialogs still pass through the owner's UI and cancellation signal.
    const ui = options.ctx.ui;
    const title = (value: string) => `${options.name}: ${value}`;
    const childUi: ExtensionUIContext = { ...ui,
      select: (label, values, opts) => ui.select(title(label), values, { ...opts, signal: options.signal }),
      confirm: (label, message, opts) => ui.confirm(title(label), message, { ...opts, signal: options.signal }),
      input: (label, placeholder, opts) => ui.input(title(label), placeholder, { ...opts, signal: options.signal }),
    };
    await session.bindExtensions({ mode: options.ctx.mode, uiContext: childUi });
    if (options.writeRoot) {
      // Install first: an optional call would skip evaluating its argument without a listener.
      const report = installWriteScope(session, options.writeRoot);
      options.onWriteScope?.(report);
    } else installTrackedWrite(session, cwd);
    // Children have no wrapper to reinstall after an SDK reload replaces the built-in
    // definitions; reinstall here so change tracking and the write scope survive it.
    const reload = session.reload.bind(session);
    session.reload = async (...args: Parameters<typeof reload>) => {
      try { return await reload(...args); } finally {
        installTrackedWrite(session, cwd);
        const report = writeScopeReport(session);
        if (report) options.onWriteScope?.(report);
      }
    };
    if (options.signal.aborted) throw options.signal.reason;
    return session;
  } catch (error) { await disposeChild(session); throw error; }
}

export function createPiSubagentRuntime(sessionId: string, parent: () => AgentSessionLike | null, beforeStart: () => Promise<void>) {
  return new PiSubagentRuntime(sessionId, {
    // By name, whoever provides the tool: an editing extension that replaces read/edit/write/bash is the parent's own
    // tool, and a child with a write scope gets the path guard on any write-like tool (tracked-write.ts).
    allowedTools: () => {
      const host = parent();
      return host?.getActiveToolNames().filter((name) => PI_SUBAGENT_BUILTINS.includes(name) && host.getAllTools().some((tool) => tool.name === name)) ?? [];
    }, beforeStart,
    createChild: (options) => {
      const host = parent(); if (!host) throw new Error("Parent session is unavailable");
      return createPiSubagentChild(options, host);
    },
  });
}

export function createPiSubagentExtension(runtime: PiSubagentRuntime, changed: () => void): InlineExtension {
  return { name: "tianforge-subagents", factory(pi) {
    runtime.attach(() => changed(), () => {});
    const customType = "tianforge-subagent-result";
    const pending = (ctx: Pick<ExtensionContext, "sessionManager">) => {
      const jobs = runtime.pendingNotifications();
      if (!jobs.length) return jobs;
      const ids = new Set(jobs.map((job) => job.id)), delivered = new Set<string>();
      for (const entry of ctx.sessionManager.getEntries()) {
        if (entry.type !== "custom_message" || entry.customType !== customType || !entry.details || typeof entry.details !== "object") continue;
        const details = entry.details as { id?: unknown; jobIds?: unknown };
        // Recognize both the previous per-job notices and the durable batch format.
        const savedIds = Array.isArray(details.jobIds) ? details.jobIds : [details.id];
        for (const id of savedIds) if (typeof id === "string" && ids.has(id)) delivered.add(id);
        if (delivered.size === ids.size) break;
      }
      runtime.acknowledgeNotifications(delivered);
      return jobs.filter((job) => !delivered.has(job.id));
    };
    pi.on("before_agent_start", (_event, ctx) => {
      const jobs = pending(ctx);
      if (!jobs.length) return;
      // Inject only into an explicitly started parent turn. Pending state stays on disk
      // until a matching custom message is saved, including across reload and restart.
      return { message: { customType, display: false,
        content: jobs.map((job) => `Sub-agent ${job.name} (${job.id}) ${job.status}. Model: ${job.provider}/${job.model}; thinking: ${job.thinkingLevel}. ${job.error || ""} ${job.writeScopeNotice ? job.writeScopeNotice + " " : ""}Use tianforge_subagent_result to read its saved result.`).join("\n"),
        details: { jobIds: jobs.map((job) => job.id) } } };
    });
    // message_end hooks precede SDK persistence; acknowledge from saved entries instead.
    pi.on("agent_end", (_event, ctx) => { pending(ctx); });
    const response = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], details: value });
    pi.registerTool({ name: "tianforge_subagent_spawn", label: "Start sub-agent",
      description: "Start a TianForge background sub-agent. Returns the runtime-selected model/thinking and task ID. Supply a self-contained task; no parent transcript is copied. Read its result or cancel it using the other tianforge_subagent tools.",
      promptGuidelines: ["Prefer TianForge's managed sub-agent tools for delegation in this workspace. Delegate only bounded independent work. Shared-workspace writers must work on different files. Do useful work after launching; use result(waitSeconds) when the result is needed, rather than polling list."],
      parameters: { type: "object", properties: {
        agent: { type: "string", maxLength: 80, description: "Short display name for this task" },
        task: { type: "string", minLength: 1, maxLength: 16000 }, provider: { type: "string", maxLength: 200 }, model: { type: "string", maxLength: 200 },
        thinkingLevel: { type: "string", enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
        tools: { type: "array", items: { type: "string", enum: PI_SUBAGENT_BUILTINS }, maxItems: 8 },
        timeoutSeconds: { type: "integer", minimum: 1, maximum: PI_SUBAGENT_PUBLIC_MAX_TIMEOUT },
      }, required: ["task"], additionalProperties: false },
      async execute(_id, input, signal, _update, ctx) {
        // Pick public fields only: cwd, writeRoot and maxTurns are internal-only request fields.
        const { agent, task, provider, model, thinkingLevel, tools, timeoutSeconds } = input as PiSubagentRequest;
        if (timeoutSeconds !== undefined && timeoutSeconds > PI_SUBAGENT_PUBLIC_MAX_TIMEOUT) throw new Error(`timeoutSeconds must be between 1 and ${PI_SUBAGENT_PUBLIC_MAX_TIMEOUT}`);
        const request: PiSubagentRequest = { task };
        for (const [key, value] of Object.entries({ agent, provider, model, thinkingLevel, tools, timeoutSeconds })) if (value !== undefined) Object.assign(request, { [key]: value });
        const job = await runtime.spawn(request, ctx, signal);
        return response({ agent: { ...job, agent: job.name, modelId: job.modelSource === "reported" ? job.model : undefined, effectiveThinkingLevel: job.thinkingSource === "reported" ? job.thinkingLevel : undefined } });
      },
    });
    pi.registerTool({ name: "tianforge_subagent_list", label: "List sub-agents", description: "List managed sub-agent states and effective model/thinking metadata. Does not start or poll child sessions.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      async execute() { return response({ agents: runtime.list().map((job) => ({ ...job, agent: job.name, modelId: job.modelSource === "reported" ? job.model : undefined, effectiveThinkingLevel: job.thinkingSource === "reported" ? job.thinkingLevel : undefined })) }); },
    });
    pi.registerTool({ name: "tianforge_subagent_result", label: "Read sub-agent result", description: "Read a bounded saved result, optionally wait up to 30 seconds for completion. Cancelling the wait leaves the background task running.",
      parameters: { type: "object", properties: { id: { type: "string", maxLength: 80 }, waitSeconds: { type: "integer", minimum: 0, maximum: 30 } }, required: ["id"], additionalProperties: false },
      async execute(_id, input, signal) { const args = input as { id: string; waitSeconds?: number }; return response(await runtime.result(args.id, args.waitSeconds, signal)); },
    });
    pi.registerTool({ name: "tianforge_subagent_cancel", label: "Stop sub-agent", description: "Cancel an owned background sub-agent and wait for its SDK/provider/tool cleanup.",
      parameters: { type: "object", properties: { id: { type: "string", maxLength: 80 } }, required: ["id"], additionalProperties: false },
      async execute(_id, input) { return response(await runtime.cancel((input as { id: string }).id)); },
    });
  } };
}
