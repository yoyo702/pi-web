"use strict"; // Sub-agents a Codex thread spawned, followed through the app-server events of one runtime.

// Finished agents listed per runtime: the newest are kept.
const MAX_AGENTS = 20;
const TEXT_LIMIT = 200;
// A repeated action still counts as activity; it is published at most this often.
const TOUCH_MS = 30_000;
// A running agent silent this long no longer keeps its runtime up.
const QUIET_MS = 30 * 60_000;
const AGENT_STATUS = { pendingInit: "running", running: "running", completed: "completed", errored: "failed", interrupted: "interrupted", shutdown: "interrupted" };
const ACTIVITY_STATUS = { started: "running", interacted: "running", completed: "completed", interrupted: "interrupted" };

function clip(text) {
  const line = String(text ?? "").replace(/\s+/g, " ").trim();
  return line.length > TEXT_LIMIT ? `${line.slice(0, TEXT_LIMIT - 1)}…` : line;
}
// spawn_agent prompts can come back encrypted; those are not shown.
function taskText(prompt) { return typeof prompt === "string" && prompt && !/^gAAAA[\w-]{40,}={0,2}$/.test(prompt.trim()) ? clip(prompt) : ""; }
function pathName(path) { return typeof path === "string" ? path.split("/").filter(Boolean).at(-1) || "" : ""; }
function modelFields(value, source, previous = {}) {
  if (source === "configured" && previous.modelSource === "reported") return {};
  const model = typeof value?.model === "string" && value.model.trim() ? clip(value.model) : undefined;
  const effort = typeof value?.reasoningEffort === "string" && value.reasoningEffort.trim() ? clip(value.reasoningEffort) : undefined;
  const provider = typeof value?.modelProvider === "string" ? clip(value.modelProvider) : undefined;
  return { ...(model ? { model, modelSource: source, ...(model !== previous.model ? { thinkingLevel: undefined, thinkingSource: undefined, provider } : {}), ...(provider ? { provider } : {}) } : {}), ...(effort ? { thinkingLevel: effort, thinkingSource: source } : {}) };
}
// What a sub-agent is doing, from the item it started or finished.
function itemActivity(item, done) {
  if (item?.type === "commandExecution") return item.command ? `Running ${clip(item.command)}` : "Running a command";
  if (item?.type === "fileChange") {
    const files = (item.changes ?? []).map((change) => pathName(change?.path)).filter(Boolean);
    return files.length ? `Editing ${files.slice(0, 3).join(", ")}${files.length > 3 ? ` +${files.length - 3}` : ""}` : "Editing files";
  }
  if (item?.type === "mcpToolCall" || item?.type === "dynamicToolCall") return `Using ${item.tool || item.server || "a tool"}`;
  if (item?.type === "webSearch") return "Searching the web";
  if (item?.type === "reasoning") return "Thinking";
  if (item?.type === "agentMessage" && done && item.text) return clip(item.text);
  return null;
}

/**
 * Follows the sub-agents of `parentThreadId` (and theirs). `observe` takes
 * every app-server message of the runtime and returns whether the list
 * changed; `isChild` tells a sub-agent thread's own events apart.
 */
function createSubAgents(parentThreadId, now = Date.now) {
  const agents = new Map();
  // `updatedAt`: the agent's last event. Returns whether anything shown changed.
  const upsert = (id, patch) => {
    if (typeof id !== "string" || !id || id === parentThreadId) return false;
    const previous = agents.get(id);
    const time = now();
    const next = { id, status: "running", startedAt: time, ...previous, ...patch, updatedAt: time };
    agents.set(id, next);
    if (!previous) return true;
    return JSON.stringify({ ...previous, updatedAt: 0 }) !== JSON.stringify({ ...next, updatedAt: 0 }) || time - previous.updatedAt >= TOUCH_MS;
  };
  const isChild = (threadId) => typeof threadId === "string" && threadId !== parentThreadId && agents.has(threadId);
  function observe(message) {
    const params = message?.params ?? {};
    if (message?.method === "thread/started") {
      const thread = params.thread;
      // Only agents the model spawned: not guardian reviews, compaction or memory threads.
      const spawn = thread?.source?.subAgent?.thread_spawn;
      if (!thread?.id || !spawn || (thread.parentThreadId !== parentThreadId && !agents.has(thread.parentThreadId))) return false;
      const name = thread.agentNickname || spawn.agent_nickname || pathName(spawn.agent_path);
      return upsert(thread.id, { ...(name ? { name: clip(name) } : {}), ...modelFields(thread, "configured", agents.get(thread.id)) });
    }
    if (isChild(params.threadId)) {
      if (message.method === "turn/started") return upsert(params.threadId, { status: "running" });
      if (message.method === "turn/completed") {
        const turn = params.turn ?? {};
        const status = turn.error || turn.status === "failed" ? "failed" : turn.status === "interrupted" ? "interrupted" : "completed";
        return upsert(params.threadId, { status, ...(turn.error?.message ? { activity: clip(turn.error.message) } : {}) });
      }
      if (message.method === "item/started" || message.method === "item/completed") {
        const activity = itemActivity(params.item, message.method === "item/completed");
        return activity ? upsert(params.threadId, { activity }) : false;
      }
      return false;
    }
    const item = params.item;
    if (message?.method !== "item/started" && message?.method !== "item/completed") return false;
    let changed = false;
    if (item?.type === "subAgentActivity") {
      // The nickname from thread/started wins over the task path.
      const name = !agents.get(item.agentThreadId)?.name && pathName(item.agentPath);
      const status = ACTIVITY_STATUS[item.kind];
      changed = upsert(item.agentThreadId, { ...(name ? { name } : {}), ...(status ? { status } : {}), ...modelFields(item, "reported", agents.get(item.agentThreadId)) });
    } else if (item?.type === "collabAgentToolCall" && (item.senderThreadId === parentThreadId || agents.has(item.senderThreadId))) {
      const spawned = item.tool === "spawnAgent";
      for (const id of item.receiverThreadIds ?? []) {
        if (!spawned && !agents.has(id)) continue;
        const state = item.agentsStates?.[id];
        const status = AGENT_STATUS[state?.status];
        const task = spawned && !agents.has(id) && taskText(item.prompt);
        const patch = { ...(task ? { task } : {}), ...(status ? { status } : {}), ...(state?.message ? { activity: clip(state.message) } : {}), ...(spawned ? modelFields(item, "configured", agents.get(id)) : {}) };
        changed = upsert(id, patch) || changed;
      }
    }
    return changed;
  }
  /** Drops finished agents when the parent starts a new turn. */
  function pruneFinished() {
    let changed = false;
    for (const [id, agent] of agents) if (agent.status !== "running") { agents.delete(id); changed = true; }
    return changed;
  }
  const quietAt = () => Math.max(0, ...[...agents.values()].filter((agent) => agent.status === "running").map((agent) => agent.updatedAt + QUIET_MS));
  const running = () => quietAt() > now();
  // Running first, then the most recently updated.
  const list = () => [...agents.values()].map((agent) => ({ ...agent, name: agent.name || `Agent ${agent.id.slice(0, 8)}` })).sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || b.updatedAt - a.updatedAt).slice(0, MAX_AGENTS);
  return { observe, isChild, pruneFinished, running, quietAt, list };
}

module.exports = { createSubAgents };
