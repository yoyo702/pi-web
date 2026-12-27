import { buildSessionProjection, calculateContextTokens, convertToLlm, estimateTokens, type SessionEntry, type SessionProjection } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionUsageDetails, RequestUsage } from "./session-usage";
import { usageNumber } from "./session-usage";
import { estimateModelContextTokens } from "./context-token-estimate";

type Assistant = Extract<AgentMessage, { role: "assistant" }> & { piWebUsage?: { version?: number; requestMs?: number; contextWindow?: number } };

function requestUsage(message: Assistant): RequestUsage {
  const raw = message.usage;
  const known = raw && [raw.input, raw.output, raw.cacheRead, raw.cacheWrite].some((n) => (usageNumber(n) ?? 0) > 0);
  const input = known ? usageNumber(raw.input) : null;
  const output = known ? usageNumber(raw.output) : null;
  const cacheRead = known ? usageNumber(raw.cacheRead) : null;
  const cacheWrite = known ? usageNumber(raw.cacheWrite) : null;
  const inputTotal = input !== null && cacheRead !== null && cacheWrite !== null ? input + cacheRead + cacheWrite : null;
  const requestMs = message.piWebUsage?.version === 1 ? usageNumber(message.piWebUsage.requestMs) : null;
  const successful = message.stopReason !== "error" && message.stopReason !== "aborted";
  return {
    input, output, cacheRead, cacheWrite, requestMs,
    cacheHitPercent: inputTotal && cacheRead !== null ? cacheRead / inputTotal * 100 : null,
    outputPerSecond: successful && requestMs && output !== null ? output / requestMs * 1000 : null,
    model: message.model, provider: message.provider, status: message.stopReason ?? "unknown",
  };
}

/** Later system/loadout updates and context edits invalidate earlier measurements. */
function contextTokens(projection: SessionProjection, branch: SessionEntry[], model: SessionProjection["model"]) {
  let invalidatedAt = -1;
  for (let i = 0; i < branch.length; i++) {
    const entry = branch[i];
    if (entry.type === "context_edit" || entry.type === "compaction" || (entry.type === "message" && entry.message.role === "system")) invalidatedAt = i;
  }
  const positions = new Map(branch.map((entry, index) => [entry.id, index]));
  let tokens = estimateModelContextTokens(projection.messages.filter((message) => message.role === "system"));
  let source: "usage" | "estimate" = "estimate";
  for (const projected of projection.entries) {
    for (const message of convertToLlm(projected.messages)) {
      if (message.role === "system") continue;
      if (message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted"
        && model && message.provider === model.provider && message.model === model.modelId
        && message.usage && (positions.get(projected.sourceEntry.id) ?? -1) > invalidatedAt
        && [message.usage.input, message.usage.output, message.usage.cacheRead, message.usage.cacheWrite].every((value) => usageNumber(value) !== null)
        && calculateContextTokens(message.usage) > 0) {
        tokens = calculateContextTokens(message.usage);
        source = "usage";
      } else tokens += estimateTokens(message);
    }
  }
  return { tokens, source };
}

/** Exact branch traversal. Missing parents/cycles are unavailable, never another branch's data. */
export function readSessionUsage(entries: SessionEntry[], leafId: string | null): SessionUsageDetails | null {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const branch: SessionEntry[] = [];
  const seen = new Set<string>();
  let id = leafId;
  while (id) {
    const entry = byId.get(id);
    if (!entry || seen.has(id)) return null;
    seen.add(id);
    branch.push(entry);
    id = entry.parentId;
  }
  branch.reverse();
  const trend: (number|null)[] = [];
  const models = new Map<string,NonNullable<SessionUsageDetails["models"]>[number]>();
  for(const entry of branch){
    if(entry.type!=="message" || entry.message.role!=="assistant") continue;
    const msg=entry.message as Assistant;
    const request=requestUsage(msg);
    const {input,output,cacheRead,cacheWrite}=request;
    const total=input===null||output===null||cacheRead===null||cacheWrite===null ? null : input+output+cacheRead+cacheWrite;
    trend.push(total);
    const name=msg.provider+" / "+msg.model;
    const row=models.get(name)??{name,requests:0,tokens:0,cost:0};
    const cost=total===null ? null : usageNumber(msg.usage?.cost?.total);
    row.requests++;
    row.tokens=total===null||row.tokens===null?null:row.tokens+total;
    row.cost=cost===null||row.cost===null?null:row.cost+cost;
    models.set(name,row);
  }
  const projection = buildSessionProjection(entries, leafId);
  const lastAssistant = branch.findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
  const lastRequest = lastAssistant?.type === "message" ? requestUsage(lastAssistant.message as Assistant) : null;
  let userIndex = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type === "message" && entry.message.role === "user") { userIndex = i; break; }
  }
  const requests = userIndex >= 0 ? branch.slice(userIndex + 1).flatMap((entry) => entry.type === "message" && entry.message.role === "assistant" ? [requestUsage(entry.message as Assistant)] : []) : [];
  const sum = (key: "input" | "output" | "cacheRead" | "cacheWrite" | "requestMs") => requests.every((request) => request[key] !== null) ? requests.reduce((total, request) => total + request[key]!, 0) : null;
  const compaction = branch.findLast((entry) => entry.type === "compaction");
  const compactionRecord = compaction && branch.findLast((entry) => entry.type === "custom" && entry.customType === "pi-web-compaction-usage" && (entry.data as { compactionId?: string })?.compactionId === compaction.id);
  const model = projection.model ?? (lastRequest ? { provider: lastRequest.provider, modelId: lastRequest.model } : null);
  const modelMessage = branch.findLast((entry) => entry.type === "message" && entry.message.role === "assistant" && entry.message.provider === model?.provider && entry.message.model === model.modelId);
  const metadata = modelMessage?.type === "message" ? (modelMessage.message as Assistant).piWebUsage : undefined;
  const window = metadata?.version === 1 ? usageNumber(metadata.contextWindow) : null;
  return {
    leafId, trend:trend.slice(-32), models:[...models.values()],
    context: { ...contextTokens(projection, branch, model), model, contextWindow: window && window > 0 ? window : null, windowSource: window && window > 0 ? "recorded" : null },
    lastRequest,
    lastTurn: userIndex >= 0 ? {
      requests: requests.length,
      measuredRequests: requests.filter((request) => request.input !== null).length,
      input: requests.length ? sum("input") : null,
      output: requests.length ? sum("output") : null,
      cacheRead: requests.length ? sum("cacheRead") : null,
      cacheWrite: requests.length ? sum("cacheWrite") : null,
      requestMs: requests.length ? sum("requestMs") : null,
    } : null,
    compaction: compaction?.type === "compaction" ? { tokensBefore: usageNumber(compaction.tokensBefore), estimatedTokensAfter: compactionRecord?.type === "custom" && (compactionRecord.data as { version?: number })?.version === 1 ? usageNumber((compactionRecord.data as { estimatedTokensAfter?: number }).estimatedTokensAfter) : null } : null,
  };
}
