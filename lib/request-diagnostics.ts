import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SimpleStreamOptions } from "@earendil-works/pi-ai";

type PayloadHook = NonNullable<SimpleStreamOptions["onPayload"]>;
export interface FailedRequestMessage {
  timestamp: number;
  provider: string;
  model: string;
}
export interface RequestDiagnostic extends FailedRequestMessage {
  version: 1;
  capturedAt: number;
  error: string;
  payload: unknown;
  truncated: boolean;
}

const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 100;
const secretKey = /^(?:authorization|proxy-authorization|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|password|client[_-]?secret|cookie|set-cookie)$/i;
const directory = (agentDir: string) => process.env.PI_WEB_REQUEST_DIAGNOSTICS_DIR || join(agentDir, "request-diagnostics");
const filename = (sessionId: string, message: FailedRequestMessage) => createHash("sha256")
  .update(JSON.stringify([sessionId, message.timestamp, message.provider, message.model])).digest("hex") + ".json";

/** Snapshot only the provider body, after extension edits. Never retain headers or image bytes. */
export function snapshotRequestPayload(payload: unknown): { payload: unknown; truncated: boolean } {
  let budget = 2 * 1024 * 1024;
  let nodes = 0;
  let truncated = false;
  const seen = new WeakSet<object>();
  const visit = (value: unknown, depth = 0, field = ""): unknown => {
    if (++nodes > 40_000 || budget <= 0 || depth > 64) { truncated = true; return "[Truncated]"; }
    if (typeof value === "string") {
      if (/^data:[^;,]+;base64,/i.test(value)) return "[Image/file bytes omitted]";
      const bytes = Buffer.byteLength(value);
      if (bytes > budget) {
        const prefix = Buffer.from(value).subarray(0, budget).toString("utf8");
        budget = 0; truncated = true;
        return prefix + "\n[Truncated]";
      }
      budget -= bytes;
      return value;
    }
    if (value === null || typeof value === "boolean" || typeof value === "number") return value;
    if (typeof value !== "object") return null;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return "[Binary bytes omitted]";
    if (seen.has(value)) { truncated = true; return "[Repeated/circular object omitted]"; }
    seen.add(value);
    try {
      const record = value as Record<string, unknown>;
      if (record.type === "base64" && typeof record.data === "string") return { ...Object.fromEntries(Object.entries(record).filter(([key]) => key === "type" || key === "media_type")), data: "[Image/file bytes omitted]" };
      const output: Record<string, unknown> | unknown[] = Array.isArray(value) ? [] : Object.create(null);
      for (const [key, item] of Object.entries(record)) {
        if (budget <= 0 || nodes >= 40_000) { truncated = true; break; }
        budget -= Buffer.byteLength(key) + 8;
        const imageData = key === "data" && (field === "inlineData" || field === "inline_data" || record.type === "image" || record.type === "input_image");
        const next = secretKey.test(key) ? "[Redacted]" : imageData ? "[Image/file bytes omitted]" : visit(item, depth + 1, key);
        if (Array.isArray(output)) output.push(next);
        else output[key] = next;
      }
      return output;
    } finally { seen.delete(value); }
  };
  const result = visit(payload);
  return { payload: result, truncated };
}

function prune(dir: string) {
  const files = readdirSync(dir).filter((name) => /^[a-f0-9]{64}\.json$/.test(name)).map((name) => {
    const path = join(dir, name);
    const stat = statSync(path);
    return { path, size: stat.size, modified: stat.mtimeMs };
  }).sort((a, b) => b.modified - a.modified);
  let bytes = 0;
  files.forEach((file, index) => {
    if (index >= MAX_FILES || bytes + file.size > MAX_TOTAL_BYTES) rmSync(file.path, { force: true });
    else bytes += file.size;
  });
}

function save(agentDir: string, sessionId: string, diagnostic: RequestDiagnostic) {
  const dir = directory(agentDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, filename(sessionId, diagnostic));
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const text = JSON.stringify(diagnostic);
    if (Buffer.byteLength(text) > MAX_FILE_BYTES) return;
    writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
    prune(dir);
  } finally { rmSync(temporary, { force: true }); }
}

export function readRequestDiagnostic(agentDir: string, sessionId: string, message: FailedRequestMessage): RequestDiagnostic | null {
  try {
    const file = join(directory(agentDir), filename(sessionId, message));
    if (statSync(file).size > MAX_FILE_BYTES) return null;
    const value = JSON.parse(readFileSync(file, "utf8")) as RequestDiagnostic;
    return value.version === 1 && value.timestamp === message.timestamp && value.provider === message.provider
      && value.model === message.model && typeof value.error === "string" && Number.isFinite(value.capturedAt)
      && typeof value.truncated === "boolean" && "payload" in value ? value : null;
  } catch { return null; }
}

/** One bounded in-flight snapshot; only failed requests are written to private storage. */
export function createRequestDiagnostics(session: { sessionId: string; agent?: { onPayload?: PayloadHook } }, agentDir: string) {
  let pending: { capturedAt: number; provider: string; model: string; payload: unknown; truncated: boolean } | null = null;
  let installed: PayloadHook | undefined;
  let previous: PayloadHook | undefined;
  return {
    install() {
      const agent = session.agent;
      if (!agent || agent.onPayload === installed && installed) return;
      previous = agent.onPayload;
      const original = previous;
      installed = async (payload, model) => {
        pending = null;
        let replacement;
        try { replacement = await original?.(payload, model); }
        catch (cause) { pending = null; throw cause; }
        try {
          pending = { ...snapshotRequestPayload(replacement === undefined ? payload : replacement), capturedAt: Date.now(), provider: model.provider, model: model.id };
        } catch { /* Diagnostics must never change whether a request succeeds. */ }
        return replacement;
      };
      agent.onPayload = installed;
    },
    observe(event: { type: string; message?: unknown }) {
      if (event.type === "agent_start" || event.type === "turn_start" || event.type === "agent_end") pending = null;
      if (event.type !== "message_end") return;
      const message = event.message as Partial<FailedRequestMessage> & { role?: string; stopReason?: string; errorMessage?: string } | undefined;
      if (message?.role !== "assistant") return;
      const snapshot = pending;
      pending = null;
      if (message.stopReason !== "error" || !message.errorMessage || !snapshot || !Number.isFinite(message.timestamp)
        || snapshot.provider !== message.provider || snapshot.model !== message.model) return;
      try { save(agentDir, session.sessionId, { version: 1, ...snapshot, timestamp: message.timestamp!, error: message.errorMessage.slice(0, 16_000) }); }
      catch { console.warn("[request-diagnostics] Could not save failed request", { sessionId: session.sessionId }); }
    },
    dispose() {
      pending = null;
      const agent = session.agent;
      if (agent && agent.onPayload === installed) agent.onPayload = previous;
    },
  };
}
