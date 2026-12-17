import type { ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { requireWriterTools, type PiSubagentRuntime } from "./pi-subagent-runtime";
import { createPipeline, nextStep, registerPipelineTools, type PipelineCore } from "./dev-tasks-pipeline-tools";
import { recordMainUsage } from "./dev-tasks-usage";
import { notifyDraftChange, notifyTaskChange } from "./dev-tasks-notify";
import { GUIDES, GUIDE_TOPICS } from "./dev-tasks-guides";
import { stageBreadcrumb } from "./dev-tasks-breadcrumb";
import { syncedDevTaskTools } from "./dev-tasks-tools";
import { autoConfirmChoices, targetHead } from "./dev-tasks-autonomy";
import { coordinatorNudgeText, countHandsOnCall, countToolCall, progressNudgeText, resetCoordinatorRun, resetToolCalls } from "./dev-tasks-progress-nudge";
import { implementationTarget, lockedTarget } from "./dev-tasks-implementation";
import { targetNotice } from "./dev-tasks-implementation-notice";

// Minimal local view of the dev-tasks core; shared TS types arrive with the API types.
type RoleModel = { provider: string; model: string; thinkingLevel: ThinkingLevel };
type Roles = Record<string, RoleModel | null>;
type Draft = { id: string; version: string; state: string; roles: Roles };
type Session = { engine: "pi"; id: string };
type Core = PipelineCore & {
  startDraft(cwd: string, input: { title: string; mainSession: Session }): Draft;
  loadDraft(cwd: string, id: string): Draft;
  show(cwd: string, id: string): unknown;
  setDraftState(cwd: string, id: string, version: string, state: string): Draft;
  enterRoleStage(cwd: string, id: string, role: "author" | "reviewer"): Draft;
  setDraftTitle(cwd: string, id: string, version: string, title: string): Draft;
  recordReview(cwd: string, id: string, version: string, round: unknown): Draft;
  planReady(cwd: string, id: string, version: string): { draft: Draft; errors: string[]; disputes: unknown[] };
  loadPlan(cwd: string, id: string): { plan: unknown; errors: string[] };
  list(cwd: string): unknown;
  updateSpec(cwd: string, id: string, version: string, specId: string, patch: unknown, by: "agent"): unknown;
  setSpecDoor(cwd: string, id: string, version: string, specId: string, door: string, by: "agent"): unknown;
  sameModelWarning(roles: Roles, main: RoleModel | null): string | null;
  confirmDraft(cwd: string, id: string, version: string, input: unknown): { id: string; version: string; title: string; status: string };
  completeTask(cwd: string, id: string, version: string, gate?: { targetHead?: string | null | (() => string | null); detail?: string }): { id: string; version: string; title: string; status: string; targetPath?: string };
  summaryWritten(cwd: string, id: string): boolean;
  addRuling(cwd: string, id: string, ruling: { decision: string; reason: string; cost: string; specId?: string }): { ruling: unknown; duplicate: boolean; count: number };
};
// Loaded on first tool use so plain importers of rpc-manager (tests without the @/ alias) still load.
let loaded: Core | undefined;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const core = (): Core => loaded ??= require("@/server/dev-tasks/index.cjs") as Core;
const fields = <T,>(input: unknown) => input as T;

const response = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], details: value });
// Core failures carry an HTTP-like status: surface only their message as the tool error.
function call<T>(fn: () => T): T {
  try { return fn(); }
  catch (error) {
    if (error && typeof error === "object" && "status" in error) throw new Error(error instanceof Error ? error.message : String(error));
    throw error;
  }
}

const ID = { type: "string", minLength: 1, maxLength: 90 } as const;
const VERSION = { type: "string", minLength: 1, maxLength: 64 } as const;
const AGENTS = { author: "方案编写", reviewer: "方案评审" } as const;
// The reviewer judges plan.json; it must not be able to edit it (or anything else).
const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];

