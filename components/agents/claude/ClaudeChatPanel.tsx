"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { claudeActivity, claudeConversationItems, type ClaudeRecord } from "@/lib/agents/claude-conversation";
import { formatRunDuration } from "@/lib/run-duration";
import { useNow } from "@/hooks/useNow";
import type { ChatDraftImage } from "@/lib/draft-store";
import { streamFailure } from "@/lib/agents/stream-failure";
import type { ClaudePermissionMode } from "@/lib/workspace/tabs";
import type { ClaudeForkTarget } from "../../workspace/WorkspaceActions";
import type { CodexConversationItem } from "@/lib/agents/codex-conversation";
import { CodexAssistantThread, type SlashCommand } from "../codex/CodexAssistantThread";
import { ClaudeAgentContext, ClaudeAgentSteps, isAgentTool, type ClaudeAgentProgress } from "./ClaudeAgentSteps";
import { ClaudePermissionCard, type ClaudePermissionAnswer, type ClaudePermissionRequest } from "./ClaudePermissionCard";
import { CLAUDE_CHAT_PERMISSION_OPTIONS } from "@/lib/chat-permissions";
import { CLAUDE_MODEL_OPTIONS, claudeModelLabel, claudeModelMenuLabel, type ClaudeModelOption } from "@/lib/agents/claude-models";

type ClaudeEvent = ClaudeRecord & { piRuntime?: string; runtimeId?: string; request_id?: string; request?: ClaudePermissionRequest["request"]; requestId?: string; permissionMode?: string; model?: string; interrupted?: boolean; error?: string; code?: string; compacting?: boolean; commands?: SlashCommand[]; models?: ClaudeModelOption[]; defaultModel?: string | null; tool_use_id?: string; description?: string; last_tool_name?: string; status?: string; usage?: { tool_uses?: number; duration_ms?: number } };
type Runtime = { runtimeId: string; running: boolean; compacting?: boolean; model: string | null; permissionMode: string | null; process: boolean; requests: ClaudePermissionRequest[]; agents?: ClaudeEvent[] };
type ChatRead = { session?: { id: string; title: string | null; created?: boolean }; history?: ClaudeRecord[]; cursor?: number | null; events?: ClaudeEvent[]; runtime?: Runtime | null; terminal?: { terminalId: string } | null; external?: ExternalClaude[] };
type ApiError = { error?: string; code?: string; external?: ExternalClaude[] };
// A `claude` outside pi-web (a terminal on this computer) with the session open.
type ExternalClaude = { pid: number; name: string | null; status: string | null };
// Who else has the session open: a pi-web terminal, or Claude outside pi-web.
type Conflict = { kind: "terminal" } | { kind: "external"; processes: ExternalClaude[] };

const PERMISSION_OPTIONS = CLAUDE_CHAT_PERMISSION_OPTIONS;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isPermissionMode = (value: unknown): value is ClaudePermissionMode => PERMISSION_OPTIONS.some((option) => option.value === value);
const post = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
async function failure(response: Response, fallback: string) {
  const data = await response.json().catch(() => ({})) as ApiError;
  return Object.assign(new Error(data.error || fallback), { code: data.code, external: data.external });
}

/**
 * A Claude Code session driven by a server-side `claude --print` process
 * (server/agents/claude-chat-runtime.cjs). The transcript is loaded in pages;
 * live events arrive on the chat's SSE stream and replay from `after`.
 * Without a session, the first message creates one: empty, or a copy of
 * `forkOf` (Claude only forks while starting a turn).
 * Slash commands come from Claude (a probe per workspace, then each spawn's
 * `pi/commands`); an Agent tool call shows its sub-agent's steps.
 */
/** How long the turn has run, and how long Claude has been quiet once that passes 10s. Ticks on its own so the thread does not re-render every second. */
function TurnClock({ startedAt, lastEventAt }: { startedAt: number; lastEventAt: number }) {
  const now = useNow();
  const quiet = now - lastEventAt;
  return <>{formatRunDuration(now - startedAt)}{quiet >= 10_000 ? ` · last update ${formatRunDuration(quiet)} ago` : ""}</>;
}

