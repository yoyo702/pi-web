import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Credential, Model, Api, Provider, RefreshModelsContext } from "@earendil-works/pi-ai";
import { getAgentDir, type ModelRuntime } from "@earendil-works/pi-coding-agent";

const PROVIDER = "openai-codex";
// Codex catalog protocol compatibility, independent of Pi's package version.
const CODEX_CATALOG_VERSION = "0.177.3";
// Bump when cached metadata changes meaning. Older entries remain usable offline.
const CACHE_VERSION = `${CODEX_CATALOG_VERSION}:max-context-v1`;
const TTL_MS = 5 * 60_000;
const RETRY_MS = 60_000;
const MAX_ACCOUNTS = 16;
const MAX_BYTES = 2 * 1024 * 1024;
type CatalogModel = Pick<Model<Api>, "id" | "name" | "input" | "reasoning" | "thinkingLevelMap" | "contextWindow" | "maxTokens">;
type Entry = { version?: string; checkedAt: number; models: CatalogModel[] };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function positive(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 2_000_000 ? value : fallback;
}

/** Keep only bounded model metadata; never retain instructions or raw provider responses. */
export function parseAccountModels(body: unknown): CatalogModel[] {
  const raw = record(body).models;
  if (!Array.isArray(raw) || raw.length > 1000) throw new Error("Invalid account model catalog");
  const models = new Map<string, CatalogModel>();
  for (const value of raw) {
    const item = record(value);
    if (item.visibility !== "list" || item.supported_in_api === false) continue;
    if (typeof item.slug !== "string" || !/^[\w.:-]{1,200}$/.test(item.slug)) continue;
    const efforts = Array.isArray(item.supported_reasoning_levels)
      ? new Set(item.supported_reasoning_levels.map((level) => record(level).effort)) : new Set();
    const thinkingLevelMap: NonNullable<Model<Api>["thinkingLevelMap"]> = {};
    for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const) {
      const effort = level === "off" ? "none" : level === "minimal" ? "low" : level;
      thinkingLevelMap[level] = efforts.has(effort) ? effort : null;
    }
    const contextWindow = positive(item.max_context_window, positive(item.context_window, 128_000));
    const input: ("text" | "image")[] = ["text"];
    if (Array.isArray(item.input_modalities) && item.input_modalities.includes("image")) input.push("image");
    models.set(item.slug, {
      id: item.slug,
      name: typeof item.display_name === "string" ? item.display_name.slice(0, 200) : item.slug,
      input,
      reasoning: [...efforts].some((effort) => effort !== "none"),
      ...(efforts.size ? { thinkingLevelMap } : {}),
      contextWindow,
      // Discovery does not always advertise output limits. Use a conservative
      // allowance for new models rather than copying another model's limits.
      maxTokens: Math.min(contextWindow, positive(item.max_output_tokens, 16_384)),
    });
  }
  if (!models.size) throw new Error("Account catalog has no supported visible models");
  return [...models.values()];
}

