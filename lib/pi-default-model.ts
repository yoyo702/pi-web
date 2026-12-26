import type { Base64ImageAttachment } from "@/lib/image-attachments";
import type { SideTurn } from "@/lib/btw-context";
import { streamSimple, type AssistantMessage } from "@earendil-works/pi-ai/compat";
import { createAgentSessionServices, getAgentDir } from "@earendil-works/pi-coding-agent";
import { badRequest, HttpError } from "./http-error";
import { normalizeConfiguredModelCompat } from "./models-config-file";
import { installAccountModelDiscovery } from "./account-model-discovery";

const MODEL_TIMEOUT_MS = 30_000;

function assistantText(message: AssistantMessage): string {
  return message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
}

/**
 * Sends a prompt to the selected model (defaulting to Pi settings) and returns
 * its text. `purpose` finishes "Set a default … before <purpose>" in errors.
 */
export async function completeWithDefaultModel(cwd: string, input: {
  prompt: string;
  maxTokens: number;
  purpose: string;
  history?: SideTurn[];
  model?: { provider: string; id: string };
  images?: Base64ImageAttachment[];
  onText?: (delta: string) => void;
  signal?: AbortSignal;
}): Promise<{ text: string; provider: string; modelId: string }> {
  const services = await createAgentSessionServices({ cwd, agentDir: getAgentDir() });
  await installAccountModelDiscovery(services.modelRuntime);
  const provider = input.model?.provider ?? services.settingsManager.getDefaultProvider();
  const modelId = input.model?.id ?? services.settingsManager.getDefaultModel();
  if (!provider || !modelId) throw badRequest(`Set a default provider and model in Pi settings before ${input.purpose}`);
  const configured = services.modelRuntime.getModel(provider, modelId);
  if (!configured) throw badRequest(`Model is unavailable: ${provider}/${modelId}`);
  const model = normalizeConfiguredModelCompat(configured);
  if (input.images?.length && !model.input.includes("image")) throw badRequest("Choose a model with image support.");
  const resolved = await services.modelRuntime.getAuth(model);
  if (!resolved?.auth.apiKey) throw badRequest(`No API key configured for the model provider: ${provider}`);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), MODEL_TIMEOUT_MS);
  try {
    input.signal?.throwIfAborted();
    const stream = streamSimple(model, {
      messages: [
        ...(input.history ?? []).flatMap(({ question, answer }) => [
          { role: "user" as const, timestamp: Date.now(), content: question },
          {
            role: "assistant", timestamp: Date.now(), api: model.api, provider: model.provider, model: model.id,
            content: [{ type: "text", text: answer }], stopReason: "stop",
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          } satisfies AssistantMessage,
        ]),
        { role: "user", timestamp: Date.now(), content: input.images?.length ? [
          { type: "text", text: input.prompt },
          ...input.images.map(({ data, mimeType }) => ({ type: "image" as const, data, mimeType })),
        ] : input.prompt },
      ],
    }, {
      apiKey: resolved.auth.apiKey,
      ...(model.reasoning ? { reasoning: "low" as const } : {}),
      headers: resolved.auth.headers,
      maxTokens: input.maxTokens,
      timeoutMs: MODEL_TIMEOUT_MS,
      maxRetries: 0,
      cacheRetention: "none",
      signal: input.signal ? AbortSignal.any([controller.signal, input.signal]) : controller.signal,
    });
    if (input.onText) {
      for await (const event of stream) {
        if (event.type === "text_delta" && event.delta) input.onText(event.delta);
      }
    }
    const message = await stream.result();
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      throw new HttpError(502, message.errorMessage ?? (controller.signal.aborted ? "The model did not answer in time" : "Model returned an error"));
    }
    const text = assistantText(message);
    if (!text) throw new HttpError(502, "Model returned an empty answer");
    return { text, provider, modelId };
  } finally {
    clearTimeout(timeout);
  }
}