export function createDevTasksExtension(runtime: PiSubagentRuntime, sessionId: () => string): InlineExtension {
  return { name: "tianforge-dev-tasks", hidden: true, factory(pi) {
    const deps = { runtime, sessionId, core, call, response, mainModel };
    const pipeline = createPipeline(deps);
    // Main chat usage: every assistant message counts for this chat's single open task (resolved
    // when the batch is written, see dev-tasks-usage.ts). Draft-stage messages count for nothing.
    pi.on("message_end", (event, ctx) => {
      if (event.message.role !== "assistant") return;
      try { recordMainUsage(core(), { cwd: ctx.cwd, sessionId: sessionId() }, event.message.usage); } catch { /* Counting never disturbs the chat. */ }
    });
    pi.registerTool({ name: "dev_task_draft_start", label: "Start task draft",
      description: "Start a development-task alignment draft for this project, owned by this chat. Returns the draft and its version.",
      promptGuidelines: ["确认只能由用户在卡片中完成；不要声称任务已确认。"],
      parameters: { type: "object", properties: { title: { type: "string", minLength: 1, maxLength: 120 } }, required: ["title"], additionalProperties: false },
      async execute(_id, input, _signal, _update, ctx) {
        const { title } = fields<{ title: string }>(input);
        const draft = call(() => core().startDraft(ctx.cwd, { title, mainSession: { engine: "pi", id: sessionId() } }));
        syncTools(ctx.cwd, true);
        // Say up front when this folder cannot run the sub-agent pipeline, so the user hears it before aligning.
        const target = implementationTarget(ctx.cwd), notice = targetNotice(target);
        return response({ draft, implementation: target, ...(notice ? { notice: `${notice} 现在就告诉用户这一点，再继续对齐。` } : {}) });
      },
    });
    pi.registerTool({ name: "dev_task_status", label: "Read task status",
      description: "Read the current on-disk state of a draft (with its plan and review) or a task. Without IDs, list this project's drafts and tasks. Read it when you need a version for a write, the full records, or are unsure of the state; the <dev-task-state> note already shows where you are.",
      parameters: { type: "object", properties: { draftId: ID, taskId: ID, full: { type: "boolean", description: "Pipeline tasks: return the whole record (steps, test cases, check logs, decisions) instead of the compact summary" } }, additionalProperties: false },
      async execute(_id, input, _signal, _update, ctx) {
        const { draftId, taskId, full } = fields<{ draftId?: string; taskId?: string; full?: boolean }>(input);
        // list() already carries the drafts.
        // The same note the per-turn hook sends: wake turns bypass that hook and read it here.
        const note = breadcrumbFor(ctx.cwd, sessionId());
        if (!draftId && !taskId) return response(call(() => ({ ...(core().list(ctx.cwd) as object), ...(note ? { stateNote: note } : {}) })));
        return response(call(() => ({
          ...(note ? { stateNote: note } : {}),
          ...(draftId ? { draft: core().loadDraft(ctx.cwd, draftId), plan: core().loadPlan(ctx.cwd, draftId) } : {}),
          // Pipeline tasks: settle ended jobs, mark lost ones interrupted, add per-spec next steps.
          ...(taskId ? withRevision(ctx.cwd, pipeline.status(ctx.cwd, taskId, full === true)) : {}),
        })));
      },
    });
    pi.registerTool({ name: "dev_task_draft_state", label: "Move task draft",
      description: "Move a draft to planning or reviewing, or abandon it, and/or give it a real title (the draft starts with a placeholder: set `title` as soon as the goal is clear). Submitting for confirmation uses dev_task_plan_ready; only the user confirms.",
      parameters: { type: "object", properties: { draftId: ID, version: VERSION, state: { type: "string", enum: ["planning", "reviewing", "abandoned"] }, title: { type: "string", minLength: 1, maxLength: 120 } }, required: ["draftId", "version"], additionalProperties: false },
      async execute(_id, input, _signal, _update, ctx) {
        const { draftId, version, state, title } = fields<{ draftId: string; version: string; state?: string; title?: string }>(input);
        if (!state && !title) throw new Error("Give a state, a title, or both");
        return response({ draft: call(() => {
          const draft = title ? core().setDraftTitle(ctx.cwd, draftId, version, title) : null;
          return state ? core().setDraftState(ctx.cwd, draftId, draft?.version ?? version, state) : draft!;
        }) });
      },
    });
    pi.registerTool({ name: "dev_task_run_role", label: "Run plan role",
      description: "Start the draft's plan author or plan reviewer as a background sub-agent with the role's configured model (the current chat model when unset). Returns the job and a warning when author and reviewer share a model.",
      parameters: { type: "object", properties: { draftId: ID, role: { type: "string", enum: ["author", "reviewer"] }, task: { type: "string", minLength: 1, maxLength: 16000 } }, required: ["draftId", "role", "task"], additionalProperties: false },
      async execute(_id, input, signal, _update, ctx) {
        const { draftId, role, task } = fields<{ draftId: string; role: "author" | "reviewer"; task: string }>(input);
        const draft = call(() => core().loadDraft(ctx.cwd, draftId));
        if (draft.state === "confirmed" || draft.state === "abandoned") throw new Error("This draft is closed");
        // The reviewer reviews a written plan: refuse before spawning anything when plan.json is missing or invalid.
        if (role === "reviewer") {
          const { plan, errors } = core().loadPlan(ctx.cwd, draftId);
          if (!plan || errors.length) throw new Error(`先写好方案再评审：dev-tasks/drafts/${draftId}/plan.json ${plan ? `未通过校验（${errors.slice(0, 3).join("；")}）` : "还不存在"}`);
        }
        const main = mainModel(ctx);
        const configured = draft.roles[role] ?? null;
        if (configured && !ctx.modelRegistry.find(configured.provider, configured.model)) throw new Error(`Model for role ${role} not found: ${configured.provider}/${configured.model}`);
        const selected = configured ?? main;
        if (role === "author") requireWriterTools("方案作者", runtime.enabledTools());
        if (!selected) throw new Error(`Select a model before running the ${role} role`);
        const warning = core().sameModelWarning(draft.roles, main);
        // Reviewers always get the read-only built-ins: a parent that replaced `read` (an editing extension) or has grep/find/ls off must not leave them blind.
        const tools = role === "reviewer" ? [...READ_ONLY_TOOLS] : undefined;
        // The author gets the plan.json contract from the server, so the main chat's Skill need not carry it.
        const authorTask = role === "author" ? `${task}\n\n---\n## plan.json contract\n\n${GUIDES.plan_contract}` : task;
        if (authorTask.length > 16000) throw new Error(`task 过长：作者任务会附上约 ${GUIDES.plan_contract.length} 字的 plan.json 契约，请把 task 缩短到 ${16000 - GUIDES.plan_contract.length - 40} 字以内（只给路径和要求）`);
        const job = await runtime.spawn({ agent: AGENTS[role], task: authorTask, tools, ...(role === "reviewer" ? { readOnlyBuiltins: true } : {}), provider: selected.provider, model: selected.model, thinkingLevel: selected.thinkingLevel, maxTurns: 80, timeoutSeconds: 1800 }, ctx, signal);
        // The role is running: move the draft's stage with it (best effort — the job is already started).
        try { core().enterRoleStage(ctx.cwd, draftId, role); } catch { /* stage stays; the model can still call dev_task_draft_state */ }
        return response({ job, warning });
      },
    });
    pi.registerTool({ name: "dev_task_plan_review_record", label: "Record plan review",
      description: "Record one plan review round (at most 3) for a draft under review: verdicts on earlier issues, new issues and the author's replies.",
      parameters: { type: "object", properties: {
        draftId: ID, version: VERSION, round: { type: "integer", minimum: 1, maximum: 3 },
        verdicts: { type: "array", maxItems: 200, items: { type: "object", properties: { issueId: { type: "string" }, resolved: { type: "boolean" } }, required: ["issueId", "resolved"], additionalProperties: false } },
        issues: { type: "array", maxItems: 100, items: { type: "object", properties: {
          id: { type: "string" }, severity: { type: "string", enum: ["critical", "important", "minor"] }, target: { type: "string", enum: ["plan", "tests"] },
          specId: { type: "string" }, text: { type: "string", maxLength: 2000 } }, required: ["id", "severity", "target", "text"], additionalProperties: false } },
        replies: { type: "array", maxItems: 200, items: { type: "object", properties: { issueId: { type: "string" }, action: { type: "string", enum: ["changed", "rebutted"] }, note: { type: "string", maxLength: 2000 } }, required: ["issueId", "action", "note"], additionalProperties: false } },
      }, required: ["draftId", "version", "round", "verdicts", "issues"], additionalProperties: false },
      async execute(_id, input, _signal, _update, ctx) {
        const { draftId, version, ...round } = fields<{ draftId: string; version: string; round: number; verdicts: unknown[]; issues: unknown[]; replies?: unknown[] }>(input);
        return response({ draft: call(() => core().recordReview(ctx.cwd, draftId, version, round)) });
      },
    });
    pi.registerTool({ name: "dev_task_plan_ready", label: "Submit plan for confirmation",
      description: "Validate the reviewed plan and, when it has no errors, hand it to the user for confirmation in the card. Returns validation errors and unresolved disputes.",
      parameters: { type: "object", properties: { draftId: ID, version: VERSION }, required: ["draftId", "version"], additionalProperties: false },
      async execute(_id, input, _signal, _update, ctx) {
        const { draftId, version } = fields<{ draftId: string; version: string }>(input);
        let prior: unknown = null;
        try { prior = core().loadDraft(ctx.cwd, draftId); } catch { /* the call below reports the real error */ }
        const ready = call(() => core().planReady(ctx.cwd, draftId, version));
        // "Hands-off": the person chose, after the alignment, to leave the confirmation to the agents. The plan is
        // confirmed from the recommended answers (what the confirm view would send untouched); any failure leaves it
        // waiting for them, with the reason.
        const handsOff = (ready.draft as { autonomy?: string; revisionOf?: string }).autonomy === "hands-off" && !(ready.draft as { revisionOf?: string }).revisionOf;
        let auto: { task?: { id: string; title: string }; reason?: string } = {};
        if (handsOff && ready.errors.length === 0) {
          try {
            // A critical plan-review issue the reviewer never marked resolved is the user's call, never an automatic ruling.
            const open = (ready.disputes as Array<{ id: string; severity: string }>).filter((item) => item.severity === "critical");
            if (open.length) throw new Error(`方案评审还有 ${open.length} 个严重问题没有解决（${open.map((item) => item.id).join("、")}）：需要你确认或裁决`);
            const { plan } = core().loadPlan(ctx.cwd, draftId) as { plan: { specs: Array<{ id: string; door: string }> } };
            const task = core().confirmDraft(ctx.cwd, draftId, ready.draft.version, { ...autoConfirmChoices(plan, ready.disputes as never), ...lockedTarget(ctx.cwd) });
            auto = { task };
          } catch (error) { auto = { reason: error instanceof Error ? error.message : String(error) }; }
        }
        // A confirmation that needs the person pushes a notification; one the agents already made does not.
        if (!auto.task) notifyDraftChange(prior as never, (ready as { draft?: unknown }).draft as never, { cwd: ctx.cwd });
        return response({ ...ready,
          ...(auto.task ? { autoConfirmed: { taskId: auto.task.id, message: `无人介入：方案已按你的预授权自动确认，任务 ${auto.task.id} 已创建。现在直接开始实施：dev_task_status {taskId} 读取状态，按提示和 dev_task_guide 继续，不用再等用户。` } } : {}),
          ...(auto.reason ? { autoConfirmFailed: `无人介入：自动确认失败，方案仍在等用户确认。原因：${auto.reason}` } : {}) });
      },
    });
    pi.registerTool({ name: "dev_task_spec_update", label: "Update task spec",
      description: "Update a confirmed task's sub-spec status, steps or acceptance ticks. On pipeline tasks (with a target branch) the status moves through the dev_task_spec_* pipeline tools, and the server ticks every step and acceptance item when the spec merges (do not tick them yourself; a merged spec cannot be unticked). Acceptance items are the user's: send the existing items unchanged except `done`. When every spec is finished the task waits in review for the user to confirm completion.",
      promptGuidelines: ["任务的最终完成只能由用户在任务标签中确认；不要声称任务已完成。"],
      parameters: { type: "object", properties: { taskId: ID, version: VERSION, specId: ID,
        patch: { type: "object", properties: { status: { type: "string" }, steps: { type: "array" }, checklist: { type: "array" } }, additionalProperties: false } },
      required: ["taskId", "version", "specId", "patch"], additionalProperties: false },
      async execute(_id, input, _signal, _update, ctx) {
        const { taskId, version, specId, patch } = fields<{ taskId: string; version: string; specId: string; patch: unknown }>(input);
        let prior: unknown = null;
        try { prior = core().show(ctx.cwd, taskId); } catch { /* the call below reports the real error */ }
        const task = call(() => core().updateSpec(ctx.cwd, taskId, version, specId, patch, "agent"));
        notifyTaskChange(prior as never, task as never, { cwd: ctx.cwd });
        return response({ task });
      },
    });
    pi.registerTool({ name: "dev_task_spec_door", label: "Raise spec door",
      description: "Raise a sub-spec from a two-way to a one-way door. Only the user can lower a one-way door.",
      parameters: { type: "object", properties: { taskId: ID, version: VERSION, specId: ID, door: { type: "string", enum: ["one-way", "two-way"] } }, required: ["taskId", "version", "specId", "door"], additionalProperties: false },
      async execute(_id, input, _signal, _update, ctx) {
        const { taskId, version, specId, door } = fields<{ taskId: string; version: string; specId: string; door: string }>(input);
        return response({ task: call(() => core().setSpecDoor(ctx.cwd, taskId, version, specId, door, "agent")) });
      },
    });
    pi.registerTool({ name: "dev_task_ruling", label: "Record ruling",
      description: "Record one of your own rulings on an open task (a call you made without asking the user): the decision, why, and what it costs. Append-only; an identical ruling is not recorded twice; at most 100 per task (merge wording when full). Needs no version and does not change the task version.",
      promptGuidelines: ["裁定只记录你自己的决定；需要用户拍板的事项要问用户，不要用裁定代替。"],
      parameters: { type: "object", properties: { taskId: ID, decision: { type: "string", minLength: 1, maxLength: 300 }, reason: { type: "string", minLength: 1, maxLength: 500 },
        cost: { type: "string", minLength: 1, maxLength: 300 }, specId: ID }, required: ["taskId", "decision", "reason", "cost"], additionalProperties: false },
      async execute(_id, input, _signal, _update, ctx) {
        const { taskId, ...ruling } = fields<{ taskId: string; decision: string; reason: string; cost: string; specId?: string }>(input);
        return response(call(() => core().addRuling(ctx.cwd, taskId, ruling)));
      },
    });
    pi.registerTool({ name: "dev_task_guide", label: "Read task flow guide",
      description: `Read the detailed rules of one stage of the development-tasks flow (${GUIDE_TOPICS.join(", ")}). The <dev-task-state> note names the topic that matches the current state; read it when you enter a stage or are unsure.`,
      parameters: { type: "object", properties: { topic: { type: "string", enum: [...GUIDE_TOPICS] } }, required: ["topic"], additionalProperties: false },
      async execute(_id, input) {
        const { topic } = fields<{ topic: (typeof GUIDE_TOPICS)[number] }>(input);
        if (!GUIDE_TOPICS.includes(topic)) throw new Error(`Unknown topic; use one of ${GUIDE_TOPICS.join(", ")}`);
        return { content: [{ type: "text" as const, text: GUIDES[topic] }], details: { topic } };
      },
    });
    // The chat's current state in a few lines, as a hidden message only when it changed (or every
    // RESEND_EVERY prompts, in case compaction summarized the last one away). Read-only: it never
    // creates files, starts runtimes or settles jobs. Wake turns bypass this hook; they tell the
    // model to call dev_task_status, which carries the same text.
    // Only chats that own an open draft or task carry the 18 flow tools; everyone else keeps the three entry tools.
    const syncTools = (cwd: string, open?: boolean) => {
      try {
        const chat = sessionId();
        const wantOpen = open ?? (() => { const work = openWork(cwd, chat); return work.drafts.length + work.tasks.length > 0; })();
        const active = pi.getActiveTools();
        const next = syncedDevTaskTools(active, pi.getAllTools().map((tool) => tool.name), wantOpen);
        if (next.length !== active.length || next.some((name) => !active.includes(name))) pi.setActiveTools(next);
      } catch { /* The tool set stays as it was; the flow still works with all tools active. */ }
    };
    pi.on("session_start", (_event, ctx) => { syncTools(ctx.cwd); });
    // Mid-turn reminder to record progress (see dev-tasks-progress-nudge.ts). Counting is in memory; the
    // records are read only when a reminder is due, and only a no-pipeline task with a spec in progress gets one.
    pi.on("tool_result", (event, ctx) => {
      try {
        const chat = sessionId();
        if (event.toolName === "dev_task_spec_update") resetToolCalls(chat);
        // A pipeline step ends the run of hands-on calls.
        if (event.toolName.startsWith("dev_task_") || event.toolName.startsWith("tianforge_subagent")) { resetCoordinatorRun(chat); return; }
        const coordinator = countHandsOnCall(chat), progress = countToolCall(chat);
        if (!coordinator && !progress) return;
        const tasks = openWork(ctx.cwd, chat).tasks as Array<{ id: string; targetBranch?: string; status?: string; paused?: unknown; specs?: Array<{ id: string; status: string }> }>;
        const note = (text: string) => ({ content: [...event.content, { type: "text" as const, text: `\n\n${text}` }] });
        const pipeline = tasks.find((task) => task.targetBranch && task.status !== "completed" && !task.paused);
        if (coordinator && pipeline) return note(coordinatorNudgeText(pipeline.id));
        const working = tasks.filter((task) => !task.targetBranch && task.status === "in_progress");
        if (!progress || !working.length) return;
        return note(progressNudgeText(working.flatMap((task) => (task.specs ?? []).filter((spec) => spec.status === "in_progress"))));
      } catch { return; }
    });
    pi.on("before_agent_start", (_event, ctx) => {
      syncTools(ctx.cwd);
      const text = breadcrumbFor(ctx.cwd, sessionId());
      const sent = (globalThis.__devTaskBreadcrumbs ??= new Map()).get(sessionId());
      if (!text) { globalThis.__devTaskBreadcrumbs!.delete(sessionId()); return; }
      if (sent && sent.text === text && sent.prompts < RESEND_EVERY) { sent.prompts += 1; return; }
      globalThis.__devTaskBreadcrumbs!.set(sessionId(), { text, prompts: 1 });
      return { message: { customType: "dev-task-state", display: false, content: text } };
    });
    pi.registerTool({ name: "dev_task_finish", label: "Finish hands-off task",
      description: "Complete a task the user set to hands-off (无人介入) once everything is merged, the final review passed and summary.md is written. Refuses when the task is not hands-off: then the user confirms completion in the task tab.",
      parameters: { type: "object", properties: { taskId: ID }, required: ["taskId"], additionalProperties: false },
      async execute(_id, input, _signal, _update, ctx) {
        const { taskId } = fields<{ taskId: string }>(input);
        const task = call(() => core().show(ctx.cwd, taskId)) as { id: string; version: string; autonomy?: string; mainSession?: { id?: string }; finalReview?: unknown; status: string; targetPath?: string; targetBranch?: string };
        if (task.mainSession?.id !== sessionId()) throw new Error("这个任务属于另一个对话：只有它的主对话才能完成它。");
        if (task.autonomy !== "hands-off") throw new Error("这个任务没有设为无人介入：完成由用户在任务标签中确认，不要声称任务已完成。");
        // A pipeline task's closing summary is part of the work: it must exist before the task can complete.
        if (task.finalReview && !core().summaryWritten(ctx.cwd, taskId)) throw new Error("先写好 summary.md（最终行为、关键决定、代码入口、验证证据、遗留限制、裁定清单），再完成任务");
        const done = call(() => core().completeTask(ctx.cwd, taskId, task.version, { targetHead: () => targetHead(task), detail: "无人介入：按你的预授权自动确认任务完成" }));
        try { notifyTaskChange(task as never, done as never, { cwd: ctx.cwd }); } catch { /* A notification never undoes the completion. */ }
        // The merge refs kept for a whole-task revert are not needed once the task is completed.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        try { if (task.targetPath) (require("@/server/dev-tasks/gitops.cjs") as { deleteHiddenRefs(cwd: string, taskId: string): string[] }).deleteHiddenRefs(task.targetPath, task.id); } catch { /* Left for the next clean-up. */ }
        return response({ task: { id: done.id, title: done.title, status: done.status }, message: "任务已按用户的无人介入授权完成。向用户简要汇报结果即可。" });
      },
    });
    registerPipelineTools(pi, deps, pipeline);
  } };
}

