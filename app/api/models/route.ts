import { stat } from "fs/promises";
import { resolve } from "path";
import { createAgentSessionServices, getAgentDir, ModelRuntime, type SettingsManager } from "@earendil-works/pi-coding-agent";
import { invalidateModelsCache, loadModelsWithCache, withModelRuntimeError, type ModelsData } from "@/lib/models-cache";
import { refreshModelCatalogIfDue } from "@/lib/model-catalog-refresh";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { pickerMetadata, normalizeConfiguredModelCompat, readModelsJson } from "@/lib/models-config-file";
import { traceOperation } from "@/lib/memory-attribution";
import { installAccountModelDiscovery, refreshAccountModelDiscovery } from "@/lib/account-model-discovery";
import type { ModelListEntry } from "@/lib/model-display";
import { botPiAgent } from "@/lib/bot-store";

export const dynamic = "force-dynamic";

const modelNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function compareModelEntries(
  a: { id: string; name: string; provider: string },
  b: { id: string; name: string; provider: string }
): number {
  return modelNameCollator.compare(a.name || a.id, b.name || b.id)
    || modelNameCollator.compare(a.provider, b.provider)
    || modelNameCollator.compare(a.id, b.id);
}

const THINKING_SUFFIXES = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function stripThinkingSuffix(modelRef: string): string {
  const trimmed = modelRef.trim();
  const colonIndex = trimmed.lastIndexOf(":");
  if (colonIndex === -1) return trimmed;
  const suffix = trimmed.substring(colonIndex + 1);
  return THINKING_SUFFIXES.has(suffix) ? trimmed.substring(0, colonIndex) : trimmed;
}

function filterByExactEnabledModels<T extends { id: string; provider: string }>(
  available: readonly T[],
  enabledModels: string[] | undefined,
): readonly T[] {
  if (!enabledModels || enabledModels.length === 0) return available;

  const refs = new Set(enabledModels.map(stripThinkingSuffix).filter(Boolean));
  const visible = available.filter((m) => refs.has(`${m.provider}/${m.id}`) || refs.has(m.id));
  return visible.length > 0 ? visible : available;
}

async function loadModels(cwd: string): Promise<ModelsData> {
  return traceOperation("models.load", () => loadModelsUntracked(cwd));
}

async function loadModelsUntracked(cwd: string): Promise<ModelsData> {
  let modelList: ModelListEntry[] = [];
  let defaultModel: { provider: string; modelId: string } | null = null;
  const agentDir = getAgentDir();
  const services = await createAgentSessionServices({ cwd, agentDir });
  await refreshAccountModelDiscovery(services.modelRuntime);
  const config = readModelsJson();
  const available = (await services.modelRuntime.getAvailable()).map((model) => normalizeConfiguredModelCompat(model, config));
  const modelError = services.modelRuntime.getError();
  const settings: SettingsManager = services.settingsManager;
  const enabledModels = settings.getEnabledModels();
  const enabled = filterByExactEnabledModels(available, enabledModels);
  const { visible, thinkingLevels, thinkingLevelMaps } = pickerMetadata(enabled, config);
  modelList = visible.map((m) => ({
    id: m.id,
    name: m.name,
    provider: m.provider,
    access: services.modelRuntime.isUsingOAuth(m.provider) ? "account" as const : "api" as const,
    ...(Number.isFinite(m.contextWindow) && m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}),
    ...(Number.isFinite(m.maxTokens) && m.maxTokens > 0 ? { maxTokens: m.maxTokens } : {}),
  })).sort(compareModelEntries);
  const models = Object.fromEntries(visible.map(m => [`${m.provider}:${m.id}`, m.name]));

  const provider = settings.getDefaultProvider();
  const modelId = settings.getDefaultModel();
  if (provider && modelId && visible.some((m) => m.provider === provider && m.id === modelId)) {
    defaultModel = { provider, modelId };
  }

  return withModelRuntimeError(
    { models, modelList, defaultModel, thinkingLevels, thinkingLevelMaps },
    modelError,
  );
}

const EMPTY_MODELS: ModelsData = {
  models: {},
  modelList: [],
  defaultModel: null,
  thinkingLevels: {},
  thinkingLevelMaps: {},
};

export async function GET(req: Request) {
  const requestedCwd = new URL(req.url).searchParams.get("cwd") || process.cwd();
  const cwd = resolve(requestedCwd);

  let cwdStat;
  try {
    cwdStat = await stat(cwd);
  } catch {
    return Response.json({ error: `Directory does not exist: ${cwd}` }, { status: 400 });
  }
  if (!cwdStat.isDirectory()) {
    return Response.json({ error: `Not a directory: ${cwd}` }, { status: 400 });
  }
  const allowedRoots = await getAllowedFileRoots();
  if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
    return Response.json({ error: "Access denied" }, { status: 403 });
  }

  try {
    await refreshModelCatalogIfDue(async () => {
      const signal = AbortSignal.timeout(15_000);
      const runtime = await ModelRuntime.create({ signal, refreshOnCreate: false });
      await installAccountModelDiscovery(runtime);
      const result = await runtime.refresh({
        allowNetwork: true,
        force: true,
        signal,
      });
      invalidateModelsCache();
      return !result.aborted && result.errors.size === 0;
    });
    const data = await loadModelsWithCache(cwd, () => loadModels(cwd));
    // New chats of a Bot start with the model chosen in its settings, which can change without the cache noticing.
    const chosen = botPiAgent(cwd)?.model;
    return Response.json(chosen && data.modelList.some((model) => model.provider === chosen.provider && model.id === chosen.modelId) ? { ...data, defaultModel: chosen } : data);
  } catch {
    return Response.json(EMPTY_MODELS);
  }
}
