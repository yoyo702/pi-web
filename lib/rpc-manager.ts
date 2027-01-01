import { createAgentSessionFromServices, createAgentSessionServices, getAgentDir, initTheme, SessionManager } from "@earendil-works/pi-coding-agent";
import { noteSessionHere } from "./sessions-here";
import { writeUnflushedSession } from "./session-write";
import { forkCurrentSession } from "./session-fork";
import { inheritForkSessionGroup } from "./session-group-session";
import { modelsConfigRevision, normalizeConfiguredModelCompat } from "./models-config-file";
import { KeybindingsManager as TuiKeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { randomUUID } from "crypto";
import { existsSync, statSync, writeFileSync } from "fs";
import { validateAgentImages } from "./image-attachments";
import { invalidateModelsCache } from "./models-cache";
import { cacheSessionPath, invalidateSessionListCache, readSessionHeader, resolveSessionPath } from "./session-reader";
import { badRequest, conflict, notFound, HttpError } from "./http-error";
import type { SlashCommandInfo, Theme } from "@earendil-works/pi-coding-agent";
import type { AgentSessionLike, ExtensionUiContextLike, ToolInfo } from "./pi-types";
import type { ExtensionUiRequest, ExtensionUiResponse, ExtensionWidgetItem } from "./types";
import { createHeadlessCustomUiTui, DEFAULT_CUSTOM_UI_COLUMNS } from "./custom-ui-terminal";
import { terminalTools } from "./agents/terminal-tools";
import { projectBackgroundSessionEvent } from "./background-session-event";
import { createBashWatchdogExtension } from "./bash-watchdog";
import { createQuestionIntegrityExtension } from "./question-integrity";
import { createEmptySystemPromptExtension } from "./empty-system-prompt";
import { isModelContextOnlyMessageEvent } from "./model-context-messages";
import { readActiveToolCommand, readActiveToolOutput } from "./tool-progress";
import { piSubAgentModels, piSubAgentModelUpdate, type SubAgentModelRow } from "./sub-agent-model";
import { createPlainTextTheme } from "./plain-text-theme";
import { getResourceConfigFingerprint } from "./resource-config-fingerprint";
import { piRunOutcome, piSessionTitle } from "./pi-notification";
import { resolveProject } from "./worktree";
import { createContextRecovery, createContextRecoveryExtension, readLiveContextUsage } from "./context-recovery";
import { isContextOverflow } from "@earendil-works/pi-ai";
import { createContextRecoveryBackup } from "./context-recovery-backup";
import { recoveryCheckpointPath } from "./context-recovery-checkpoint";
import { readRecoveryStatus, saveRecoveryStatus } from "./context-recovery-status-store";
import { createRequestDiagnostics } from "./request-diagnostics";
import { installTrackedWrite, installWriteScope } from "./tracked-write";
import { createUsageRecordingExtension } from "./usage-recording";
import { createSubAgentConfigExtension } from "./sub-agent-config";
import { createPiSubagentExtension, createPiSubagentRuntime } from "./pi-subagent-extension";
import { createDevTasksExtension } from "./dev-tasks-extension";
import { isGatedDevTaskTool } from "./dev-tasks-tools";
import { noteWakeUserAction } from "./dev-tasks-wake";
import { botDoneMuted, botRunNotice, noteBotUserAction } from "./bots";
import { installWorkerRelay, RELAY_PROVIDER } from "./bot-model-client";
import { sessionSkills, type WorkOwner } from "./bot-session-skills";
import { botIdOfCwd, botWorkspace, getBot, isWorkspaceWorker, sessionIndex } from "./bot-store";
import { createBotExtension } from "./bot-extension";
import { installRuntimeCalls } from "./pi-runtime-calls";
import type { PiSubagentRuntime } from "./pi-subagent-runtime";
import { beginOperation, traceOperation } from "./memory-attribution";
import { installAccountModelDiscovery, refreshAccountModelDiscovery } from "./account-model-discovery";

type NotificationLog = {
  list?: () => Array<{ id: string; kind: string; targetId: string; replyPending?: boolean }>;
  resolveReplies?: (target: { kind: string; targetId: string }) => number;
  add(entry: { kind: "pi"; event: "completed" | "failed"; targetId: string; cwd: string; projectRoot?: string; title: string; path?: string; detail?: string; replyPending?: boolean }): unknown;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const notifications = require("../server/notifications.cjs") as NotificationLog;
/** Marks a dev-task auto-advance prompt (lib/dev-tasks-wake.ts uses the same Symbol.for key). */
export const DEV_TASK_WAKE = Symbol.for("pi-web.dev-task-wake");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const memoryPressure = require("../server/memory-pressure.cjs") as {
  prepareForWork?(): Promise<{ allowed: boolean; snapshot: { heapUsedMB: number; heapLimitMB: number; gcAvailable?: boolean } }>;
  memorySnapshot(): { heapUsedMB: number; heapLimitMB: number; gcAvailable?: boolean };
};

async function assertMemoryCapacity(): Promise<void> {
  // The custom server's CJS module can predate a Next dev hot reload. Avoid
  // retaining its old 85% gate or failing with a missing-method TypeError.
  const result = memoryPressure.prepareForWork ? await memoryPressure.prepareForWork()
    : (() => {
      const snapshot = memoryPressure.memorySnapshot();
      return { allowed: snapshot.heapUsedMB < snapshot.heapLimitMB * 0.90, snapshot };
    })();
  if (!result.allowed) {
    throw new HttpError(503, `Server memory pressure: ${result.snapshot.heapUsedMB} / ${result.snapshot.heapLimitMB} MiB heap. New work is temporarily paused; running tasks and pending questions are preserved.${result.snapshot.gcAvailable === false ? " Restart the server with --expose-gc to enable recovery." : ""}`, { code: "server_memory_pressure", memory: { ...result.snapshot, acceptingNewWork: false, sampledAt: Date.now() } });
  }
}

const MEMORY_HEAVY_COMMANDS = new Set(["prompt", "steer", "follow_up", "bash", "fork", "fork_current", "navigate_tree", "compact", "recover_context", "reload"]);
const READ_ONLY_COMMANDS = new Set(["get_state", "get_tools", "get_commands", "get_session_stats", "get_last_assistant_text"]);

// ============================================================================
// Types
// ============================================================================

export interface AgentEvent {
  type: string;
  [key: string]: unknown;
}

type EventListener = (event: AgentEvent) => void;

type PendingUiResponse = {
  resolve: (response: ExtensionUiResponse) => void;
  cancel: () => void;
};

type CustomUiComponent = {
  render: (width: number) => string[];
  handleInput?: (data: string) => void;
  dispose?: () => void;
  invalidate?: () => void;
};

type ActiveCustomUi = {
  component: CustomUiComponent;
  width: number;
  resolve: (value: unknown) => void;
  settled: boolean;
};

type ExtensionUiRequestBody = Record<string, unknown> & {
  method: ExtensionUiRequest["method"];
  timeout?: number;
  expiresAt?: number;
};

type ExtensionCommandContextActionsLike = {
  waitForIdle: () => Promise<void>;
  newSession: () => Promise<{ cancelled: boolean }>;
  fork: () => Promise<{ cancelled: boolean }>;
  navigateTree: (targetId: string, options?: { summarize?: boolean }) => Promise<{ cancelled: boolean }>;
  switchSession: () => Promise<{ cancelled: boolean }>;
  reload: () => Promise<void>;
};

type ExtensionBindingOptions = {
  forceEmptySystemPrompt?: boolean;
};

type ActiveToolState = {
  subAgents?: SubAgentModelRow[];
  id: string;
  name: string;
  startedAt: number;
  timeoutSeconds?: number;
  command?: string;
  output?: string;
  updatedAt?: number;
};

const CODING_TOOL_NAMES = ["read", "bash", "edit", "write", "grep", "find", "ls"];
const SESSION_SHUTDOWN_TIMEOUT_MS = 5_000;

const PLAIN_TEXT_THEME: Theme = createPlainTextTheme();
const CUSTOM_UI_KEYBINDINGS = new TuiKeybindingsManager(TUI_KEYBINDINGS);

function withExtensionTools(session: AgentSessionLike, toolNames: string[]): string[] {
  if (toolNames.length === 0) return [];

  const codingToolNames = new Set(CODING_TOOL_NAMES);
  const extensionToolNames = session
    .getAllTools()
    .map((t) => t.name)
    // The dev-task flow's tools beyond its three entry tools join per chat once it owns a draft/task (dev-tasks-extension.ts).
    .filter((name) => !codingToolNames.has(name) && !isGatedDevTaskTool(name));

  return [...new Set([...toolNames, ...extensionToolNames])];
}

// ============================================================================
// AgentSessionWrapper
// Wraps AgentSession with the same interface the rest of the app expects
// ============================================================================


export class AgentSessionWrapper {
  // Available on the web process mirror. The full SDK instance never crosses IPC.
  declare readonly isolated?: boolean;
  declare readonly sync?: () => Promise<void>;
  declare readonly usage?: (leaf: string | null) => Promise<ReturnType<typeof readLiveContextUsage>>;
  declare readonly title?: () => ReturnType<typeof import("./session-title").generateSessionTitle>;
  declare readonly jobResult?: (id: string) => Promise<unknown>;
  /** Keeps its edit tools inside a folder. */
  async confine(root: string): Promise<void> { installWriteScope(this.inner, root); }
  modelConfigRevision = modelsConfigRevision();
  private listeners: EventListener[] = [];
  private pendingUiResponses = new Map<string, PendingUiResponse>();
  private pendingUiRequests = new Map<string, AgentEvent>();
  private activeCustomUis = new Map<string, ActiveCustomUi>();
  private extensionStatuses = new Map<string, string>();
  private extensionWidgets = new Map<string, ExtensionWidgetItem>();
  private activeToolCalls = new Map<string, ActiveToolState>();
  private promptRunning = false;
  private extensionsBound = false;
  private extensionBindingPromise: Promise<void> | null = null;
  private extensionBindingError: unknown = null;
  private forceEmptySystemPrompt = false;
  private unsubscribe: (() => void) | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyListeners = new Set<() => void>();
  private _alive = true;
  /** The run's latest agent_end, recorded as a notification on agent_settled. */
  private lastRunEnd: AgentEvent | null = null;
  // Last session-file mtime this wrapper is known to be in sync with. Used to
  // detect edits made by another process (e.g. the terminal `pi`) to the same
  // session file, so we can reload before appending and avoid branching off a
  // stale in-memory tip. Captured after our own writes so they don't count as
  // external edits.
  private lastKnownMtimeMs = 0;
  private resourceConfigFingerprint: string;
  get skillReport() { return this.botSkillReport?.(); }
  botSkillReport?: () => { botId: string; role: string; fingerprint: string; state: string } | null;
  private resourceReloadPromise: Promise<void> | null = null;
  private destroyPromise: Promise<void> | null = null;
  private contextRecovery: ReturnType<typeof createContextRecovery>;
  private requestDiagnostics: ReturnType<typeof createRequestDiagnostics>;
  private deferredContextFailure: AgentEvent[] = [];
  private contextOperation = false;
  private contextRecoveryBackup: string | undefined;
  private activeCommands = 0;
  private lastWorkAt = Date.now();
  private promptSequence = 0;
  /** Dev-task wake prompts accepted and not yet settled: user prompts racing one are queued behind it. */
  private wakePrompts = 0;
  /**
   * The next run is started by a dev-task wake and no user prompt joined it: moved into runByWake at
   * the run's first agent_start. Any user prompt, steer or follow-up clears it.
   */
  private wakeRun = false;
  /**
   * The open (started, not yet settled) run was started by a wake and no user prompt joined it: its
   * plain "completed" notice is skipped (failures and reply hints stay). Captured at the run's first
   * agent_start (retries and continuations keep it), so a wake that becomes the owner after
   * agent_end but before agent_settled cannot silence the user's run. Reset when the run settles.
   */
  private runByWake = false;
  /** An agent_start was seen and its agent_settled not yet. */
  private runOpen = false;
  private queueAccepted?: () => void;
  private resumeClaim?: (accepted: boolean) => void;
  private runStartedAt = 0;
  private stopToken = "";
  private editFiles = new Set<string>();
  private lastRunEventAt = 0;

  progressProjectRoot?: string;
  taskProgress() {
    if (!this.runOpen) return;
    const tool = Array.from(this.activeToolCalls.values()).at(-1);
    return { stopToken: this.stopToken, cwd: this.inner.sessionManager.getCwd(), projectRoot: this.progressProjectRoot, startedAt: this.runStartedAt, updatedAt: this.lastRunEventAt,
      activity: tool ? "Using " + tool.name.slice(0, 64) : "Generating response" };
  }

  /** The sequence of a wake that started the current run, until its user message is marked. */
  private wakeMark: number | undefined;
  private memoryPressureReleased = false;

  get releasedForMemoryPressure(): boolean { return this.memoryPressureReleased; }

  constructor(public readonly inner: AgentSessionLike, public readonly subagents?: PiSubagentRuntime,
    private readonly pendingSkillChange?: () => Promise<(() => void) | undefined>) {
    this.requestDiagnostics = createRequestDiagnostics(inner, getAgentDir());
    this.resourceConfigFingerprint = getResourceConfigFingerprint(inner.sessionManager.getCwd(), getAgentDir());
    this.contextRecovery = createContextRecovery(inner, { onProgress: (progress) => {
      try { saveRecoveryStatus(getAgentDir(), inner.sessionId, progress); }
      catch { console.warn("[context-recovery] Could not persist terminal recovery status", { sessionId: inner.sessionId, status: progress.status }); }
      this.emit({ type: "context_recovery", progress, isCompacting: progress.status === "running" || this.contextOperation || !!inner.isCompacting });
      notifyRunningChange();
    }, checkpointPath: recoveryCheckpointPath(getAgentDir(), inner.sessionId) });
  }

  get contextRecoveryVersion(): number { return 16; }
  get requestDiagnosticsVersion(): number { return 1; }
  get sessionGroupsVersion(): number { return 1; }
  get turnChangesVersion(): number { return 3; }
  get usageRecordingVersion(): number { return 2; }
  get contextMeterVersion(): number { return 2; }
  get devTasksVersion(): number { return 14; }
  get botsVersion(): number { return 7; }

  get sessionId(): string {
    return this.inner.sessionId;
  }

  get sessionFile(): string {
    return this.inner.sessionFile ?? "";
  }

  isAlive(): boolean {
    return this._alive;
  }

  isRunning(): boolean {
    return this._alive && (this.contextOperation || this.promptRunning || this.inner.isStreaming || this.inner.isCompacting || this.inner.isBashRunning || !!this.subagents?.hasActive());
  }

  /**
   * For dev-task auto-advance wakes: "streaming" while a model turn runs (a follow_up queues behind
   * it), "busy" while running otherwise (prompt preparation, context recovery, compaction, a user
   * shell command), "idle" when a prompt may start (sub-agents running alone do not block it).
   */
  wakeState(): "idle" | "streaming" | "busy" {
    if (!this._alive) return "busy";
    if (this.inner.isStreaming) return "streaming";
    if (this.contextOperation || this.promptRunning || this.inner.isCompacting || this.inner.isBashRunning) return "busy";
    return "idle";
  }

  publishSubagents(): void {
    if (!this._alive) return;
    this.emit({ type: "subagents_changed", agents: this.subagents?.list() ?? [] });
    notifyRunningChange();
  }

  /** Release only quiescent SDK history, never accepted work or unanswered UI. */
  tryReleaseForMemoryPressure(now = Date.now(), idleForMs = 60_000): boolean {
    if (!this._alive || this.isRunning() || this.activeCommands > 0
      || now - this.lastWorkAt < idleForMs || this.pendingUiRequests.size > 0
      || this.pendingUiResponses.size > 0 || this.activeCustomUis.size > 0
      || this.activeToolCalls.size > 0 || this.inner.pendingMessageCount > 0
      || this.resourceReloadPromise || globalThis.__piModelCompatSyncLocks?.has(this)
      || (this.extensionBindingPromise && !this.extensionsBound && !this.extensionBindingError)) return false;
    this.memoryPressureReleased = true;
    void this.destroy().catch((error) => console.error("[rpc-manager] memory-pressure cleanup failed", error));
    return true;
  }

  start(): void {
    installTrackedWrite(this.inner, this.inner.sessionManager.getCwd());
    this.requestDiagnostics.install();
    this.unsubscribe = this.inner.subscribe((event: AgentEvent) => {
      this.requestDiagnostics.observe(event);
      this.lastWorkAt = Date.now();
      this.resetIdleTimer();
      this.contextRecovery.observeCompaction(event);
      const message = event.message as { role?: string; stopReason?: string; errorMessage?: string } | undefined;
      // The first user message of a run a wake started is the wake's, even when an input extension
      // rewrote its text: marked with a symbol key, which JSON (SSE) never serializes.
      if (event.type === "message_end" && message?.role === "user" && this.wakeMark !== undefined) {
        (event as unknown as Record<PropertyKey, unknown>)[DEV_TASK_WAKE] = this.wakeMark;
        this.wakeMark = undefined;
      }
      const recoverableOverflow = this.inner.autoCompactionEnabled && message?.role === "assistant" && message.stopReason === "error" && isContextOverflow(message as Parameters<typeof isContextOverflow>[0]);
      if (recoverableOverflow && (event.type === "message_start" || event.type === "message_update" || event.type === "message_end")) {
        this.deferredContextFailure.push(event);
        return;
      }
      if (event.type === "agent_start") {
        this.queueAccepted?.();
        this.queueAccepted = undefined;
        this.resumeClaim?.(true);
        this.resumeClaim = undefined;
        this.deferredContextFailure = [];
        if (!this.runOpen) { this.editFiles.clear(); this.stopToken = randomUUID(); this.runStartedAt = Date.now(); this.runOpen = true; this.runByWake = this.wakeRun; this.wakeRun = false; }
      }
      if (this.runOpen) this.lastRunEventAt = Date.now();
      if (event.type === "tool_execution_start") {
        const id = typeof event.toolCallId === "string" ? event.toolCallId : "";
        if (id) {
          const args = event.args && typeof event.args === "object"
            ? event.args as { command?: unknown; timeout?: unknown; path?: unknown }
            : undefined;
          const name = typeof event.toolName === "string" ? event.toolName : "tool";
          if ((name === "edit" || name === "write") && typeof args?.path === "string" && this.editFiles.size < 12) this.editFiles.add(args.path);
          const command = readActiveToolCommand(name, args);
          const subAgents = piSubAgentModels(name, args);
          this.activeToolCalls.set(id, {
            id,
            name,
            startedAt: Date.now(),
            ...(typeof args?.timeout === "number" ? { timeoutSeconds: args.timeout } : {}),
            ...(command ? { command } : {}),
            ...(subAgents.length ? { subAgents } : {}),
          });
        }
      } else if (event.type === "tool_execution_update") {
        const id = typeof event.toolCallId === "string" ? event.toolCallId : "";
        const active = this.activeToolCalls.get(id);
        const output = readActiveToolOutput(event.partialResult);
        const subAgents = active ? piSubAgentModelUpdate(active.name, event.partialResult) : undefined;
        if (active && (output !== undefined || subAgents)) {
          this.activeToolCalls.set(id, { ...active, ...(output !== undefined ? { output } : {}), ...(subAgents ? { subAgents } : {}), updatedAt: Date.now() });
        }
      } else if (event.type === "tool_execution_end") {
        if (typeof event.toolCallId === "string") this.activeToolCalls.delete(event.toolCallId);
      }
      if (event.type === "agent_end") {
        this.promptRunning = false;
        this.activeToolCalls.clear();
        invalidateSessionListCache();
        this.captureFileMtime();
        // Pi may still retry the run or compact and continue; the notification waits for agent_settled.
        this.lastRunEnd = event;
      }
      if (event.type === "agent_settled") {
        if (this.lastRunEnd) {
          for (const pending of this.deferredContextFailure) this.emit(pending);
          this.deferredContextFailure = [];
          this.recordRunNotification(this.lastRunEnd, this.runByWake);
          this.lastRunEnd = null;
        }
        this.runOpen = false;
        this.runByWake = false;
      }
      // System prompt/tool messages are model context only; forwarding them
      // made the client append one between its optimistic user bubble and the
      // delivered prompt, duplicating the prompt.
      if (event.type === "agent_end" && this.deferredContextFailure.length) this.deferredContextFailure.push(event);
      else if (!isModelContextOnlyMessageEvent(event)) this.emit(event);
      // Streaming / compaction / tool events flow through here; re-broadcast
      // the running-status snapshot so the sidebar can update live.
      notifyRunningChange();
    });
    this.resetIdleTimer();
    this.captureFileMtime();
    notifyRunningChange();
  }

  // A finished or failed run goes to the shared activity notifications; an aborted one does not.
  // Called once the run settles, with its last agent_end: an error Pi retried,
  // or a context overflow it compacted and continued from, is not reported.
  // A run a dev-task wake started (no user prompt joined it) records no plain "completed" notice:
  // auto-advance turns would otherwise notify and push on every step. Failures and reply hints stay.
  private recordRunNotification(event: AgentEvent, wakeRun = false): void {
    const promptSequence = this.promptSequence;
    const record = async () => {
      const outcome = piRunOutcome(event.messages);
      if (!outcome) return;
      const manager = this.inner.sessionManager;
      const cwd = manager.getCwd();
      if (wakeRun && outcome.event === "completed") {
        // A Bot's work session answers its Bot, even when it ends in a question; the Bot's own last word counts.
        const notice = botRunNotice(this.sessionId, cwd, this.runStartedAt);
        if (notice === "skip" || (notice === null && !outcome.replyPending)) return;
      } else if (outcome.event === "completed" && !outcome.replyPending && botDoneMuted(cwd)) return;
      const entry = {
        kind: "pi" as const,
        ...outcome,
        ...(this.runStartedAt && { elapsedMs: Date.now() - this.runStartedAt }),
        editFiles: [...this.editFiles],
        targetId: this.sessionId,
        cwd,
        title: piSessionTitle(manager.getSessionName(), manager.getEntries()),
        ...(this.inner.sessionFile ? { path: this.inner.sessionFile } : {}),
      };
      // A worktree session belongs to the workspace of its main checkout.
      const projectRoot = await resolveProject(cwd).then((project) => project.projectRoot, () => cwd);
      if (this.promptSequence !== promptSequence) return;
      notifications.add({ ...entry, projectRoot });
    };
    record().catch((error) => console.warn("[pi-web] Unable to record a Pi notification:", error));
  }

  /** The user's Stop, or a message of theirs, for the dispatchers that wake this chat. */
  private noteUserAction(kind: "abort" | "prompt"): void {
    noteWakeUserAction(this.sessionId, kind);
    noteBotUserAction(this.sessionId, this.inner.sessionManager.getCwd(), kind);
  }

  // Record the current on-disk mtime as "ours", so subsequent external edits
  // stand out. Best-effort: a missing/unreadable file simply leaves it at 0.
  private captureFileMtime(): void {
    try {
      const f = this.inner.sessionFile;
      if (f) this.lastKnownMtimeMs = statSync(f).mtimeMs;
    } catch {
      // ignore — treated as "unknown", never blocks a prompt.
    }
  }

  // If the session file was modified by another process since our last write,
  // reload from disk so a new prompt appends to the real tip instead of
  // forking off a stale in-memory branch (which makes external messages look
  // "lost" in the linear view). Only meaningful when idle.
  private async reloadIfChangedExternally(): Promise<void> {
    const f = this.inner.sessionFile;
    if (!f) return;
    let onDiskMtimeMs = 0;
    try {
      onDiskMtimeMs = statSync(f).mtimeMs;
    } catch {
      return;
    }
    if (this.lastKnownMtimeMs === 0) {
      this.lastKnownMtimeMs = onDiskMtimeMs;
      return;
    }
    // Our own trailing writes can nudge mtime by a few ms; require a clear gap
    // so we only reload for genuine external edits. Missing a reload branches
    // the tree, so bias toward reloading with a small threshold.
    if (onDiskMtimeMs - this.lastKnownMtimeMs > 500) {
      if (this.subagents?.hasActive()) throw conflict("The session changed externally; finish or stop its sub-agents before reloading");
      await this.performReload();
    }
  }

  private async performReload(): Promise<void> {
    return traceOperation("resources.reload", () => this.performReloadUntracked());
  }

  private async performReloadUntracked(): Promise<void> {
    await this.waitForExtensionsBound();
    if (!this._alive) throw conflict("Session is closing; reopen it before sending a command");
    this.extensionStatuses.clear();
    this.extensionWidgets.clear();
    await this.inner.reload();
    installTrackedWrite(this.inner, this.inner.sessionManager.getCwd());
    if (typeof this.inner.bindExtensions !== "function") {
      this.inner.extensionRunner.setUIContext?.(this.createExtensionUiContext(), "rpc");
    }
    this.captureFileMtime();
    this.resourceConfigFingerprint = getResourceConfigFingerprint(this.inner.sessionManager.getCwd(), getAgentDir());
  }

  private async reloadResourcesIfChanged(): Promise<void> {
    if (this.resourceReloadPromise) return this.resourceReloadPromise;
    if (this.isRunning()) return;

    const nextFingerprint = getResourceConfigFingerprint(this.inner.sessionManager.getCwd(), getAgentDir());
    if (!this.pendingSkillChange && nextFingerprint === this.resourceConfigFingerprint) return;

    this.resourceReloadPromise = (async () => {
      const apply = await this.pendingSkillChange?.();
      if (!apply && nextFingerprint === this.resourceConfigFingerprint) return;
      await assertMemoryCapacity();
      apply?.();
      // A failed reload must be retried before the next prompt.
      this.resourceConfigFingerprint = "";
      await this.performReload();
    })().finally(() => {
      this.resourceReloadPromise = null;
    });
    return this.resourceReloadPromise;
  }

  setForceEmptySystemPrompt(force: boolean): void {
    this.forceEmptySystemPrompt = force;
  }

  beginExtensionBinding(options: ExtensionBindingOptions = {}): void {
    void this.ensureExtensionsBound(options).catch((err) => {
      console.error("[pi-web] failed to dispatch session_start to extensions:", err instanceof Error ? err.message : err);
    });
  }

  async waitUntilReady(): Promise<void> {
    await this.waitForExtensionsBound();
  }

  private ensureExtensionsBound(options: ExtensionBindingOptions = {}): Promise<void> {
    if (options.forceEmptySystemPrompt) this.forceEmptySystemPrompt = true;
    if (this.extensionsBound) {
      return Promise.resolve();
    }
    if (this.extensionBindingPromise) return this.extensionBindingPromise;

    this.extensionBindingError = null;
    this.extensionBindingPromise = (async () => {
      if (!this._alive) return;
      const uiContext = this.createExtensionUiContext();
      if (typeof this.inner.bindExtensions === "function") {
        const bindExtensions = this.inner.bindExtensions as (bindings: {
          uiContext?: ExtensionUiContextLike;
          mode?: "rpc";
          commandContextActions?: ExtensionCommandContextActionsLike;
          shutdownHandler?: () => void;
          onError?: (error: { extensionPath: string; event: string; error: string }) => void;
        }) => Promise<void>;
        await bindExtensions.call(this.inner, {
          uiContext,
          mode: "rpc",
          commandContextActions: this.createExtensionCommandContextActions(),
          shutdownHandler: () => this.emit({
            type: "extension_ui_request",
            id: randomUUID(),
            method: "notify",
            notifyType: "warning",
            message: "Extension requested shutdown, but shutdown is not supported in TianForge pi.",
          } as ExtensionUiRequest as AgentEvent),
          onError: (error) => this.emit({
            type: "extension_error",
            extensionPath: error.extensionPath,
            event: error.event,
            error: error.error,
          }),
        });
      } else {
        this.inner.extensionRunner.setUIContext?.(uiContext, "rpc");
      }
      this.extensionsBound = true;
      installTrackedWrite(this.inner, this.inner.sessionManager.getCwd());
      this.requestDiagnostics.install();
      this.contextRecovery.install();
      console.log(`[pi-web] session_start dispatched to extensions for session ${this.inner.sessionId}`);
    })().catch((err) => {
      this.extensionBindingError = err;
      throw err;
    });

    return this.extensionBindingPromise;
  }

  private async waitForExtensionsBound(): Promise<void> {
    try {
      if (this.extensionBindingPromise) await this.extensionBindingPromise;
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }
    if (this.extensionBindingError) {
      throw this.extensionBindingError instanceof Error
        ? this.extensionBindingError
        : new Error(String(this.extensionBindingError));
    }
  }

  private shouldWaitForExtensions(type: string): boolean {
    return type === "prompt" || type === "steer" || type === "follow_up" || type === "get_commands" || type === "compact" || type === "recover_context";
  }

  private async withContextOperation<T>(operation: () => Promise<T>): Promise<T> {
    if (this.contextOperation) throw conflict("Context recovery is already running; wait for it to finish");
    this.contextOperation = true;
    notifyRunningChange();
    try { return await operation(); }
    finally {
      this.contextOperation = false;
      this.captureFileMtime();
      const progress = this.contextRecovery.getStatus();
      if (progress) this.emit({ type: "context_recovery", progress, isCompacting: !!this.inner.isCompacting });
      notifyRunningChange();
    }
  }

  private async withFinalRunningNotification<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } finally {
      notifyRunningChange();
    }
  }

  /** Read live by the empty-system-prompt extension on every agent run. */
  get forcesEmptySystemPrompt(): boolean {
    return this.forceEmptySystemPrompt;
  }

  get resourcesChanged(): boolean {
    return this.resourceConfigFingerprint !== getResourceConfigFingerprint(this.inner.sessionManager.getCwd(), getAgentDir());
  }

  private emit(event: AgentEvent): void {
    for (const l of [...this.listeners]) l(event);
    notifyRpcSessionEvent(this.sessionId, event);
  }

  private resetIdleTimer(): void {
    if (!this._alive) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.isRunning()) {
        this.resetIdleTimer();
        return;
      }
      this.destroy();
    }, 10 * 60 * 1000);
  }

  private persistBashOnlySession(): void {
    const manager = this.inner.sessionManager;
    const sessionFile = manager.getSessionFile();
    if (!sessionFile || existsSync(sessionFile)) return;

    const header = manager.getHeader();
    if (!header) return;

    const content = [header, ...manager.getEntries()]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n";
    writeFileSync(sessionFile, content, { encoding: "utf8", flag: "wx" });

    // Pi normally delays the first flush until an assistant message exists.
    // A leading shell command has no assistant message, so mark this SDK
    // manager as flushed after writing its own generated entries.
    (manager as unknown as { flushed: boolean }).flushed = true;
    cacheSessionPath(this.inner.sessionId, sessionFile);
  }

  onEvent(listener: EventListener): () => void {
    this.listeners.push(listener);
    for (const event of this.pendingUiRequests.values()) listener(event);
    return () => {
      const i = this.listeners.indexOf(listener);
      if (i !== -1) this.listeners.splice(i, 1);
    };
  }

  getPendingUiRequests(): AgentEvent[] {
    return Array.from(this.pendingUiRequests.values());
  }

  /**
   * Run `cb` once this wrapper is destroyed (immediately if it already is).
   * Returns an unsubscribe function.
   */
  onDestroy(cb: () => void): () => void {
    if (!this._alive) {
      cb();
      return () => {};
    }
    this.destroyListeners.add(cb);
    return () => { this.destroyListeners.delete(cb); };
  }

  async send(command: Record<string, unknown>): Promise<unknown> {
    const type = command.type as string;
    const finishMemoryOperation = MEMORY_HEAVY_COMMANDS.has(type) ? beginOperation(`command.${type}`) : () => {};
    this.activeCommands += 1;
    let admitted = false;
    let failed = true;
    try {
      // Own the wrapper before awaiting reclamation, or the pressure monitor
      // could dispose the very session this command is about to use.
      if (MEMORY_HEAVY_COMMANDS.has(type)) await assertMemoryCapacity();
      admitted = true;
      if (!READ_ONLY_COMMANDS.has(type)) this.lastWorkAt = Date.now();
      const result = await this.sendCommand(command);
      failed = false;
      return result;
    }
    finally {
      this.activeCommands -= 1;
      if (admitted && !READ_ONLY_COMMANDS.has(type)) this.lastWorkAt = Date.now();
      finishMemoryOperation(failed);
    }
  }

  private async sendCommand(command: Record<string, unknown>): Promise<unknown> {
    if (!this._alive) throw conflict("Session is closing; reopen it before sending a command");
    this.resetIdleTimer();
    const type = command.type as string;
    if (this.shouldWaitForExtensions(type)) await this.waitForExtensionsBound();
    if (type === "get_commands" || type === "prompt") {
      await this.reloadResourcesIfChanged();
      installTrackedWrite(this.inner, this.inner.sessionManager.getCwd());
    }
    if (!this._alive) throw conflict("Session is closing; reopen it before sending a command");

    if (type === "prompt" || type === "steer" || type === "follow_up") {
      const imageError = validateAgentImages(command.images);
      if (imageError) throw badRequest(imageError);
    }
    if (this.subagents?.hasActive() && ["navigate_tree", "fork_current", "recover_context", "reload"].includes(type)) {
      throw conflict("Finish or stop the session's sub-agents before changing its branch or runtime");
    }

    switch (type) {
      case "prompt": {
        // Dev-task auto-advance wakes (lib/dev-tasks-wake.ts) mark their command with a process-local
        // symbol, which a browser request (JSON) cannot carry.
        const wake = (command as Record<PropertyKey, unknown>)[DEV_TASK_WAKE] === true;
        if (wake && this.promptRunning && !this.inner.isStreaming) throw conflict("A prompt is being prepared; the wake retries later");
        let wakeCounted = wake;
        if (wake) this.wakePrompts++;
        const releaseWake = () => { if (wakeCounted) { wakeCounted = false; this.wakePrompts--; } };
        try {
          if (this.contextOperation) throw conflict("Context recovery is running; wait for it to finish");
          if (this.inner.isBashRunning) {
            throw conflict("Cannot send a prompt while a shell command is running");
          }
          // Another process (e.g. terminal `pi`) may have appended to this same
          // session file while it sat idle here. Reload first so the new prompt
          // attaches to the real tip instead of forking off a stale branch.
          await this.reloadIfChangedExternally();
          await synchronizeModelCompat(this);
          this.requestDiagnostics.install();
          this.contextRecovery.install();
          if (!this.isRunning() && !String(command.message ?? "").startsWith("/")) {
            await this.withContextOperation(() => this.contextRecovery.prepare());
            this.captureFileMtime();
          }
          if (!this._alive) throw conflict("Session is closing; reopen it before sending a command");
          // Inside the try: a throw here must not leave the wake counted.
          installTrackedWrite(this.inner, this.inner.sessionManager.getCwd());
        } catch (error) { releaseWake(); throw error; }
        // Fire and forget — events come via subscribe
        const promptImages = command.images as Array<{ type: "image"; data: string; mimeType: string }> | undefined;
        let streamingBehavior = command.streamingBehavior as "steer" | "followUp" | undefined;
        // A user prompt racing a wake queues behind it instead of being refused as "already processing".
        if (!wake && !streamingBehavior && this.wakePrompts > 0) streamingBehavior = "followUp";
        // A queued prompt (streamingBehavior while another prompt runs) owns no run: it leaves the
        // running prompt's state and its prompt_done alone.
        // Recheck after async preparation, immediately before claiming the prompt.
        if (command.replyToNotice !== undefined && (wake || this.isRunning() ||
          !notifications.list?.().some(n => n.kind === "pi" && n.targetId === this.sessionId && n.id === command.replyToNotice && n.replyPending))) {
          releaseWake();
          throw conflict("This question is no longer pending. Refresh the inbox.");
        }
        if (command.resumeToken !== undefined) {
          const reserve = (globalThis as { __piReserveInterrupted?: (kind: string, id: string, token: unknown) => false | ((accepted: boolean) => void) }).__piReserveInterrupted;
          const claim = !wake && !streamingBehavior && !this.isRunning() && reserve?.("pi", this.sessionId, command.resumeToken);
          if (!claim) {
            releaseWake();
            throw conflict("This interrupted turn is no longer available.");
          }
          this.resumeClaim = claim;
        }
        const claim = command.resumeToken !== undefined ? this.resumeClaim : undefined;
        const settleResume = (accepted: boolean) => {
          if (claim && this.resumeClaim === claim) {
            this.resumeClaim = undefined;
            claim(accepted);
          }
        };
        // Node-owned follow-ups carry callbacks, never supplied over JSON.
        const accepted = typeof command.queueAccepted === "function" ? command.queueAccepted as () => void : undefined;
        if (accepted) {
          if (this.isRunning() || streamingBehavior || this.queueAccepted) throw conflict("The conversation is busy");
          this.queueAccepted = accepted;
        }
        const owner = !streamingBehavior || (!this.promptRunning && !this.inner.isStreaming);
        if (owner) this.promptRunning = true;
        const promptSequence = ++this.promptSequence;
        // Any user prompt makes the run the user's; a wake that starts a run marks it (see wakeRun).
        // A user prompt queued into a running run makes that run the user's too.
        if (!wake) { this.wakeRun = false; if (!owner) this.runByWake = false; }
        else if (owner) { this.wakeRun = true; this.wakeMark = promptSequence; }
        // A wake is not the user's answer: it never clears a pending-reply reminder.
        if (!wake && !String(command.message ?? "").trimStart().startsWith("/")) notifications.resolveReplies?.({ kind: "pi", targetId: this.sessionId });
        if (!wake) this.noteUserAction("prompt");
        notifyRunningChange();
        traceOperation("session.prompt", () => this.inner.prompt(command.message as string, {
          ...(promptImages?.length ? { images: promptImages } : {}),
          ...(streamingBehavior ? { streamingBehavior } : {}),
          source: "rpc",
        })).then(() => {
          if (accepted && this.queueAccepted === accepted) { this.queueAccepted = undefined; accepted(); }
          settleResume(true);
          releaseWake();
          if (this.wakeMark === promptSequence) this.wakeMark = undefined;
          if (owner) {
            const wasPromptRunning = this.promptRunning;
            this.promptRunning = false;
            if (wasPromptRunning) this.emit({ type: "prompt_done", promptSequence });
          }
          notifyRunningChange();
        }).catch((error) => {
          releaseWake();
          if (this.wakeMark === promptSequence) this.wakeMark = undefined;
          const wasPromptRunning = owner && this.promptRunning;
          if (owner) this.promptRunning = false;
          if (accepted && this.queueAccepted === accepted) {
            this.queueAccepted = undefined;
            if (typeof command.queueRejected === "function") command.queueRejected(error);
          }
          settleResume(false);
          invalidateSessionListCache();
          if (wasPromptRunning || !owner) {
            this.emit({
              type: "prompt_error",
              errorMessage: error instanceof Error ? error.message : String(error),
              promptSequence,
            });
          }
          if (wasPromptRunning) this.emit({ type: "prompt_done", promptSequence });
          notifyRunningChange();
        });
        return wake ? { promptSequence } : null;
      }

      case "abort": {
        // Before the run settles: an in-flight dev-task wake is then consumed, not re-sent, and the
        // chat's wakes wait for the user's next prompt or card action.
        this.noteUserAction("abort");
        const wasPromptRunning = this.promptRunning;
        try {
          await this.withFinalRunningNotification(() => this.inner.abort());
        } finally {
          this.promptRunning = false;
          if (wasPromptRunning) this.emit({ type: "prompt_done" });
          notifyRunningChange();
        }
        return null;
      }

      case "get_state": {
        const model = this.inner.model;
        const contextUsage = readLiveContextUsage(this.inner);
        const recovery = this.contextRecovery.getStatus() ?? readRecoveryStatus(getAgentDir(), this.sessionId);
        // Native automatic compaction has its own lifecycle; do not display
        // a previous manual recovery's completed/failed status as its progress.
        const currentRecovery = this.inner.isCompacting && !this.contextOperation && recovery?.status !== "running" ? null : recovery;
        return {
          sessionId: this.inner.sessionId,
          sessionFile: this.inner.sessionFile ?? "",
          isStreaming: this.inner.isStreaming,
          isPromptRunning: this.promptRunning,
          isBashRunning: this.inner.isBashRunning,
          activeTools: Array.from(this.activeToolCalls.values()),
          subAgents: this.subagents?.list() ?? [],
          isCompacting: this.contextOperation || this.inner.isCompacting,
          contextRecovery: currentRecovery ? { ...currentRecovery, backup: this.contextRecoveryBackup } : null,
          autoCompactionEnabled: this.inner.autoCompactionEnabled,
          autoRetryEnabled: this.inner.autoRetryEnabled,
          model: model ? { id: model.id, provider: model.provider } : undefined,
          messageCount: 0,
          pendingMessageCount: this.inner.pendingMessageCount,
          queuedMessages: {
            steering: [...this.inner.getSteeringMessages()],
            followUp: [...this.inner.getFollowUpMessages()],
          },
          contextUsage,
          // agent.state.systemPrompt only reflects prompts already sent in this
          // process (empty for a freshly loaded session); inner.systemPrompt is
          // the effective prompt the next run will use.
          systemPrompt: this.forceEmptySystemPrompt ? "" : this.inner.systemPrompt ?? "",
          thinkingLevel: this.inner.agent.state?.thinkingLevel ?? "off",
          extensionStatuses: this.getExtensionStatuses(),
          extensionWidgets: this.getExtensionWidgets(),
          pendingExtensionUiRequests: this.getPendingUiRequests(),
        };
      }

      case "set_model": {
        if (this.inner.model?.provider === RELAY_PROVIDER) throw conflict("Change the forwarded model in Bot settings");
        const { provider, modelId } = command as { provider: string; modelId: string };
        // A known model can still belong to an old models.json/auth snapshot.
        // Refresh locally before auth validation, including saved/rotated keys.
        await this.inner.modelRuntime.refresh({ allowNetwork: false });
        await installAccountModelDiscovery(this.inner.modelRuntime);
        const model = this.inner.modelRuntime.getModel(provider, modelId);
        if (!model) throw notFound(`Model not found: ${provider}/${modelId}`);
        await this.inner.setModel(normalizeConfiguredModelCompat(model), { persist: command.persist !== false });
        invalidateModelsCache();
        invalidateSessionListCache();
        return { id: model.id, provider: model.provider };
      }

      case "fork_current": {
        if (this.isRunning()) throw conflict("Wait for the current turn to finish before forking");
        if (command.leafId !== undefined && command.leafId !== null && typeof command.leafId !== "string") throw badRequest("leafId must be a string");
        const project = await resolveProject(this.inner.sessionManager.getCwd());
        const { newSessionId, newSessionFile } = forkCurrentSession(this.inner.sessionManager, command.leafId as string | null | undefined);
        inheritForkSessionGroup(this.sessionId, newSessionId, newSessionFile, project.projectRoot);
        cacheSessionPath(newSessionId, newSessionFile);
        // A copy made here is the user's, before anything is sent to it.
        noteSessionHere(newSessionId);
        invalidateSessionListCache();
        await this.destroy();
        return { cancelled: false, newSessionId };
      }

      case "fork": {
        if (this.inner.isBashRunning) {
          throw conflict("Cannot fork while a shell command is running");
        }
        const entryId = command.entryId as string;
        const sessionManager = this.inner.sessionManager;
        const currentSessionFile = this.inner.sessionFile;

        if (!sessionManager.isPersisted()) return { cancelled: true };
        if (!currentSessionFile) throw new Error("Persisted session is missing a session file");

        const entry = sessionManager.getEntry(entryId);
        if (!entry) throw badRequest("Invalid entry ID for forking");

        const sessionDir = sessionManager.getSessionDir();
        const project = await resolveProject(sessionManager.getCwd());
        let newSessionFile: string;
        let newSessionId: string;

        // Take the new id from the manager that created the session instead of
        // re-opening (fully parsing) the new file. The file may not exist yet:
        // pi writes a session only once it has an assistant message, and
        // re-opening a missing path would mint an unrelated id.
        if (!entry.parentId) {
          // Fork before the first message: create an empty session linked to this one
          const newManager = SessionManager.create(sessionManager.getCwd(), sessionDir);
          newManager.newSession({ parentSession: currentSessionFile });
          newSessionFile = newManager.getSessionFile() as string;
          newSessionId = newManager.getSessionId();
          writeUnflushedSession(newManager);
        } else {
          // Fork after some history: copy path up to (but not including) the fork point
          const sourceManager = SessionManager.open(currentSessionFile, sessionDir);
          const forkedPath = sourceManager.createBranchedSession(entry.parentId);
          if (!forkedPath) throw new Error("Failed to create forked session");
          newSessionFile = forkedPath;
          // createBranchedSession switches the manager to the fork.
          newSessionId = sourceManager.getSessionId();
          writeUnflushedSession(sourceManager);
        }

        inheritForkSessionGroup(this.sessionId, newSessionId, newSessionFile, project.projectRoot);
        cacheSessionPath(newSessionId, newSessionFile);
        // A copy made here is the user's, before anything is sent to it.
        noteSessionHere(newSessionId);
        invalidateSessionListCache();
        // Destroying aborts the agent, so keep a still-running source session
        // alive; its idle timer disposes it once the run finishes.
        if (!this.isRunning()) await this.destroy();
        return { cancelled: false, newSessionId };
      }

      case "navigate_tree": {
        if (this.inner.isBashRunning) {
          throw conflict("Cannot navigate while a shell command is running");
        }
        const result = await this.inner.navigateTree(command.targetId as string, {});
        return { cancelled: result.cancelled };
      }

      case "set_thinking_level": {
        const level = command.level as string;
        this.inner.setThinkingLevel(level);
        // setThinkingLevel clamps xhigh→high for models where supportsXhigh()===false.
        // If the model has DeepSeek thinking compat (reasoningEffortMap maps xhigh→max),
        // force the state back so the compat layer can use it correctly.
        if (level === "xhigh" && (this.inner.model as { compat?: { thinkingFormat?: string } } | null)?.compat?.thinkingFormat === "deepseek" && this.inner.agent?.state) {
          this.inner.agent.state.thinkingLevel = "xhigh";
        }
        invalidateSessionListCache();
        return null;
      }

      case "compact": {
        this.contextRecoveryBackup = undefined;
        try {
          return await this.withContextOperation(() =>
            this.contextRecovery.compact(command.customInstructions as string | undefined)
          );
        } finally {
          invalidateSessionListCache();
        }
      }

      case "recover_context": {
        if (this.isRunning()) throw conflict("Wait for the running turn to finish before recovering context");
        this.contextRecoveryBackup = undefined;
        this.contextRecovery.start();
        // Own the writer before the first await; concurrent recoveries must
        // not reload or back up a session another operation is changing.
        const operation = this.withContextOperation(async () => {
          try {
            await this.reloadIfChangedExternally();
            if (this.contextRecovery.getStatus()?.status === "cancelled") throw new Error("Context recovery cancelled; original history was preserved");
            this.contextRecoveryBackup = createContextRecoveryBackup(this.sessionFile, getAgentDir());
            await this.contextRecovery.prepare(true);
            return { backup: this.contextRecoveryBackup, sessionId: this.sessionId, contextUsage: readLiveContextUsage(this.inner) };
          } catch (cause) {
            this.contextRecovery.fail(cause);
            throw cause;
          } finally {
            this.captureFileMtime();
            invalidateSessionListCache();
          }
        });
        if (command.background === true) {
          // Keep the operation independent of this HTTP connection. The
          // browser reads progress/terminal errors from get_state.
          void operation.catch(() => {});
          return { started: true };
        }
        return operation;
      }

      case "set_session_name": {
        const name = (command.name as string | undefined)?.trim();
        if (!name) throw badRequest("Session name cannot be empty");
        this.inner.setSessionName(name);
        invalidateSessionListCache();
        return null;
      }

      case "get_session_stats": {
        return {
          ...this.inner.getSessionStats(),
          sessionName: this.inner.sessionManager.getSessionName(),
        };
      }

      case "get_last_assistant_text": {
        return { text: this.inner.getLastAssistantText() ?? "" };
      }

      case "set_auto_compaction": {
        this.inner.setAutoCompactionEnabled(command.enabled as boolean);
        return null;
      }

      case "clear_queue": {
        // Full clear only: pi has no single-item dequeue, and clear+requeue
        // races against the agent loop pulling messages mid-flight.
        return this.inner.clearQueue();
      }

      case "steer": {
        if ((command as Record<PropertyKey, unknown>)[DEV_TASK_WAKE] === true) {
          if (!this.inner.isStreaming) throw conflict("This worker turn has ended");
        } else {
          this.wakeRun = false;
          this.runByWake = false;
          this.noteUserAction("prompt");
        }
        const steerImages = command.images as Array<{ type: "image"; data: string; mimeType: string }> | undefined;
        await this.inner.steer(command.message as string, steerImages?.length ? steerImages : undefined);
        return null;
      }

      case "follow_up": {
        this.wakeRun = false;
        this.runByWake = false;
        this.noteUserAction("prompt");
        const followImages = command.images as Array<{ type: "image"; data: string; mimeType: string }> | undefined;
        await this.inner.followUp(command.message as string, followImages?.length ? followImages : undefined);
        return null;
      }

      case "get_tools": {
        const all: ToolInfo[] = this.inner.getAllTools();
        const active = new Set<string>(this.inner.getActiveToolNames());
        return all.map((t) => ({
          name: t.name,
          description: t.description,
          active: active.has(t.name),
        }));
      }

      case "get_commands": {
        const commands: SlashCommandInfo[] = [];
        for (const registered of this.inner.extensionRunner.getRegisteredCommands()) {
          commands.push({
            name: registered.invocationName,
            description: registered.description,
            source: "extension",
            sourceInfo: registered.sourceInfo,
          });
        }
        for (const template of this.inner.promptTemplates) {
          commands.push({
            name: template.name,
            description: template.description,
            source: "prompt",
            sourceInfo: template.sourceInfo,
          });
        }
        for (const skill of this.inner.resourceLoader.getSkills().skills) {
          commands.push({
            name: `skill:${skill.name}`,
            description: skill.description,
            source: "skill",
            sourceInfo: skill.sourceInfo,
          });
        }
        return { commands };
      }

      case "set_tools": {
        const toolNames = command.toolNames as string[];
        this.setForceEmptySystemPrompt(toolNames.length === 0);
        this.inner.setActiveToolsByName(withExtensionTools(this.inner, toolNames));
        return null;
      }

      case "reload": {
        if (this.isRunning()) throw conflict("Cannot reload extensions while the session is running");
        await this.performReload();
        return { success: true };
      }

      case "abort_compaction": {
        this.contextRecovery.cancel();
        return null;
      }

      case "extension_ui_response": {
        this.resolveExtensionUiResponse(command as ExtensionUiResponse);
        return null;
      }

      case "extension_ui_input": {
        this.handleExtensionUiInput(command.id as string, command.data as string);
        return null;
      }

      case "set_auto_retry": {
        this.inner.setAutoRetryEnabled(command.enabled as boolean);
        return null;
      }

      case "bash": {
        if (this.promptRunning || this.inner.isStreaming || this.inner.isCompacting || this.inner.isBashRunning) {
          throw conflict("Cannot run a shell command while the session is busy");
        }
        const execution = this.inner.executeBash(
          command.command as string,
          undefined,
          { excludeFromContext: command.excludeFromContext as boolean | undefined },
        );
        notifyRunningChange();
        try {
          const result = await execution;
          this.persistBashOnlySession();
          return result;
        } finally {
          invalidateSessionListCache();
          notifyRunningChange();
        }
      }

      case "abort_bash": {
        this.inner.abortBash();
        return null;
      }

      default:
        throw badRequest(`Unsupported command: ${type}`);
    }
  }

  destroy(): Promise<void> {
    if (this.destroyPromise) return this.destroyPromise;
    this._alive = false;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.unsubscribe?.();
    for (const pending of this.pendingUiResponses.values()) pending.cancel();
    for (const id of Array.from(this.activeCustomUis.keys())) this.closeCustomUi(id, undefined);
    this.pendingUiResponses.clear();
    this.pendingUiRequests.clear();
    this.activeToolCalls.clear();
    this.requestDiagnostics.dispose();
    this.contextRecovery.cancel();
    const children = this.subagents?.dispose() ?? Promise.resolve();
    // Stop foreground work immediately, but keep extension contexts valid
    // until session_shutdown handlers have cancelled their timers/tasks.
    let abort: Promise<unknown> = Promise.resolve();
    try {
      this.inner.abortBash?.();
      abort = Promise.resolve(this.inner.abort?.());
    } catch (error) {
      console.error("[rpc-manager] failed to abort agent session", error);
    }
    const closing = traceOperation("session.dispose", () => this.disposeAfterExtensionShutdown(abort, children));
    this.destroyPromise = closing;
    const stops = getStopLocks();
    stops.set(this.sessionId, closing);
    void closing.then(() => { if (stops.get(this.sessionId) === closing) stops.delete(this.sessionId); });
    // Destroy listeners include open SSE streams, which close so they stop
    // holding this dead wrapper (and its full transcript) in memory.
    this.listeners.length = 0;
    const destroyListeners = [...this.destroyListeners];
    this.destroyListeners.clear();
    for (const listener of destroyListeners) {
      try { listener(); } catch (error) { console.error("[rpc-manager] destroy listener failed", error); }
    }
    notifyRunningChange();
    return closing;
  }

  private async disposeAfterExtensionShutdown(abort: Promise<unknown>, children: Promise<unknown>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    try {
      await Promise.race([
        (async () => {
          const settled = await Promise.allSettled([abort, children, this.extensionBindingPromise, this.resourceReloadPromise]);
          if (disposed) return;
          for (const result of settled) {
            if (result.status === "rejected") console.error("[rpc-manager] session operation failed during shutdown", result.reason);
          }
          await this.inner.extensionRunner?.emit?.({ type: "session_shutdown", reason: "quit" });
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Extension shutdown exceeded 5 seconds")), SESSION_SHUTDOWN_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      console.error("[rpc-manager] failed to shut down session extensions", error);
    } finally {
      disposed = true;
      if (timer) clearTimeout(timer);
      // Always detach the SDK writer, even when plugin cleanup fails.
      try { this.inner.dispose(); }
      catch (error) { console.error("[rpc-manager] failed to dispose agent session", error); }
    }
  }

  private resolveExtensionUiResponse(response: ExtensionUiResponse): void {
    const pending = this.pendingUiResponses.get(response.id);
    if (!pending) return;
    pending.resolve(response);
  }

  private getExtensionStatuses(): Array<{ key: string; text: string }> {
    return Array.from(this.extensionStatuses, ([key, text]) => ({ key, text }));
  }

  private getExtensionWidgets(): ExtensionWidgetItem[] {
    return Array.from(this.extensionWidgets.values());
  }

  private getCustomUiWidth(options: unknown): number {
    if (!options || typeof options !== "object") return DEFAULT_CUSTOM_UI_COLUMNS;
    const overlayOptions = (options as { overlayOptions?: unknown }).overlayOptions;
    const resolved = typeof overlayOptions === "function" ? overlayOptions() : overlayOptions;
    if (!resolved || typeof resolved !== "object") return DEFAULT_CUSTOM_UI_COLUMNS;
    const width = (resolved as { width?: unknown }).width;
    return typeof width === "number" && Number.isFinite(width)
      ? Math.max(40, Math.min(140, Math.round(width)))
      : 92;
  }

  private emitCustomUiRender(id: string, custom: ActiveCustomUi): void {
    let lines: string[];
    try {
      lines = custom.component.render(custom.width);
    } catch (error) {
      lines = [`Extension custom UI render failed: ${error instanceof Error ? error.message : String(error)}`];
    }
    const event = {
      type: "extension_ui_request",
      id,
      method: "custom",
      lines,
    } as ExtensionUiRequest as AgentEvent;
    this.pendingUiRequests.set(id, event);
    this.emit(event);
  }

  private closeCustomUi(id: string, value: unknown): void {
    const custom = this.activeCustomUis.get(id);
    if (!custom || custom.settled) return;
    custom.settled = true;
    this.activeCustomUis.delete(id);
    this.pendingUiRequests.delete(id);
    try {
      custom.component.dispose?.();
    } catch {
      // Ignore dispose errors from extension UI components.
    }
    this.emit({
      type: "extension_ui_request",
      id,
      method: "custom",
      lines: [],
      closed: true,
    } as ExtensionUiRequest as AgentEvent);
    custom.resolve(value);
  }

  private handleExtensionUiInput(id: string, data: string): void {
    const custom = this.activeCustomUis.get(id);
    if (!custom || typeof data !== "string") return;
    try {
      custom.component.handleInput?.(data);
      if (this.activeCustomUis.has(id)) this.emitCustomUiRender(id, custom);
    } catch (error) {
      this.closeCustomUi(id, undefined);
      this.emit({
        type: "extension_error",
        extensionPath: `custom-ui:${id}`,
        event: "custom_ui_input",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private requestExtensionCustomUi<T>(
    factory: unknown,
    options?: unknown,
  ): Promise<T> {
    if (typeof factory !== "function") return Promise.resolve(undefined as T);

    const id = randomUUID();
    const width = this.getCustomUiWidth(options);

    return new Promise<T>((resolve) => {
      let completed = false;
      const tui = createHeadlessCustomUiTui(
        () => {
          const custom = this.activeCustomUis.get(id);
          if (custom) this.emitCustomUiRender(id, custom);
        },
        width,
      );
      const finish = (value: T) => {
        if (completed) return;
        completed = true;
        resolve(value);
      };
      const done = (value: T) => {
        if (this.activeCustomUis.has(id)) {
          this.closeCustomUi(id, value);
        } else {
          finish(value);
        }
      };

      Promise.resolve()
        .then(() => factory(tui, PLAIN_TEXT_THEME, CUSTOM_UI_KEYBINDINGS, done))
        .then((component) => {
          if (completed) {
            try {
              (component as CustomUiComponent | undefined)?.dispose?.();
            } catch {
              // Ignore dispose errors from a component completed before mounting.
            }
            return;
          }
          if (!component || typeof component !== "object" || typeof (component as CustomUiComponent).render !== "function") {
            finish(undefined as T);
            return;
          }
          const custom: ActiveCustomUi = {
            component: component as CustomUiComponent,
            width,
            resolve: (value) => finish(value as T),
            settled: false,
          };
          this.activeCustomUis.set(id, custom);
          this.emitCustomUiRender(id, custom);
        })
        .catch((error) => {
          if (completed) return;
          this.emit({
            type: "extension_error",
            extensionPath: `custom-ui:${id}`,
            event: "custom_ui",
            error: error instanceof Error ? error.message : String(error),
          });
          finish(undefined as T);
        });
    });
  }

  private requestExtensionUi<T>(
    request: ExtensionUiRequestBody,
    defaultValue: T,
    parseResponse: (response: ExtensionUiResponse) => T,
    timeout?: number,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) return Promise.resolve(defaultValue);

    const id = randomUUID();
    const fullRequest = {
      type: "extension_ui_request",
      id,
      ...request,
      ...(timeout ? { timeout, expiresAt: Date.now() + timeout } : {}),
    };

    return new Promise((resolve) => {
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timeoutId) clearTimeout(timeoutId);
        signal?.removeEventListener("abort", onAbort);
        this.pendingUiRequests.delete(id);
        this.pendingUiResponses.delete(id);
        this.emit({ type: "extension_ui_closed", id });
      };
      const settle = (value: T) => {
        cleanup();
        resolve(value);
      };
      const onAbort = () => settle(defaultValue);

      if (timeout) timeoutId = setTimeout(() => settle(defaultValue), timeout);
      signal?.addEventListener("abort", onAbort, { once: true });

      this.pendingUiRequests.set(id, fullRequest as AgentEvent);
      this.pendingUiResponses.set(id, {
        resolve: (response) => settle(parseResponse(response)),
        cancel: () => settle(defaultValue),
      });
      this.emit(fullRequest as AgentEvent);
    });
  }

  private createExtensionUiContext(): ExtensionUiContextLike {
    return {
      select: (title, options, opts) => this.requestExtensionUi(
        { method: "select", ...(opts?.botApproval && { botApproval: opts.botApproval }), title, options, ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
        undefined,
        (response) => "value" in response ? response.value : undefined,
        opts?.timeout,
        opts?.signal,
      ),
      confirm: (title, message, opts) => this.requestExtensionUi(
        { method: "confirm", ...(opts?.botApproval && { botApproval: opts.botApproval }), title, message, ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
        false,
        (response) => "confirmed" in response ? response.confirmed : false,
        opts?.timeout,
        opts?.signal,
      ),
      input: (title, placeholder, opts) => this.requestExtensionUi(
        { method: "input", title, ...(placeholder !== undefined ? { placeholder } : {}), ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
        undefined,
        (response) => "value" in response ? response.value : undefined,
        opts?.timeout,
        opts?.signal,
      ),
      editor: (title, prefill, opts) => this.requestExtensionUi(
        { method: "editor", title, ...(prefill !== undefined ? { prefill } : {}), ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
        undefined,
        (response) => "value" in response ? response.value : undefined,
        opts?.timeout,
        opts?.signal,
      ),
      notify: (message, type) => {
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "notify",
          message,
          notifyType: type,
        } as ExtensionUiRequest as AgentEvent);
      },
      onTerminalInput: () => () => {},
      setStatus: (key, text) => {
        if (text === undefined) this.extensionStatuses.delete(key);
        else this.extensionStatuses.set(key, text);
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "setStatus",
          statusKey: key,
          statusText: text,
        } as ExtensionUiRequest as AgentEvent);
      },
      setWorkingMessage: () => {},
      setWorkingVisible: () => {},
      setWorkingIndicator: () => {},
      setHiddenThinkingLabel: () => {},
      setWidget: (key, content, options) => {
        if (content !== undefined && !Array.isArray(content)) return;
        if (content === undefined) {
          this.extensionWidgets.delete(key);
        } else {
          this.extensionWidgets.set(key, {
            key,
            lines: content,
            placement: options?.placement ?? "aboveEditor",
          });
        }
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "setWidget",
          widgetKey: key,
          widgetLines: content,
          widgetPlacement: options?.placement,
        } as ExtensionUiRequest as AgentEvent);
      },
      setFooter: () => {},
      setHeader: () => {},
      setTitle: (title) => {
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "setTitle",
          title,
        } as ExtensionUiRequest as AgentEvent);
      },
      custom: <T = unknown>(factory: unknown, options?: unknown) => this.requestExtensionCustomUi<T>(factory, options),
      pasteToEditor: (text) => {
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "set_editor_text",
          text,
        } as ExtensionUiRequest as AgentEvent);
      },
      setEditorText: (text) => {
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "set_editor_text",
          text,
        } as ExtensionUiRequest as AgentEvent);
      },
      getEditorText: () => "",
      addAutocompleteProvider: () => {},
      setEditorComponent: () => {},
      getEditorComponent: () => undefined,
      get theme() { return PLAIN_TEXT_THEME; },
      getAllThemes: () => [],
      getTheme: () => undefined,
      setTheme: () => ({ success: false, error: "Theme switching is not supported in TianForge pi extension UI yet" }),
      getToolsExpanded: () => false,
      setToolsExpanded: () => {},
    };
  }

  private createExtensionCommandContextActions(): ExtensionCommandContextActionsLike {
    return {
      waitForIdle: async () => {
        const agent = this.inner.agent as { waitForIdle?: () => Promise<void> };
        await agent.waitForIdle?.();
      },
      newSession: async () => ({ cancelled: true }),
      fork: async () => ({ cancelled: true }),
      navigateTree: async (targetId, options) => {
        if (this.subagents?.hasActive()) throw conflict("Finish or stop sub-agents before switching branches");
        const result = await this.inner.navigateTree(targetId, { summarize: options?.summarize });
        return { cancelled: result.cancelled };
      },
      switchSession: async () => ({ cancelled: true }),
      reload: async () => {
        if (this.subagents?.hasActive()) throw conflict("Finish or stop sub-agents before reloading extensions");
        this.extensionStatuses.clear();
        this.extensionWidgets.clear();
        await this.inner.reload({
          beforeSessionStart: () => {
            this.inner.extensionRunner.setUIContext?.(this.createExtensionUiContext(), "rpc");
          },
        });
        installTrackedWrite(this.inner, this.inner.sessionManager.getCwd());
      },
    };
  }
}

