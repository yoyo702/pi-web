// The Bot's machine runs only the Pi provider. The worker on the project machine
// runs the agent loop and all tools. No URLs, auth options or local tools are accepted.
import { setTimeout as delay } from "node:timers/promises";
import type { AssistantMessage, AssistantMessageEvent, Context, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { installAccountModelDiscovery, refreshAccountModelDiscovery } from "./account-model-discovery";
import { ownsPeer } from "./bot-peers";
import { getBot, patchWork, readWorks } from "./bot-store";
import { requireExecution } from "./bot-work-access";
import { BOT_WORK_ENDED, type BotModel } from "./bot-types";
import { HttpError } from "./http-error";

const refused = () => new HttpError(403, "Model forwarding is not enabled for this task");
const invalid = () => new HttpError(400, "Invalid model stream");
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_STREAMS = 16;
/** The session, its two sub-agents and a summary. */
const MAX_TASK_STREAMS = 4;
const PAGE = 384_000;
type Scope = { grantId: string; machine: string; botId: string; workId: string };

export function authorizedModel({ grantId, machine, botId, workId }: Scope): BotModel {
  if (!ownsPeer(grantId, machine)) throw refused();
  const bot = getBot(botId);
  if (!bot || bot.guest) throw refused();
  const work = readWorks(botId).find(w => w.id === workId);
  if (!work || work.machine?.id !== machine || work.modelSource !== "relay" || !work.relayWorkerId ||
      work.engine !== "pi" || work.once || work.adopted || work.stopWanted || work.pausedAt ||
      BOT_WORK_ENDED.has(work.status) || !work.model) throw refused();
  requireExecution(bot, work);
  const worker = bot.workers.find(w => w.id === work.relayWorkerId && w.engine === "pi");
  const selection = worker?.machineModels?.find(item => item.machineId === machine);
  if (!selection?.viaBot || !selection.model || selection.model.provider !== work.model.provider ||
      selection.model.modelId !== work.model.modelId) throw refused();
  return selection.model;
}

export async function resolvePiModel({ provider, modelId }: BotModel) {
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  const runtime = await ModelRuntime.create({ refreshOnCreate: false });
  await runtime.refresh({ allowNetwork: false });
  await installAccountModelDiscovery(runtime);
  if (provider === "openai-codex" && !runtime.getModel(provider, modelId))
    await refreshAccountModelDiscovery(runtime).catch(() => undefined);
  const model = runtime.getModel(provider, modelId);
  if (!model || !runtime.hasConfiguredAuth(provider)) throw new HttpError(409, "Model unavailable on the Bot machine");
  return { runtime, model };
}

// No diagnostics, raw responses, headers, or upstream error bodies on the wire.
function messageOf(m: AssistantMessage) {
  const { role, content, api, provider, model, usage, stopReason, timestamp, responseId } = m;
  return { role, content, api, provider, model, usage, stopReason, timestamp, responseId };
}

function encodeEvent(event: AssistantMessageEvent) {
  if (event.type === "error") throw new Error("Provider request failed");
  if (event.type === "done") return { ...event, message: messageOf(event.message) };
  if (event.type === "start") return { type: "start", partial: { ...messageOf(event.partial), content: [] } };
  // Sending the whole partial response for each token would be quadratic.
  const { partial, ...delta } = event;
  return event.type.endsWith("_start") ? { ...delta, block: partial.content[event.contentIndex] } : delta;
}

type Stream = {
  task: string; controller: AbortController; expires?: ReturnType<typeof setTimeout>;
  parts: Buffer[]; size: number; running: boolean; done: boolean; failed: boolean;
  output: Buffer[]; buffered: number; wake?: () => void; reading?: boolean;
};
declare global { var __botModelStreams: Map<string, Stream> | undefined }
const streams = globalThis.__botModelStreams ??= new Map<string, Stream>();

function close(key: string, stream: Stream) {
  if (streams.get(key) !== stream) return;
  streams.delete(key);
  clearTimeout(stream.expires);
  stream.controller.abort();
  stream.wake?.();
}

function renew(key: string, stream: Stream) {
  clearTimeout(stream.expires);
  // Polls last at most 4 seconds. A disconnected worker cannot leave a request running.
  stream.expires = setTimeout(() => close(key, stream), 25_000);
  stream.expires.unref?.();
}

async function generate(scope: Scope, stream: Stream, input: Buffer) {
  const { signal } = stream.controller;
  try {
    const { messages, reasoning, maxTokens } = JSON.parse(input.toString()) as Context & SimpleStreamOptions;
    if (!Array.isArray(messages) || !messages.length) throw invalid();
    const { runtime, model } = await resolvePiModel(authorizedModel(scope));
    signal.throwIfAborted();
    authorizedModel(scope);
    const options: SimpleStreamOptions = { signal };
    if (reasoning && ["off","minimal","low","medium","high","xhigh"].includes(reasoning)) options.reasoning = reasoning;
    if (typeof maxTokens === "number" && Number.isSafeInteger(maxTokens) && maxTokens > 0)
      options.maxTokens = Math.min(model.maxTokens, maxTokens);
    for await (const event of runtime.streamSimple(model, { messages }, options)) {
      signal.throwIfAborted();
      const bytes = Buffer.from(JSON.stringify(encodeEvent(event)) + "\n");
      if (stream.buffered + bytes.length > MAX_BYTES) throw invalid();
      stream.output.push(bytes);
      stream.buffered += bytes.length;
      if (event.type === "done") {
        const { botId, workId } = scope;
        const usage = readWorks(botId).find(w => w.id === workId)?.relayUsage;
        const tokens = event.message.usage.totalTokens;
        patchWork(botId, workId, { relayUsage: { calls: (usage?.calls ?? 0) + 1,
          tokens: (usage?.tokens ?? 0) + (Number.isSafeInteger(tokens) && tokens > 0 ? tokens : 0) } });
        stream.done = true;
      }
      stream.wake?.();
    }
  } catch { /* Provider errors can contain private request details. */ }
  finally {
    if (!stream.done) { stream.failed = true; stream.controller.abort(); }
    stream.wake?.();
  }
}

export async function handleModelRelay(grantId: string, from: unknown, input: Record<string, unknown>) {
  const { botId, workId, action, id } = input;
  const machine = (from as { id?: unknown })?.id;
  if (typeof machine !== "string" || typeof botId !== "string" || typeof workId !== "string") throw invalid();
  const scope = { grantId, machine, botId, workId };
  // A session and its sub-agents ask at the same time, each with a stream of its own.
  const task = JSON.stringify([grantId, machine, botId, workId]), key = JSON.stringify([task, id]);
  let stream = streams.get(key);
  if (action === "cancel") {
    if (stream) close(key, stream);
    return {};
  }
  const check = () => {
    try { return authorizedModel(scope); }
    catch (error) { if (stream) close(key, stream); throw error; }
  };
  const selection = check();
  if (action === "describe") {
    const { runtime, model } = await resolvePiModel(selection);
    if (!await runtime.getAuth(model, { signal: AbortSignal.timeout(10_000) }).catch(() => undefined)) throw refused();
    check();
    const { reasoning, input, contextWindow, maxTokens, cost } = model;
    return { provider: selection.provider, modelId: selection.modelId, reasoning, input, contextWindow, maxTokens, cost };
  }
  if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) throw invalid();
  if (action === "write") {
    if (typeof input.data !== "string" || !input.data.length || input.data.length > 550_000) throw invalid();
    if (!stream) {
      if (input.offset !== 0) throw invalid();
      if (streams.size >= MAX_STREAMS || [...streams.values()].filter(item => item.task === task).length >= MAX_TASK_STREAMS) throw new HttpError(429, "Model relay busy");
      stream = { task, controller: new AbortController(), parts: [], size: 0, running: false,
        done: false, failed: false, output: [], buffered: 0 };
      streams.set(key, stream);
    }
    if (stream.running || input.offset !== stream.size) throw invalid();
    renew(key, stream);
    const part = Buffer.from(input.data, "base64");
    if (!part.length || (stream.size += part.length) > MAX_BYTES || stream.parts.length >= 32) {
      close(key, stream);
      throw new HttpError(413, "Model request too large");
    }
    stream.parts.push(part);
    if (input.last === true) {
      stream.running = true;
      void generate(scope, stream, Buffer.concat(stream.parts));
      stream.parts = [];
    }
    return {};
  }
  if (action !== "read" || !stream || !stream.running || stream.reading) throw invalid();
  const active = stream;
  renew(key, active);
  active.reading = true;
  try {
    if (!active.output.length && !active.done && !active.failed) await new Promise<void>(resolve => {
      const timeout = setTimeout(resolve, 4000);
      active.wake = () => { clearTimeout(timeout); resolve(); };
    });
    // Coalesce fast deltas into one Hub response, without delaying the final event.
    if (active.buffered && !active.done && active.buffered < PAGE) await delay(45);
    check();
    if (active.failed || active.controller.signal.aborted) {
      close(key, active);
      throw new HttpError(409, "Model request failed on the Bot machine");
    }
    let length = 0, count = 0;
    while (count < active.output.length && length < PAGE) length += active.output[count++].length;
    const bytes = Buffer.concat(active.output.splice(0, count), length);
    const data = bytes.subarray(0, PAGE).toString("base64");
    if (length > PAGE) active.output.unshift(bytes.subarray(PAGE));
    active.buffered -= Math.min(length, PAGE);
    const done = active.done && !active.buffered;
    if (done) close(key, active);
    return { data, done };
  } finally { active.wake = undefined; active.reading = false; }
}
