export interface ModelCompatDefinition {
  id: string;
  api?: string;
  reasoning?: boolean;
  input?: readonly string[];
  contextWindow?: number;
  maxTokens?: number;
  compat?: object;
  thinkingLevelMap?: Record<string, string | null>;
}

/** Fill only omitted limits for exact, documented model IDs. Explicit relay caps win. */
export function normalizeModelCompat<T extends ModelCompatDefinition>(model: T, providerApi?: string): T {
  const api = model.api ?? providerApi;
  const claude = api === "anthropic-messages" && /^claude-(?:opus-4-8|(?:opus|sonnet)-5-[56])(?:-\d{8})?$/.test(model.id);
  const gpt = (api === "openai-responses" || api === "openai-completions") && /^gpt-5\.5(?:-\d{4}-\d{2}-\d{2})?$/.test(model.id);
  if (!claude && !gpt) return model;
  const limits = {
    ...model,
    contextWindow: model.contextWindow ?? (gpt ? 1_050_000 : 1_000_000),
    maxTokens: model.maxTokens ?? 128_000,
  };
  if (!claude) return { ...limits, reasoning: model.reasoning ?? true };
  return {
    ...limits,
    reasoning: true,
    compat: { ...model.compat, forceAdaptiveThinking: true, supportsTemperature: false },
    thinkingLevelMap: {
      ...model.thinkingLevelMap,
      off: null,
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "high",
    },
  };
}

/** SDK-resolved custom models already contain generic defaults. Consult their raw definition. */
export function normalizeResolvedModelCompat<T extends ModelCompatDefinition>(model: T, definition?: ModelCompatDefinition, providerApi?: string): T {
  if (!definition || definition.id !== model.id) return normalizeModelCompat(model);
  const configured = normalizeModelCompat(definition, providerApi ?? model.api);
  return normalizeModelCompat({
    ...model,
    ...(configured.contextWindow !== undefined ? { contextWindow: configured.contextWindow } : {}),
    ...(configured.maxTokens !== undefined ? { maxTokens: configured.maxTokens } : {}),
    ...(configured.input !== undefined ? { input: configured.input } : {}),
    ...(configured.thinkingLevelMap !== undefined ? { thinkingLevelMap: configured.thinkingLevelMap } : {}),
    ...(configured.reasoning !== undefined ? { reasoning: configured.reasoning } : {}),
  });
}