// ============================================================================
// Session registry
// ============================================================================

declare global {
  var __piRuntimeHost: {
    health(): "ready" | "idle" | "busy" | "exited";
    start(args: unknown[], hooks: {
      event: typeof notifyRpcSessionEvent; running: typeof notifyRunningChange;
      error(status: number, message: string, details?: HttpError["details"]): HttpError;
      fingerprint(cwd: string): string;
    }): Promise<AgentSessionWrapper>;
  } | undefined;
  var __piSessions: Map<string, AgentSessionWrapper> | undefined;
  var __piStartLocks: Map<string, Promise<{ session: AgentSessionWrapper; realSessionId: string }>> | undefined;
  var __piStopLocks: Map<string, Promise<void>> | undefined;
  var __piShutdownSessions: (() => Promise<void>) | undefined;
  var __piRunningListeners: Set<(ids: string[]) => void> | undefined;
  var __piSessionEventListeners: Set<(sessionId: string, event: AgentEvent) => void> | undefined;
}

function getRegistry(): Map<string, AgentSessionWrapper> {
  // A registry retained by dev HMR can predate the shutdown hook.
  globalThis.__piShutdownSessions ??= async () => {
    const closing = [...(globalThis.__piSessions?.values() ?? [])].map((session) => session.destroy());
    await Promise.all([...closing, ...getStopLocks().values()]);
  };
  if (!globalThis.__piSessions) {
    globalThis.__piSessions = new Map();
    const cleanup = () => globalThis.__piSessions?.forEach((s) => s.destroy());
    process.once("exit", cleanup);
    process.once("SIGINT", cleanup);
    process.once("SIGTERM", cleanup);
  }
  return globalThis.__piSessions;
}

