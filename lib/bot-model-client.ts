// Pi's worker process has no Hub socket. Only serialized transcript messages and
// two generation controls cross that boundary. All execution stays on this host.
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { Api, AssistantMessage, AssistantMessageEvent, Model, TranscriptContext, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { callMachine } from "./bot-peers";
import { getBot, readWorks, sessionIndex } from "./bot-store";
import type { WorkOwner } from "./bot-session-skills";
import type { BotModel } from "./bot-types";
import { webProcess } from "./pi-web-process";
import { HttpError } from "./http-error";

export const RELAY_PROVIDER = "tianforge-hub";
type Address = { machine: { id: string; name: string }; botId: string; workId: string };
type Packet = Record<string, unknown>;
type Description = BotModel & Pick<Model<Api>, "contextWindow" | "maxTokens" | "reasoning" | "input" | "cost">;
const unavailable = () => new HttpError(409, "Bot model relay unavailable", { code: "worker_relay_unavailable" });

export function modelCall({ machine, botId, workId }: Address, packet: Packet) {
  return callMachine(machine, "pi-relay", { ...packet, botId, workId }, 18_000);
}
function call(address: Address, packet: Packet) {
  const host = webProcess();
  return host ? host.call("modelCall", [address, packet]) : modelCall(address, packet);
}

// Rebuild the SDK's shared partial from compact deltas. Final tool arguments
// always come from the provider's toolcall_end/done, never from partial JSON.
export async function relayEvents(address: Address, context: TranscriptContext, options: SimpleStreamOptions,
  push: (event: AssistantMessageEvent) => void) {
  const id = randomUUID(), signal = options.signal;
  const cancel = () => { void call(address, { action: "cancel", id }).catch(() => {}); };
  signal?.throwIfAborted();
  signal?.addEventListener("abort", cancel, { once: true });
  let completed = false;
  try {
    const bytes = Buffer.from(JSON.stringify({
      messages: context.messages, reasoning: options.reasoning, maxTokens: options.maxTokens,
    }));
    if (bytes.length > 8 * 1024 * 1024) throw unavailable();
    for (let offset = 0; offset < bytes.length; offset += 384_000) {
      signal?.throwIfAborted();
      const part = bytes.subarray(offset, offset + 384_000);
      await call(address, { action: "write", id, offset, data: part.toString("base64"), last: offset + part.length === bytes.length });
    }
    const decoder = new StringDecoder();
    let pending = "", partial: AssistantMessage | undefined;
    while (!completed) {
      signal?.throwIfAborted();
      const { data, done } = await call(address, { action: "read", id }) as { data: string; done: boolean };
      signal?.throwIfAborted();
      const lines = (pending + decoder.write(Buffer.from(data, "base64"))).split("\n");
      pending = lines.pop()!;
      if (pending.length > 8 * 1024 * 1024) throw unavailable();
      for (const line of lines) {
        const event = JSON.parse(line) as AssistantMessageEvent & { block?: AssistantMessage["content"][number] };
        if (event.type === "start") partial = event.partial;
        else if (event.type === "done") completed = true;
        else if ("contentIndex" in event && partial) {
          const i = event.contentIndex;
          if (event.block) partial.content[i] = event.block;
          const block = partial.content[i];
          if (event.type === "text_delta" && block?.type === "text") block.text += event.delta;
          if (event.type === "thinking_delta" && block?.type === "thinking") block.thinking += event.delta;
          if (event.type === "text_end" && block?.type === "text") block.text = event.content;
          if (event.type === "thinking_end" && block?.type === "thinking") block.thinking = event.content;
          if (event.type === "toolcall_end") partial.content[i] = event.toolCall;
          event.partial = partial;
        } else throw unavailable();
        push(event);
      }
      if (done !== completed) throw unavailable();
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    if (!completed && !signal?.aborted) cancel();
  }
}

export async function installWorkerRelay(runtime: ModelRuntime, sessionId: string, owner?: WorkOwner) {
  const botId = owner?.botId ?? sessionIndex().withBot({ id: sessionId }).bot?.id;
  if (!botId) return;
  const guest = getBot(botId)?.guest;
  if (!guest) return;
  const work = readWorks(botId).find(w => owner ? w.id === owner.workId : w.sessionId === sessionId);
  if (work?.modelSource !== "relay") return;
  if (!work.model || work.adopted || work.takeover || work.engine !== "pi" || sessionIndex().taken(sessionId)) throw unavailable();
  const address = { machine: guest.machine, botId: guest.botId, workId: work.id };
  const description = await call(address, { action: "describe" }).catch(() => { throw unavailable(); }) as Description;
  if (description.provider !== work.model.provider || description.modelId !== work.model.modelId) throw unavailable();
  const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
  const { reasoning, input, cost, contextWindow, maxTokens } = description;
  const id = description.provider + "/" + description.modelId;
  runtime.registerProvider(RELAY_PROVIDER, {
    name: "TianForge Hub", api: RELAY_PROVIDER, baseUrl: "https://hub.invalid", apiKey: "local-transport",
    models: [{ id, name: id, reasoning, input, cost, contextWindow, maxTokens }],
    streamSimple(model, context, options = {}) {
      const stream = createAssistantMessageEventStream();
      void relayEvents(address, context, options, event => stream.push(event)).catch(() => {
        const reason = options.signal?.aborted ? "aborted" : "error";
        stream.push({ type: "error", reason, error: {
          role: "assistant", content: [], api: model.api, provider: model.provider, model: id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: reason, errorMessage: "Bot model relay unavailable", timestamp: Date.now(),
        } });
      }).finally(() => stream.end());
      return stream;
    },
  });
  const model = runtime.getModel(RELAY_PROVIDER, id);
  if (!model) throw unavailable();
  return model;
}
