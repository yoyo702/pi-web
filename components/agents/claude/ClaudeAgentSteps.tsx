"use client";

import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import type { CodexConversationItem } from "@/lib/agents/codex-conversation";
import { claudeConversationItems, type ClaudeRecord } from "@/lib/agents/claude-conversation";
import { AgentItem } from "../../messages/AgentItem";
import { formatRunDuration } from "@/lib/run-duration";
import { SubAgentModel } from "../../SubAgentModel";
import { readSubAgentModel } from "@/lib/sub-agent-model";

export type ClaudeAgentProgress = { updatedAt?: number; description?: string; lastTool?: string; status?: string; toolUses?: number; durationMs?: number };
export type ClaudeAgentSources = { sessionId: string | null; cwd: string; live: Map<string, ClaudeRecord[]>; progress: Map<string, ClaudeAgentProgress>; onOpenFile?: (path: string) => void };
export const ClaudeAgentContext = createContext<ClaudeAgentSources>({ sessionId: null, cwd: "", live: new Map(), progress: new Map() });

export const isAgentTool = (name: string) => name === "Agent" || name === "Task";

/**
 * A sub-agent's steps under its Agent tool call: the records Claude streamed
 * for it (`parentToolUseId`) merged with its saved transcript, loaded when
 * opened, as it uses more tools (a background agent's records are not
 * streamed) and when it finishes. Sub-agent records are one block each, so
 * they are keyed by uuid; its prompt is the tool input and is left out.
 * A background agent's tool call ends at once; its task events (`progress`)
 * tell whether it still runs.
 */
export function ClaudeAgentSteps({ toolUseId, done, requestedModel }: { toolUseId: string; done: boolean; requestedModel?: unknown }) {
  const scope = useWorkspaceScope();
  const { fetch } = scope;

  const { sessionId, cwd, live, progress, onOpenFile } = useContext(ClaudeAgentContext);
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState<ClaudeRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const liveRecords = live.get(toolUseId);
  const state = progress.get(toolUseId);
  const running = state ? !state.status || state.status === "running" : !done;
  const model = useMemo(() => {
    const records = (running ? [...saved ?? [], ...liveRecords ?? []] : [...liveRecords ?? [], ...saved ?? []]).slice(-200);
    const child = records.reverse().find((record) => (record.type === "assistant" && record.message?.model && record.message.model !== "<synthetic>") || (record.type === "stream_event" && record.event?.message?.model && record.event.message.model !== "<synthetic>"));
    const reported = child?.message?.model ?? child?.event?.message?.model;
    return readSubAgentModel(reported ? { modelId: reported } : {}, { model: requestedModel });
  }, [saved, liveRecords, requestedModel, running]);
  const toolUses = state?.toolUses;

  useEffect(() => {
    if (!open || !sessionId) return;
    const abort = new AbortController();
    void fetch(`/api/claude/chat/${encodeURIComponent(sessionId)}/agents/${encodeURIComponent(toolUseId)}?${new URLSearchParams({ cwd })}`, { cache: "no-store", signal: abort.signal })
      .then(async (response) => {
        const data = await response.json().catch(() => ({})) as { records?: ClaudeRecord[]; error?: string; code?: string };
        if (response.ok) { setSaved(data.records ?? []); setError(null); }
        else if (data.code === "not_found") { setSaved([]); setError(null); }
        else setError(data.error || "Unable to load the agent's steps");
      })
      .catch(() => { if (!abort.signal.aborted) setError("Unable to load the agent's steps"); });
    return () => abort.abort();
  }, [cwd, fetch, open, running, sessionId, toolUseId, toolUses]);

  const items = useMemo(() => {
    if (!open) return [];
    const records = new Map<string, ClaudeRecord>();
    for (const record of [...saved ?? [], ...liveRecords ?? []]) {
      if (!record.uuid) continue;
      const content = record.message?.content;
      if (record.type === "user" && !(Array.isArray(content) && content.some((block) => block.type === "tool_result"))) continue;
      records.set(record.uuid, { ...record, parentToolUseId: undefined, piBlockIndex: 0, message: { ...record.message, id: record.uuid } });
    }
    return claudeConversationItems([...records.values(), ...running ? [] : [{ type: "result" }]]);
  }, [liveRecords, open, running, saved]);

  const failed = !running && state?.status !== undefined && state.status !== "completed";
  const summary = [running ? state?.lastTool ? `Running ${state.lastTool}` : "Running" : state?.status === "completed" ? "Done" : "", toolUses ? `${toolUses} tool use${toolUses === 1 ? "" : "s"}` : "", state?.durationMs ? formatRunDuration(state.durationMs) : "", failed ? state?.status : ""].filter(Boolean).join(" · ");
  return <div className="claude-agent-steps" data-state={running ? "running" : failed ? "failed" : "done"}>
    <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
      <span>{open ? "▾" : "▸"} Agent steps</span>{running && <span className="claude-agent-steps-pulse" aria-hidden />}{summary && <small>{summary}</small>}
    </button>
    <SubAgentModel info={model} />
    {open && <div className="claude-agent-steps-body">
      {error && <p role="alert">{error}</p>}
      {!error && !items.length && <p>{saved === null && sessionId ? "Loading…" : "Steps are not available for this agent."}</p>}
      {items.filter((item) => item.kind === "command" || item.kind === "toolCall" || item.kind === "notice" || (item.kind === "message" && item.role === "assistant"))
        .map((item) => <AgentItem key={item.id} item={item} cwd={cwd} onOpenFile={onOpenFile} detail={nested} />)}
    </div>}
  </div>;
}
const nested = (item: CodexConversationItem) => item.kind === "toolCall" && isAgentTool(item.toolName) ? <ClaudeAgentSteps toolUseId={item.id} done={item.done} requestedModel={item.input.model} /> : null;