function getLocks(): Map<string, Promise<{ session: AgentSessionWrapper; realSessionId: string }>> {
  if (!globalThis.__piStartLocks) globalThis.__piStartLocks = new Map();
  return globalThis.__piStartLocks;
}

function getStopLocks(): Map<string, Promise<void>> {
  return globalThis.__piStopLocks ??= new Map();
}

/** A closing wrapper is already absent from the live registry; still wait for its writer. */
export async function stopRpcSession(sessionId: string): Promise<void> {
  const session = getRpcSession(sessionId);
  if (session) await session.destroy();
  else await getStopLocks().get(sessionId);
}

export function getRpcSession(sessionId: string): AgentSessionWrapper | undefined {
  return getRegistry().get(sessionId);
}

declare global {
  var __piModelCompatSyncLocks: WeakMap<AgentSessionWrapper, Promise<void>> | undefined;
}

/** Also upgrades idle wrappers retained by dev hot reload; active turns keep their model. */
export async function synchronizeModelCompat(session: AgentSessionWrapper, config?: Record<string, unknown>): Promise<void> {
  if (session.isolated) return session.sync?.();
  const locks = globalThis.__piModelCompatSyncLocks ??= new WeakMap();
  const pending = locks.get(session);
  if (pending) return pending;
  const task = (async () => {
    const current = session.inner.model;
    if (!current || !session.isAlive() || session.isRunning()) return;
    await installAccountModelDiscovery(session.inner.modelRuntime);
    const revision = modelsConfigRevision();
    const reload = (session.modelConfigRevision ?? 0) !== revision;
    // A removed override has no value to merge into the old model. Resolve
    // SDK defaults again after a save, without fetching a remote catalog.
    const runtime = session.inner.modelRuntime;
    if (reload) await runtime.refresh({ allowNetwork: false });
    if (!session.isAlive() || session.isRunning() || session.inner.model !== current) return;
    const base = reload ? runtime.getModel(current.provider, current.id) ?? current : current;
    const normalized = normalizeConfiguredModelCompat(base, config);
    const metadata = (model: typeof current) => JSON.stringify([model.contextWindow, model.maxTokens, model.reasoning, model.input, model.compat, model.thinkingLevelMap]);
    if (metadata(normalized) !== metadata(current)) await session.inner.setModel(normalized);
    session.modelConfigRevision = revision;
  })();
  locks.set(session, task);
  try { await task; }
  finally { if (locks.get(session) === task) locks.delete(session); }
}