declare global { var __devTaskBreadcrumbs: Map<string, { text: string; prompts: number }> | undefined }
const RESEND_EVERY = 10;
/** This chat's open drafts and v2 tasks (read-only: never creates files). Empty on any read failure. */
export function openWork(cwd: string, chatId: string): { drafts: unknown[]; tasks: unknown[] } {
  try {
    const listed = core().list(cwd) as { tasks?: Array<{ schemaVersion?: number; legacy?: boolean; status?: string; mainSession?: { id?: string } }>; drafts?: Array<{ state?: string; mainSession?: { id?: string } }> };
    const own = <T extends { mainSession?: { id?: string } }>(items: T[] | undefined) => (items ?? []).filter((item) => item.mainSession?.id === chatId);
    return {
      drafts: own(listed.drafts).filter((draft) => OPEN_DRAFT_STATES.includes(draft.state ?? "")),
      tasks: own(listed.tasks).filter((task) => task.schemaVersion === 2 && !task.legacy && !ENDED_TASK_STATUSES.includes(task.status ?? "")),
    };
  } catch { return { drafts: [], tasks: [] }; }
}
const OPEN_DRAFT_STATES = ["aligning", "planning", "reviewing", "awaiting_confirmation"];
const ENDED_TASK_STATUSES = ["completed", "cancelled", "reverted"];