function account(credential: Credential | undefined): { key: string; token: string; accountId: string } | undefined {
  if (credential?.type !== "oauth") return;
  try {
    const claims = record(JSON.parse(Buffer.from(credential.access.split(".")[1], "base64url").toString()));
    const accountId = record(claims["https://api.openai.com/auth"]).chatgpt_account_id;
    if (typeof accountId !== "string" || typeof claims.sub !== "string") return;
    return {
      key: createHash("sha256").update(JSON.stringify([claims.iss, accountId, claims.sub])).digest("hex"),
      token: credential.access, accountId,
    };
  } catch { return; }
}

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.ok) { await response.body?.cancel(); throw new Error(`Model discovery HTTP ${response.status}`); }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Empty model catalog");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) throw new Error("Model catalog too large");
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString());
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export function createAccountModelDiscovery(options: { file: string; fetch?: typeof fetch; now?: () => number; timeoutMs?: number }) {
  const entries = new Map<string, Entry>();
  const pending = new Map<string, Promise<CatalogModel[]>>();
  const retryAt = new Map<string, number>();
  const fetcher = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  let loaded: Promise<void> | undefined;
  let writes = Promise.resolve();

  async function load() {
    loaded ??= (async () => {
      try {
        if ((await stat(options.file)).size > MAX_BYTES) return;
        const text = await readFile(options.file, "utf8");
        if (Buffer.byteLength(text) > MAX_BYTES) return;
        for (const [key, value] of Object.entries(record(JSON.parse(text))).slice(-MAX_ACCOUNTS)) {
          const entry = record(value);
          if (!/^[a-f0-9]{64}$/.test(key) || typeof entry.checkedAt !== "number" || !Array.isArray(entry.models) || entry.models.length > 1000) continue;
          // Re-validate the private cache through the same bounded parser.
          const models = parseAccountModels({ models: entry.models.map((v) => {
            const m = record(v);
            return { slug: m.id, display_name: m.name, visibility: "list", input_modalities: m.input,
              context_window: m.contextWindow, max_output_tokens: m.maxTokens,
              supported_reasoning_levels: Object.values(record(m.thinkingLevelMap)).filter((effort) => typeof effort === "string").map((effort) => ({ effort })) };
          }) });
          entries.set(key, { version: entry.version === CACHE_VERSION ? CACHE_VERSION : undefined, checkedAt: Math.min(entry.checkedAt, now()), models });
        }
      } catch { /* Missing/corrupt cache must not prevent model selection. */ }
    })();
    await loaded;
  }

  async function persist() {
    let data = JSON.stringify(Object.fromEntries(entries));
    while (Buffer.byteLength(data) > MAX_BYTES && entries.size > 1) {
      entries.delete(entries.keys().next().value!);
      data = JSON.stringify(Object.fromEntries(entries));
    }
    writes = writes.then(async () => {
      const temp = `${options.file}.${randomUUID()}.tmp`;
      try {
        await mkdir(dirname(options.file), { recursive: true, mode: 0o700 });
        await writeFile(temp, data, { mode: 0o600 });
        await rename(temp, options.file);
      } catch { /* Discovery remains usable when its cache cannot be saved. */ }
      finally { await rm(temp, { force: true }).catch(() => {}); }
    });
    await writes;
  }

  async function get(credential: Credential | undefined, allowNetwork: boolean, parent?: AbortSignal): Promise<CatalogModel[]> {
    const auth = account(credential);
    if (!auth) return [];
    await load();
    const cached = entries.get(auth.key);
    if (parent?.aborted) return cached?.models ?? [];
    if (!allowNetwork || (cached?.version === CACHE_VERSION && now() - cached.checkedAt < TTL_MS) || now() < (retryAt.get(auth.key) ?? 0)) return cached?.models ?? [];
    const existing = pending.get(auth.key);
    if (existing) return existing;
    if (pending.size >= MAX_ACCOUNTS) return cached?.models ?? [];
    const task = (async () => {
      // Shared reads have their own deadline; one runtime being superseded must
      // not cancel another workspace's discovery of the same account.
      const signal = AbortSignal.timeout(options.timeoutMs ?? 8_000);
      const headers = { Authorization: `Bearer ${auth.token}`, Accept: "application/json" };
      try {
        let models: CatalogModel[];
        try {
          models = parseAccountModels(await boundedJson(await fetcher("https://api.openai.com/v1/models", { headers, signal, redirect: "error" })));
        } catch {
          signal.throwIfAborted();
          // Existing Pi Codex credentials use the SDK's Codex backend transport.
          // New token-sharing credentials use the public endpoint above.
          models = parseAccountModels(await boundedJson(await fetcher(`https://chatgpt.com/backend-api/codex/models?client_version=${CODEX_CATALOG_VERSION}`, {
            headers: { ...headers, "chatgpt-account-id": auth.accountId, originator: "pi" }, signal, redirect: "error",
          })));
        }
        signal.throwIfAborted();
        entries.delete(auth.key);
        entries.set(auth.key, { version: CACHE_VERSION, checkedAt: now(), models });
        while (entries.size > MAX_ACCOUNTS) entries.delete(entries.keys().next().value!);
        retryAt.delete(auth.key);
        await persist();
        return models;
      } catch {
        retryAt.set(auth.key, now() + RETRY_MS);
        while (retryAt.size > MAX_ACCOUNTS) retryAt.delete(retryAt.keys().next().value!);
        return cached?.models ?? [];
      }
    })().finally(() => { pending.delete(auth.key); });
    pending.set(auth.key, task);
    return task;
  }
  return { get, catalogVersion: CACHE_VERSION };
}