export function ClaudeChatPanel({ sessionId: initialSessionId, cwd, sessionName, model: initialModel, permissionMode: initialPermissionMode, workspaceTabId, forkOf, onCreated, onFork, onOpenFile, onStatusChange, onConfigurationChange }: { sessionId: string | null; cwd: string; sessionName?: string; model: string; permissionMode: ClaudePermissionMode; workspaceTabId: string; forkOf?: { sessionId: string; at?: string }; onCreated?: (tabId: string, cwd: string, sessionId: string, title: string) => void; onFork?: (target: ClaudeForkTarget) => void; onOpenFile?: (filePath: string) => void; onStatusChange?: (tabId: string, status: "idle" | "running" | "approval") => void; onConfigurationChange?: (tabId: string, configuration: { model?: string; permissionMode?: ClaudePermissionMode }) => void }) {
  const [sessionId, setSessionId] = useState(initialSessionId);
  const [title, setTitle] = useState(sessionName ?? "");
  const [history, setHistory] = useState<ClaudeRecord[]>([]);
  const [cursor, setCursor] = useState<number | null>(null);
  const [events, setEvents] = useState<ClaudeEvent[]>([]);
  // The latest progress of background agents still running when the chat loaded.
  const [runtimeAgents, setRuntimeAgents] = useState<ClaudeEvent[]>([]);
  const [pending, setPending] = useState<ClaudeRecord[]>([]);
  const [requests, setRequests] = useState<ClaudePermissionRequest[]>([]);
  const [running, setRunning] = useState(false);
  const [sending, setSending] = useState(false);
  const [connection, setConnection] = useState<"loading" | "connected" | "reconnecting" | "failed">(initialSessionId ? "loading" : "connected");
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [model, setModel] = useState(initialModel);
  const [reportedModel, setReportedModel] = useState<string | null>(null);
  const [permissionMode, setPermissionMode] = useState<ClaudePermissionMode>(initialPermissionMode);
  const [notice, setNotice] = useState("");
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [commands, setCommands] = useState<SlashCommand[]>([]);
  // Claude's own model list (aliases with the IDs they point to), per folder.
  const [models, setModels] = useState<ClaudeModelOption[]>(CLAUDE_MODEL_OPTIONS);
  const [defaultModel, setDefaultModel] = useState<string | null>(null);
  const [compacting, setCompacting] = useState(false);
  // Sequence numbers restart with each chat runtime on the server.
  const runtimeIdRef = useRef("");
  const lastSeqRef = useRef(0);
  // The snapshot predates the session file (a new chat or fork): reload it
  // after the first turn, when Claude has written the file.
  const createdRef = useRef(false);

  const runState = requests.length ? "approval" : running || sending ? "running" : "idle";
  // When the turn started and when Claude last sent anything, for the
  // activity line: a tool can run for minutes without output.
  const [turnStartedAt, setTurnStartedAt] = useState<number | null>(null);
  const [lastEventAt, setLastEventAt] = useState(0);
  useEffect(() => {
    if (runState !== "running") { setTurnStartedAt(null); return; }
    const started = Date.now();
    setTurnStartedAt(started); setLastEventAt(started);
  }, [runState]);
  useEffect(() => { onStatusChange?.(workspaceTabId, runState); }, [onStatusChange, runState, workspaceTabId]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 3_500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const adoptPermissionMode = useCallback((mode: unknown) => {
    // "Allow for session" can switch the live mode; keep it for the next message.
    if (!isPermissionMode(mode)) return;
    setPermissionMode((current) => {
      if (current !== mode) onConfigurationChange?.(workspaceTabId, { permissionMode: mode });
      return mode;
    });
  }, [onConfigurationChange, workspaceTabId]);

  useEffect(() => {
    const abort = new AbortController();
    void fetch(`/api/claude/chat/commands?${new URLSearchParams({ cwd })}`, { cache: "no-store", signal: abort.signal })
      .then(async (response) => {
        if (!response.ok) return;
        const data = await response.json() as { commands?: SlashCommand[]; models?: ClaudeModelOption[]; defaultModel?: string | null };
        setCommands(data.commands ?? []);
        if (data.models?.length) setModels(data.models);
        setDefaultModel(data.defaultModel ?? null);
      })
      .catch(() => undefined);
    return () => abort.abort();
  }, [cwd]);

  const apply = useCallback((event: ClaudeEvent) => {
    if (event.type === "user") setRunning(true);
    else if (event.type === "pi/commands" && event.commands) {
      setCommands(event.commands);
      if (event.models?.length) setModels(event.models);
      if (event.defaultModel !== undefined) setDefaultModel(event.defaultModel);
    }
    else if (event.type === "result") {
      setRunning(false); setRequests([]); setCompacting(false);
      if (event.interrupted) setNotice("Turn interrupted");
      if (createdRef.current) { createdRef.current = false; setReloadKey((key) => key + 1); }
    } else if (event.type === "pi/closed" || event.type === "pi/stopped") {
      setRunning(false); setRequests([]); setCompacting(false);
      if (event.type === "pi/closed") setError((current) => current ?? ((event.code === "fork_failed" || event.code === "session_changed") && event.error ? event.error : "Claude exited. Send a message to start it again."));
    } else if (event.type === "control_request" && event.request_id && event.request) {
      const request = { request_id: event.request_id, request: event.request };
      setRequests((current) => [...current.filter((item) => item.request_id !== request.request_id), request]);
    } else if (event.type === "pi/resolved") setRequests((current) => current.filter((item) => item.request_id !== event.requestId));
    else if (event.type === "system") {
      if (event.subtype === "status" && typeof event.compacting === "boolean") setCompacting(event.compacting);
      if (event.model) setReportedModel(event.model);
      adoptPermissionMode(event.permissionMode);
    }
  }, [adoptPermissionMode]);

  useEffect(() => {
    if (!sessionId) return;
    let closed = false;
    let source: EventSource | null = null;
    const probe = new AbortController();
    runtimeIdRef.current = ""; lastSeqRef.current = 0;
    setConnection("loading"); setConflict(null);
    const connect = () => {
      const params = new URLSearchParams({ cwd });
      if (runtimeIdRef.current && lastSeqRef.current) params.set("after", `${runtimeIdRef.current}:${lastSeqRef.current}`);
      const url = `/api/claude/chat/${encodeURIComponent(sessionId)}/events?${params}`;
      source = new EventSource(url);
      source.onopen = () => { setConnection("connected"); setError((current) => current?.includes("connection") ? null : current); };
      source.onmessage = (raw) => {
        let event: ClaudeEvent;
        try { event = JSON.parse(raw.data) as ClaudeEvent; } catch { return; }
        // Events were missed: the runtime was replaced (it stopped while idle
        // and another chat opened it) or they fell out of its buffer. The
        // snapshot has the finished records and the live state.
        if (event.type === "pi/reset") { source?.close(); setReloadKey((key) => key + 1); return; }
        if (event.type === "pi/connected") {
          if (runtimeIdRef.current && event.runtimeId !== runtimeIdRef.current) { source?.close(); setReloadKey((key) => key + 1); return; }
          runtimeIdRef.current = event.runtimeId ?? "";
          return;
        }
        if (event.piSeq && event.piSeq <= lastSeqRef.current) return;
        if (event.piSeq) lastSeqRef.current = event.piSeq;
        setLastEventAt(Date.now());
        apply(event);
        // Deltas are superseded by the finished records once the turn ends.
        setEvents((current) => event.type === "result" ? [...current.filter((item) => item.type !== "stream_event"), event] : [...current, event]);
      };
      source.onerror = () => {
        if (source?.readyState === EventSource.CLOSED) {
          setConnection("failed"); setError("Claude chat disconnected.");
          void streamFailure(url, probe.signal).then((failure) => {
            if (closed || !failure) return;
            setError(`Claude chat disconnected: ${failure.message}`);
          });
          return;
        }
        setConnection("reconnecting"); setError("Claude chat connection interrupted; retrying…");
      };
    };
    void fetch(`/api/claude/chat/${encodeURIComponent(sessionId)}?${new URLSearchParams({ cwd })}`, { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw await failure(response, `History request failed (${response.status})`);
        return await response.json() as ChatRead;
      })
      .then((data) => {
        if (closed) return;
        createdRef.current = Boolean(data.session?.created);
        if (data.session?.title) setTitle((current) => current || data.session?.title || "");
        setHistory(data.history ?? []);
        setCursor(data.cursor ?? null);
        const initial = data.events ?? [];
        setEvents(initial);
        setRuntimeAgents(data.runtime?.agents ?? []);
        runtimeIdRef.current = data.runtime?.runtimeId ?? "";
        lastSeqRef.current = Math.max(0, ...initial.map((event) => event.piSeq ?? 0));
        setRunning(Boolean(data.runtime?.running));
        setCompacting(Boolean(data.runtime?.compacting));
        setRequests(data.runtime?.requests ?? []);
        if (data.runtime?.model) setReportedModel(data.runtime.model);
        if (data.runtime?.process) adoptPermissionMode(data.runtime.permissionMode);
        setConflict(data.terminal ? { kind: "terminal" } : data.external?.length ? { kind: "external", processes: data.external } : null);
        connect();
      })
      .catch((cause) => { if (!closed) { setConnection("failed"); setError(cause instanceof Error ? cause.message : "Unable to load the Claude session"); } });
    return () => { closed = true; probe.abort(); source?.close(); };
  }, [adoptPermissionMode, apply, cwd, reloadKey, sessionId]);

  const items = useMemo(() => {
    const seen = new Set([...history, ...events].flatMap((record) => record.type === "user" && record.uuid ? [record.uuid] : []));
    return claudeConversationItems([...history, ...events, ...pending.filter((record) => !seen.has(record.uuid ?? ""))]);
  }, [events, history, pending]);

  // Sub-agent records and progress streamed in this runtime, by Agent tool
  // call (starting from the background agents' progress, whose events may be
  // dropped from a long runtime's buffer). An agent still running when the
  // process ends was stopped with it. Streamed deltas leave both unchanged,
  // so open steps don't re-render.
  const agentEvents = useMemo(() => [...runtimeAgents, ...events.filter((event) => event.parentToolUseId || event.type === "pi/closed" || event.type === "pi/stopped" || event.type === "system" && event.tool_use_id && event.subtype?.startsWith("task_"))], [events, runtimeAgents]);
  const agentEventsRef = useRef(agentEvents);
  const stableAgentEvents = agentEvents.length === agentEventsRef.current.length && agentEvents.every((event, index) => event === agentEventsRef.current[index]) ? agentEventsRef.current : agentEvents;
  useEffect(() => { agentEventsRef.current = stableAgentEvents; }, [stableAgentEvents]);
  const agents = useMemo(() => {
    const live = new Map<string, ClaudeRecord[]>();
    const progress = new Map<string, ClaudeAgentProgress>();
    for (const event of stableAgentEvents) {
      if (event.parentToolUseId) {
        const records = live.get(event.parentToolUseId);
        if (records) records.push(event); else live.set(event.parentToolUseId, [event]);
      } else if (event.type === "pi/closed" || event.type === "pi/stopped") {
        for (const [id, state] of progress) if (!state.status || state.status === "running") progress.set(id, { ...state, status: "stopped" });
      } else if (event.tool_use_id) {
        const previous = progress.get(event.tool_use_id);
        progress.set(event.tool_use_id, { description: event.description ?? previous?.description, lastTool: event.last_tool_name ?? previous?.lastTool, status: event.status ?? previous?.status, toolUses: event.usage?.tool_uses ?? previous?.toolUses, durationMs: event.usage?.duration_ms ?? previous?.durationMs });
      }
    }
    return { sessionId, cwd, live, progress, onOpenFile };
  }, [cwd, onOpenFile, sessionId, stableAgentEvents]);
  const agentSteps = useCallback((item: CodexConversationItem) => item.kind === "toolCall" && isAgentTool(item.toolName) ? <ClaudeAgentSteps toolUseId={item.id} done={item.done} /> : null, []);

  const loadEarlier = useCallback(async () => {
    if (!sessionId || cursor === null) return;
    setLoadingEarlier(true);
    try {
      const response = await fetch(`/api/claude/chat/${encodeURIComponent(sessionId)}?${new URLSearchParams({ cwd, before: String(cursor) })}`, { cache: "no-store" });
      if (!response.ok) throw await failure(response, "Unable to load earlier messages");
      const data = await response.json() as ChatRead;
      setHistory((current) => [...(data.history ?? []), ...current]);
      setCursor(data.cursor ?? null);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Unable to load earlier messages"); }
    finally { setLoadingEarlier(false); }
  }, [cursor, cwd, sessionId]);

  const send = useCallback(async (textOverride?: string, images: ChatDraftImage[] = []): Promise<boolean> => {
    const text = textOverride?.trim() ?? "";
    if ((!text && !images.length) || connection !== "connected") return false;
    const uuid = crypto.randomUUID();
    setSending(true); setError(null);
    // The transcript keeps an `image` block per image, before the text.
    const content = images.length ? [...images.map(() => ({ type: "image" })), ...(text ? [{ type: "text", text }] : [])] : text;
    setPending((current) => [...current, { type: "user", uuid, pending: true, message: { role: "user", content } }]);
    const body = { cwd, text, images: images.map((image) => `data:${image.mimeType};base64,${image.data}`), uuid, model, permissionMode };
    try {
      if (!sessionId) {
        // The first message of a new chat creates the session.
        const response = await post("/api/claude/chat", forkOf ? { ...body, fork: forkOf } : body);
        if (!response.ok) throw await failure(response, forkOf ? "Unable to fork the Claude session" : "Unable to start a Claude chat");
        const data = await response.json() as { sessionId: string };
        const name = forkOf && title ? title : text.replace(/\s+/g, " ").slice(0, 60) || "Image";
        setTitle(name); setSessionId(data.sessionId);
        onCreated?.(workspaceTabId, cwd, data.sessionId, name);
        return true;
      }
      const response = await post(`/api/claude/chat/${encodeURIComponent(sessionId)}/send`, body);
      if (!response.ok) throw await failure(response, "Unable to send the message to Claude");
      // `running` follows the runtime's `user` event, which precedes this answer.
      return true;
    } catch (cause) {
      setPending((current) => current.filter((record) => record.uuid !== uuid));
      const { code, external } = cause as { code?: string; external?: ExternalClaude[] };
      if (code === "terminal_owns_session") setConflict({ kind: "terminal" });
      else if (code === "external_owns_session") setConflict({ kind: "external", processes: external ?? [] });
      else setError(cause instanceof Error ? cause.message : "Unable to send the message to Claude");
      return false;
    } finally { setSending(false); }
  }, [connection, cwd, forkOf, model, onCreated, permissionMode, sessionId, title, workspaceTabId]);

  // `at`: fork from that prompt, leaving it (as a draft) and what follows out.
  const fork = useCallback((at?: string, draft?: string) => {
    if (!sessionId) return;
    // The browser never gets image data: a forked prompt's images are attached again by hand.
    const forkDraft = draft?.split("\n").filter((line) => line !== "[Image]").join("\n").trim();
    onFork?.({ sessionId, sessionName: title || "Claude Chat", cwd, permissionMode, ...(model ? { model } : {}), ...(at ? { at } : {}), ...(forkDraft ? { draft: forkDraft } : {}) });
  }, [cwd, model, onFork, permissionMode, sessionId, title]);
  // Any saved prompt but the session's first (nothing precedes it).
  const forkPoints = useMemo(() => {
    const points = new Map<string, string>();
    let first = cursor === null;
    for (const item of items) {
      if (item.kind !== "message" || item.role !== "user" || item.pending) continue;
      if (!first && UUID.test(item.id)) points.set(item.id, item.id);
      first = false;
    }
    return points;
  }, [cursor, items]);

  const stop = useCallback(async () => {
    if (!sessionId) return;
    const response = await post(`/api/claude/chat/${encodeURIComponent(sessionId)}/interrupt`, { cwd }).catch(() => null);
    if (response && !response.ok) {
      const cause = await failure(response, "Unable to stop the current turn");
      if ((cause as { code?: string }).code === "no_active_turn") setRunning(false);
      else setError(cause.message);
    }
  }, [cwd, sessionId]);

  const answer = useCallback(async (requestId: string, value: ClaudePermissionAnswer) => {
    if (!sessionId) return;
    const response = await post(`/api/claude/chat/${encodeURIComponent(sessionId)}/respond`, { cwd, requestId, ...value }).catch(() => null);
    if (response?.ok) { setRequests((current) => current.filter((item) => item.request_id !== requestId)); return; }
    const cause = response ? await failure(response, "Unable to answer Claude") : new Error("Unable to answer Claude");
    if ((cause as { code?: string }).code === "approval_expired") { setRequests((current) => current.filter((item) => item.request_id !== requestId)); setError("That request is no longer pending."); }
    else setError(cause.message);
  }, [cwd, sessionId]);

  const claim = useCallback(async () => {
    if (!sessionId) return;
    const external = conflict?.kind === "external";
    // Closing Claude elsewhere ends whatever it is doing there.
    if (external && !window.confirm("Close Claude on this computer and continue here? A reply it is writing there stops.")) return;
    setSending(true);
    try {
      const response = await post(`/api/claude/chat/${encodeURIComponent(sessionId)}/claim`, { cwd, external });
      if (!response.ok) throw await failure(response, external ? "Unable to close Claude on this computer" : "Unable to stop the terminal");
      setConflict(null); setError(null); setReloadKey((key) => key + 1);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Unable to stop the terminal"); }
    finally { setSending(false); }
  }, [conflict, cwd, sessionId]);

  // A live Claude switches at once, mid-turn included; otherwise (or when
  // Claude refuses, as for bypass) the next message restarts it in this mode.
  const changePermissionMode = async (value: ClaudePermissionMode) => {
    setPermissionMode(value);
    onConfigurationChange?.(workspaceTabId, { permissionMode: value });
    const label = PERMISSION_OPTIONS.find((option) => option.value === value)?.label ?? value;
    let applied = false;
    if (sessionId) {
      try {
        const response = await post(`/api/claude/chat/${encodeURIComponent(sessionId)}/permission-mode`, { cwd, permissionMode: value });
        applied = response.ok && ((await response.json()) as { applied?: boolean }).applied === true;
      } catch { /* applies to the next message */ }
    }
    setNotice(applied ? `Permission mode changed to ${label}` : `Permission mode changed to ${label} · applies to the next message`);
  };
  const modelLabel = claudeModelLabel(model, reportedModel, models, defaultModel);
  const modelOptions = useMemo(() => [...models, ...(model && !models.some((option) => option.id === model) ? [{ id: model, label: model }] : [])].map((option) => ({ id: option.id, label: claudeModelMenuLabel(option) })), [model, models]);
  return <section style={{ height: "100%", display: "flex", flexDirection: "column", background: "var(--bg)" }}>
    <header style={{ display: "flex", alignItems: "center", gap: 8, padding: "9px 12px", borderBottom: "1px solid var(--border)", background: "var(--bg-panel)", color: "var(--text-muted)", fontSize: 12 }}>
      <span style={{ minWidth: 0, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}><strong style={{ color: "var(--text)" }}>Claude Chat{title ? ` · ${title}` : !sessionId ? " · New chat" : ""}</strong><span title={cwd}> · {cwd}</span></span>
      {cursor !== null && <button type="button" onClick={() => void loadEarlier()} disabled={loadingEarlier} style={buttonStyle}>{loadingEarlier ? "Loading…" : "Load earlier"}</button>}
    </header>
    {conflict ? <div role="alert" data-testid="claude-session-conflict" style={{ padding: "7px 10px", color: "#fbbf24", fontSize: 12 }}>
      {conflict.kind === "terminal" ? "This session is open in a Claude terminal. Stop the terminal to continue here." : `This session is open in Claude on this computer${conflict.processes.some((process) => process.status === "busy") ? " and it is working" : ""}. Its conversation and this one would split; close it there, or close it from here to continue.`}
      <button type="button" onClick={() => void claim()} disabled={sending} style={{ ...buttonStyle, marginLeft: 8 }}>{conflict.kind === "terminal" ? "Stop terminal" : "Close it and continue here"}</button>
    </div> : !sessionId && forkOf && !error ? <div style={{ padding: "7px 10px", color: "var(--text-muted)", fontSize: 12 }}>
      {forkOf.at ? "Your first message starts a fork with the conversation before the chosen message." : "Your first message starts a fork with a copy of the whole conversation."} The original session is left unchanged.
    </div> : error && <div role="alert" style={{ padding: "7px 10px", color: "#fca5a5", fontSize: 12 }}>{error}{connection === "failed" ? <button type="button" onClick={() => { setError(null); setReloadKey((key) => key + 1); }} style={{ ...buttonStyle, marginLeft: 8 }}>Reconnect</button> : null}</div>}
    <div style={{ flex: 1, minHeight: 0 }}><ClaudeAgentContext.Provider value={agents}>
      <CodexAssistantThread
        items={items}
        // Base64 grows it to the API's 5 MB image limit.
        maxImageBytes={3_750_000}
        running={runState !== "idle"}
        loaded={connection !== "loading"}
        requestCards={requests.map((request, index) => <ClaudePermissionCard key={request.request_id} request={request} position={index + 1} total={requests.length} onAnswer={(requestId, value) => void answer(requestId, value)} />)}
        canSteer={false}
        slashCommands={commands}
        toolDetail={agentSteps}
        permissionOptions={PERMISSION_OPTIONS}
        cwd={cwd}
        draftKey={`claude:${sessionId ?? workspaceTabId}`}
        modelLabel={modelLabel}
        modelValue={model}
        modelOptions={modelOptions}
        modelMenuRequest={0}
        customModel
        livePermissions
        reasoningEffort=""
        serviceTier=""
        approvalPolicy={permissionMode}
        approvalLabel={PERMISSION_OPTIONS.find((option) => option.value === permissionMode)?.label ?? permissionMode}
        statusLabel={connection !== "connected" ? connection === "reconnecting" ? "Reconnecting" : connection === "loading" ? "Loading" : "Offline" : runState === "approval" ? "Approval" : runState === "running" ? "Working" : "Ready"}
        activityLabel={compacting ? "Compacting the conversation…" : runState === "running" && turnStartedAt ? claudeActivity(items) : undefined}
        activityDetail={!compacting && runState === "running" && turnStartedAt ? <TurnClock startedAt={turnStartedAt} lastEventAt={lastEventAt} /> : undefined}
        noticeLabel={notice || undefined}
        forkDisabled={!sessionId || runState !== "idle" || connection !== "connected"}
        forkPoints={forkPoints}
        onModelToggle={() => undefined}
        onModelChange={(value) => { setModel(value); setReportedModel(null); onConfigurationChange?.(workspaceTabId, { model: value || undefined }); setNotice(value ? `Model changed to ${claudeModelLabel(value, null, models)} · applies to the next message` : "Using the default model on the next message"); }}
        onReasoningEffortChange={() => undefined}
        onServiceTierChange={() => undefined}
        onApprovalPolicyChange={(value) => { if (isPermissionMode(value)) void changePermissionMode(value); }}
        onFork={onFork && sessionId ? () => fork() : undefined}
        onForkFrom={onFork ? fork : undefined}
        onSend={send}
        onSteer={async () => "queue"}
        onStop={stop}
        onOpenFile={onOpenFile}
      />
    </ClaudeAgentContext.Provider></div>
  </section>;
}
const buttonStyle: React.CSSProperties = { border: "1px solid var(--border)", background: "var(--bg-hover)", borderRadius: 6, color: "var(--text)", padding: "5px 10px", cursor: "pointer" };
