import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { convertToLlm, estimateTokens } from "@earendil-works/pi-coding-agent";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";

/** Estimate only provider-facing messages, replaying system sections and tool deltas once. */
export function estimateModelContextTokens(messages: AgentMessage[]): number {
  const converted = convertToLlm(messages);
  const system = getCurrentSystemMessage(converted);
  let tokens = system ? estimateTokens(system) : 0;
  for (const message of converted) if (message.role !== "system") tokens += estimateTokens(message);
  return tokens;
}