/**
 * The live wrapper for a persisted session, cold-starting it from its session
 * file when none is running. Throws a 404 HttpError if the file is unknown.
 */
export async function getOrStartRpcSession(sessionId: string): Promise<AgentSessionWrapper> {
  await getStopLocks().get(sessionId);
  const existing = getRpcSession(sessionId);
  // Next HMR keeps the old registry and wrapper class alive. Reopen an idle
  // pre-fix wrapper so Recover context and the next prompt actually use the
  // guard; never replace a wrapper that is still running a foreground turn.
  if (existing?.isAlive() && !existing.isRunning() && typeof existing.start === "function" && (existing.contextRecoveryVersion !== 16 || existing.requestDiagnosticsVersion !== 1 || existing.sessionGroupsVersion !== 1 || existing.turnChangesVersion !== 3 || existing.usageRecordingVersion !== 2 || existing.devTasksVersion !== 14 || existing.botsVersion !== 7)
    && !existing.getPendingUiRequests?.().length && !(existing.inner.pendingMessageCount > 0)) {
    await stopRpcSession(sessionId);
    return getOrStartRpcSession(sessionId);
  }
  if (existing?.isAlive()) {
    await synchronizeModelCompat(existing);
    return existing;
  }
  await assertMemoryCapacity();
  const filePath = await resolveSessionPath(sessionId);
  if (!filePath) throw notFound("Session not found");
  const cwd = readSessionHeader(filePath)?.cwd ?? process.cwd();
  return (await startRpcSession(sessionId, filePath, cwd)).session;
}