declare global {
  var __piAccountModelDiscovery: { file: string; discovery: ReturnType<typeof createAccountModelDiscovery> } | undefined;
}
function discovery() {
  const file = join(getAgentDir(), "account-models.json");
  if (globalThis.__piAccountModelDiscovery?.file !== file || globalThis.__piAccountModelDiscovery.discovery.catalogVersion !== CACHE_VERSION) {
    globalThis.__piAccountModelDiscovery = { file, discovery: createAccountModelDiscovery({ file }) };
  }
  return globalThis.__piAccountModelDiscovery.discovery;
}

type DiscoveryRuntime = {
  refresh(options: { allowNetwork: boolean; providers?: string[]; signal?: AbortSignal }): Promise<unknown>;
  getProvider?: ModelRuntime["getProvider"];
  isUsingOAuth?: ModelRuntime["isUsingOAuth"];
  getRegisteredProviderIds?: ModelRuntime["getRegisteredProviderIds"];
  registerNativeProvider?: ModelRuntime["registerNativeProvider"];
};
const installed = new WeakSet<DiscoveryRuntime>();
const installations = new WeakMap<DiscoveryRuntime, Promise<unknown>>();
/** Adds live account discovery without changing SDK auth, streams or user configuration. */
export async function installAccountModelDiscovery(runtime: DiscoveryRuntime | undefined): Promise<void> {
  if (!runtime) return;
  const pending = installations.get(runtime);
  if (pending) { await pending; return; }
  if (installed.has(runtime)) return;
  if (!runtime.getProvider || !runtime.getRegisteredProviderIds || !runtime.registerNativeProvider) return;
  if (!runtime.isUsingOAuth?.(PROVIDER)) return;
  // Extensions that own this provider keep their own discovery/auth behavior.
  if (runtime.getRegisteredProviderIds().includes(PROVIDER)) return;
  const base = runtime.getProvider(PROVIDER);
  if (!base || base.baseUrl !== "https://chatgpt.com/backend-api") return;
  installed.add(runtime);
  let dynamic: CatalogModel[] = [];
  let owner: string | undefined;
  const provider: Provider = {
    ...base,
    getModels: () => {
      const known = new Map(base.getModels().map((model) => [model.id, model]));
      for (const model of dynamic) {
        if (!known.has(model.id)) known.set(model.id, { ...model, provider: PROVIDER, api: "openai-codex-responses", baseUrl: base.baseUrl!, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
      }
      return [...known.values()];
    },
    filterModels: (models, credential) => {
      const currentOwner = account(credential)?.key;
      const baseline = new Set(base.getModels().map((model) => model.id));
      const visible = models.filter((model) => baseline.has(model.id) || currentOwner === owner);
      return base.filterModels?.(visible, credential) ?? visible;
    },
    refreshModels: async (context: RefreshModelsContext) => {
      // The upstream catalog remains a fallback; its outage must not prevent
      // account discovery (or replace our private, account-scoped cache).
      try { await base.refreshModels?.(context); } catch { /* Fall back to account discovery. */ }
      if (context.signal.aborted) return;
      const models = await discovery().get(context.credential, context.allowNetwork, context.signal);
      await context.publish({ update: () => { dynamic = models; owner = account(context.credential)?.key; } });
    },
  };
  runtime.registerNativeProvider(provider);
  const ready = runtime.refresh({ allowNetwork: false, providers: [PROVIDER] });
  installations.set(runtime, ready);
  try { await ready; }
  finally { installations.delete(runtime); }
}

/** Account choices refresh independently of the slower public Pi catalog. */
export async function refreshAccountModelDiscovery(runtime: ModelRuntime): Promise<void> {
  await installAccountModelDiscovery(runtime);
  if (!installed.has(runtime)) return;
  await runtime.refresh({ allowNetwork: true, providers: [PROVIDER], signal: AbortSignal.timeout(10_000) });
}
