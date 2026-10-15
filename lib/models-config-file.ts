import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { normalizeResolvedModelCompat, type ModelCompatDefinition } from "./model-compat";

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