/** The breadcrumb for the open drafts/tasks this chat owns; null when none or when the records cannot be read. */
export function breadcrumbFor(cwd: string, chatId: string): string | null {
  const { drafts, tasks } = openWork(cwd, chatId);
  try { return stageBreadcrumb({ drafts: drafts as never, tasks: tasks as never, next: (task, spec) => nextStep(task as never, spec as never) }); }
  catch { return null; }
}

/** A task under revision ("改需求"): its open revision draft with plan and review, read with the task. */
function withRevision<T extends { task: unknown }>(cwd: string, status: T): T & { revision?: { draft: Draft; plan: unknown } } {
  const paused = (status.task as { paused?: { reason?: string; draftId?: string } | null }).paused;
  if (paused?.reason !== "revision" || !paused.draftId) return status;
  // A draft that is gone (cleanup failed) is simply not shown; the task reports its pause either way.
  try { return { ...status, revision: { draft: core().loadDraft(cwd, paused.draftId), plan: core().loadPlan(cwd, paused.draftId) } }; }
  catch { return status; }
}

function mainModel(ctx: ExtensionContext): RoleModel | null {
  if (!ctx.model) return null;
  return { provider: ctx.model.provider, model: ctx.model.id, thinkingLevel: ctx.thinkingLevel ?? "medium" };
}
