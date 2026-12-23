import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { normalizeResolvedModelCompat, type ModelCompatDefinition } from "./model-compat";

// Route handlers and live sessions may run in separate Next module bundles.
declare global {
  var __piModelsConfigRevision: number | undefined;
}

export function modelsConfigRevision() {
  return globalThis.__piModelsConfigRevision ?? 0;
}

export function markModelsConfigSaved() {
  globalThis.__piModelsConfigRevision = modelsConfigRevision() + 1;
}

export function getModelsPath(): string {
  return join(getAgentDir(), "models.json");
}

export function readModelsJson(): Record<string, unknown> {
  const path = getModelsPath();
  if (!existsSync(path)) return { providers: {} };
  const text = readFileSync(path, "utf8");
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch (error) {
    // Never treat a broken file as empty: the settings UI would show no
    // providers and its next Save would overwrite the user's file.
    throw new Error(`${path} is not valid JSON (${error instanceof Error ? error.message : String(error)}). Fix or remove it, then reload.`);
  }
}

/** Use the original custom definition, before the SDK substitutes its generic 128k/16k limits. */
export function normalizeConfiguredModelCompat<T extends ModelCompatDefinition & { provider: string }>(model: T, config = readModelsJson()): T {
  const providers = config.providers as Record<string, { api?: string; models?: ModelCompatDefinition[] }> | undefined;
  const provider = providers?.[model.provider];
  const definition = provider?.models?.find((entry) => entry.id === model.id);
  return normalizeResolvedModelCompat(model, definition, provider?.api);
}

// Visibility belongs to the picker. Existing sessions still resolve hidden models.
export function isHiddenModel(config: Record<string, unknown>, provider: string, id: string): boolean {
  const providers = config.providers as Record<string, { models?: { id: string; piWebHidden?: boolean }[] }> | undefined;
  return providers?.[provider]?.models?.some(model => model.id === id && model.piWebHidden === true) ?? false;
}

export function pickerMetadata<T extends Parameters<typeof getSupportedThinkingLevels>[0]>(
  enabled: readonly T[], config: Record<string, unknown>,
) {
  const thinkingLevels: Record<string, string[]> = {};
  const thinkingLevelMaps: Record<string, Record<string, string | null>> = {};
  for (const model of enabled) {
    const key = `${model.provider}:${model.id}`;
    thinkingLevels[key] = getSupportedThinkingLevels(model);
    if (model.thinkingLevelMap) thinkingLevelMaps[key] = model.thinkingLevelMap;
  }
  const visible = enabled.filter(m => !isHiddenModel(config, m.provider, m.id));
  return { visible, thinkingLevels, thinkingLevelMaps };
}