export function getRunningRpcSessionIds(): string[] {
  const ids = new Set<string>();
  for (const [sessionId, session] of getRegistry()) {
    if (session.isRunning() && !sessionIndex().hidden(session.sessionId || sessionId)) ids.add(session.sessionId || sessionId);
  }
  return [...ids];
}

// ----------------------------------------------------------------------------
// Running-status broadcaster
//
// Pushes the current set of running session ids to subscribers whenever any
// session's running state may have changed. This lets the sidebar receive live
// updates over SSE instead of polling. Listeners live on globalThis so they
// survive Next.js hot-reload.
// ----------------------------------------------------------------------------

function getRunningListeners(): Set<(ids: string[]) => void> {
  if (!globalThis.__piRunningListeners) globalThis.__piRunningListeners = new Set();
  return globalThis.__piRunningListeners;
}

/** Subscribe to running-session-id changes. Returns an unsubscribe function. */
export function subscribeRunningSessions(listener: (ids: string[]) => void): () => void {
  const listeners = getRunningListeners();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function getSessionEventListeners(): Set<(sessionId: string, event: AgentEvent) => void> {
  if (!globalThis.__piSessionEventListeners) globalThis.__piSessionEventListeners = new Set();
  return globalThis.__piSessionEventListeners;
}

/** Subscribe to events from every in-process Pi session. */
export function subscribeRpcSessionEvents(listener: (sessionId: string, event: AgentEvent) => void): () => void {
  const listeners = getSessionEventListeners();
  // Project at the subscriber boundary. This matters during Next.js hot
  // reload: an already-running wrapper can still hold the previous module's
  // emit closure, but every newly connected global SSE subscriber remains
  // protected from token-level events.
  const boundedListener = (sessionId: string, event: AgentEvent) => {
    const backgroundEvent = projectBackgroundSessionEvent(event);
    if (backgroundEvent) listener(sessionId, backgroundEvent);
  };
  listeners.add(boundedListener);
  return () => { listeners.delete(boundedListener); };
}

function notifyRpcSessionEvent(sessionId: string, event: AgentEvent): void {
  for (const listener of getSessionEventListeners()) {
    try { listener(sessionId, event); } catch { /* isolate subscribers */ }
  }
}

let lastRunningSnapshot = "";

/**
 * Recompute the running-session-id set and, if it changed since the last
 * notification, broadcast it to subscribers. Cheap to call often.
 */
export function notifyRunningChange(): void {
  const ids = getRunningRpcSessionIds();
  const snapshot = JSON.stringify([...ids].sort());
  if (snapshot === lastRunningSnapshot) return;
  lastRunningSnapshot = snapshot;
  for (const listener of getRunningListeners()) {
    try { listener(ids); } catch { /* ignore listener errors */ }
  }
}

/**
 * Get or create an AgentSession for the given session.
 * For new sessions (sessionFile === ""), pi generates its own id.
 * Pass toolNames to pre-configure active tools (empty array = all tools disabled).
 */
export async function startRpcSession(
  sessionId: string,
  sessionFile: string,
  cwd: string,
  toolNames?: string[],
  workOwner?: WorkOwner
): Promise<{ session: AgentSessionWrapper; realSessionId: string }> {
  await getStopLocks().get(sessionId);
  const registry = getRegistry();
  const locks = getLocks();

  const existing = registry.get(sessionId);
  if (existing?.isAlive()) {
    await synchronizeModelCompat(existing);
    return { session: existing, realSessionId: sessionId };
  }

  const inflight = locks.get(sessionId);
  if (inflight) return inflight;

  const starting = traceOperation("session.start", async () => {
    // Check before synchronously parsing the complete SDK session history.
    await assertMemoryCapacity();
    if (globalThis.__piRuntimeHost) {
      installRuntimeCalls();
      // JSON IPC encodes undefined array members as null. Omit the optional
      // argument on reopen, keeping [] distinct (all tools disabled).
      const args: unknown[] = toolNames == null ? [sessionId, sessionFile, cwd] : [sessionId, sessionFile, cwd, toolNames];
      if (workOwner) args.push(workOwner);
      const session = await globalThis.__piRuntimeHost.start(args, {
        running: notifyRunningChange,
        event: notifyRpcSessionEvent,
        error: (status, message, details) => new HttpError(status, message, details),
        fingerprint: cwd => getResourceConfigFingerprint(cwd, getAgentDir()),
      });
      const realSessionId = session.sessionId;
      if (session.sessionFile) cacheSessionPath(realSessionId, session.sessionFile);
      registry.set(realSessionId, session);
      session.onDestroy(() => { if (registry.get(realSessionId) === session) registry.delete(realSessionId); });
      return {session, realSessionId};
    }
    // Some extensions access the SDK's global theme even outside the terminal UI.
    initTheme();
    const agentDir = getAgentDir();

    const sessionManager = sessionFile
      ? SessionManager.open(sessionFile, undefined)
      : SessionManager.create(cwd, undefined);

    // Determine which tools to pass based on requested toolNames.
    // Since v0.68.0, session creation expects string[] tool names instead of Tool[] instances.
    let toolsOption: string[] | undefined;
    if (toolNames !== undefined) {
      // toolNames === [] -> "all off" (an empty allow-list disables every tool).
      // Otherwise DO NOT pass a builtin-only allow-list: passing CODING_TOOL_NAMES
      // set allowedToolNames to coding builtins only, which filtered every
      // extension/package-provided tool (e.g. subagents, web access) out of the
    // tool registry — so they were unavailable in TianForge pi sessions even though the
      // `pi` CLI keeps them. Leaving the allow-list unset lets the SDK register all
      // tools (and activate extension tools); we narrow the ACTIVE set below.
      toolsOption = toolNames.length === 0 ? [] : undefined;
    }

    // Build services first so extension-registered providers are available
    // before the SDK restores the saved model from the session file.
    let wrapperRef: AgentSessionWrapper | null = null;
    const folderBot = botIdOfCwd(cwd);
    const botId = folderBot && getBot(folderBot) ? folderBot : null;
    // New workers have no ledger entry yet. On resume the persisted session id carries their role.
    const botChat = botId && !sessionId.startsWith("__bot_work__") && !isWorkspaceWorker(sessionManager.getSessionId());
    const resolveSkills = () => sessionSkills("pi", cwd, sessionManager.getSessionId(), workOwner);
    let snapshot = await resolveSkills();
    const subagents = createPiSubagentRuntime(sessionManager.getSessionId(), () => wrapperRef?.inner ?? null, assertMemoryCapacity);
    const services = await traceOperation("resources.load", () => createAgentSessionServices({
      cwd,
      agentDir,
      resourceLoaderOptions: {
        // The parent role belongs to the coordinator. Workers receive only the explicit rule sections.
        skillsOverride: snapshot ? base => snapshot
          ? { ...base, skills: snapshot.enabled.map(s => ({ ...s, sourceInfo: { path: s.filePath, scope: s.workspaceLocal ? "project" : "user", origin: "top-level", source: s.sourceInfo.source ?? "bot" } })) }
          : base : undefined,
        agentsFilesOverride: botId && !botChat ? ({ agentsFiles }) => ({
          agentsFiles: agentsFiles.filter((file) => !file.path.endsWith(`/${botId}/AGENTS.md`)),
        }) : undefined,
        extensionFactories: [
          createBashWatchdogExtension(),
          createQuestionIntegrityExtension(),
          createContextRecoveryExtension(),
          createUsageRecordingExtension(),
          createSubAgentConfigExtension(),
          createPiSubagentExtension(subagents, () => wrapperRef?.publishSubagents()),
          createDevTasksExtension(subagents, () => sessionManager.getSessionId()),
          ...(botChat ? [createBotExtension(botId, () => sessionManager.getSessionId())] : []),
          createEmptySystemPromptExtension(() => wrapperRef?.forcesEmptySystemPrompt ?? toolNames?.length === 0),
        ],
      },
    }));
    await installAccountModelDiscovery(services.modelRuntime);
    // The SDK silently falls back to a provider default if the saved model is
    // absent. A delegated task must resolve the exact pair before the first turn.
    let workerModel = (workOwner || sessionFile) ? await installWorkerRelay(services.modelRuntime, sessionManager.getSessionId(), workOwner) : undefined;
    if (!workerModel && workOwner && !sessionFile) {
      const { settingsManager, modelRuntime } = services;
      const provider = workOwner.piModel?.provider ?? settingsManager.getDefaultProvider();
      const modelId = workOwner.piModel?.modelId ?? settingsManager.getDefaultModel();
      if (!provider || !modelId) throw new HttpError(409, "No Pi default configured for this task", { code: "worker_default_missing" });
      workerModel = modelRuntime.getModel(provider, modelId);
      if (!workerModel && provider === "openai-codex") {
        await refreshAccountModelDiscovery(modelRuntime).catch(() => undefined);
        workerModel = modelRuntime.getModel(provider, modelId);
      }
      if (!workerModel || !modelRuntime.hasConfiguredAuth(provider))
        throw new HttpError(409, `Model unavailable on the task machine: ${provider}/${modelId}`, { code: "worker_model_unavailable", model: `${provider}/${modelId}` });
    }
    const { session: inner } = await createAgentSessionFromServices({
      services,
      model: workerModel,
      sessionManager,
      customTools: terminalTools,
      ...(toolsOption !== undefined ? { tools: toolsOption } : {}),
    });
    if (inner.model) {
      const model = normalizeConfiguredModelCompat(inner.model);
      if (model !== inner.model) await inner.setModel(model);
    }

    // If specific tool names were requested (non-empty), set the active tools to the
    // requested builtin coding tools PLUS all extension/package tools, so installed
    // extensions stay usable in TianForge pi just like in the `pi` CLI.
    if (toolNames && toolNames.length > 0) {
      inner.setActiveToolsByName(withExtensionTools(inner, toolNames));
    }

    const wrapper = new AgentSessionWrapper(inner, subagents, snapshot ? async () => {
      const next = await resolveSkills();
      if (snapshot?.fingerprint === next?.fingerprint) return;
      return () => { snapshot = next; };
    } : undefined);
    if (snapshot) wrapper.botSkillReport = () => {
      if (!snapshot) return null;
      const installed = new Set(inner.resourceLoader.getSkills().skills.map(s => s.filePath));
      const { botId, role, fingerprint, enabled } = snapshot;
      const matches = enabled.length === installed.size && enabled.every(s => installed.has(s.filePath));
      return { botId, role, fingerprint, state: !matches ? "unavailable" : enabled.length ? "loaded" : "empty" };
    };
    wrapperRef = wrapper;
    void resolveProject(cwd).then(project => { wrapper.progressProjectRoot = project.projectRoot; }, () => {});
    // When all tools are disabled, send an empty system prompt (see
    // lib/empty-system-prompt.ts); pi would otherwise still render one.
    if (toolNames?.length === 0) {
      wrapper.setForceEmptySystemPrompt(true);
    }
    wrapper.start();
    // A Bot changes projects through its work sessions only.
    if (botId) await wrapper.confine(botWorkspace(botId));

    const realSessionId = inner.sessionId as string;
    const realSessionFile = inner.sessionFile as string | undefined;
    if (realSessionFile) cacheSessionPath(realSessionId, realSessionFile);

    wrapper.onDestroy(() => registry.delete(realSessionId));
    registry.set(realSessionId, wrapper);
    wrapper.beginExtensionBinding({ forceEmptySystemPrompt: toolNames?.length === 0 });

    return { session: wrapper, realSessionId };
  }).finally(() => locks.delete(sessionId));

  locks.set(sessionId, starting);
  return starting;
}
