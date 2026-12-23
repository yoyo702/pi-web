import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { boundedJson } from "./model-catalog-response";
import { normalizeModelCompat } from "./model-compat";

interface Relay {
  api?: string;
  baseUrl?: string;
  apiKey?: string;
  authHeader?: boolean;
  headers?: Record<string, string>;
}

function resolveValue(value: string) {
  if (value.startsWith("!")) throw new Error("Command credentials are not supported for discovery");
  const variable = /^\$(?:\{(\w+)\}|(\w+))$/.exec(value);
  const resolved = variable ? process.env[variable[1] ?? variable[2]] : process.env[value] ?? value;
  if (!resolved) throw new Error("Missing credential");
  return resolved;
}

function definition(id: string, label: unknown) {
  const known = Object.hasOwn(ANTHROPIC_MODELS, id)
    ? ANTHROPIC_MODELS[id as keyof typeof ANTHROPIC_MODELS] : undefined;
  const name = typeof label === "string" && label.trim() ? label.trim().slice(0, 160) : known?.name ?? id;
  return normalizeModelCompat({
    id, name,
    ...(known && {
      contextWindow: known.contextWindow, maxTokens: known.maxTokens, input: known.input,
      reasoning: known.reasoning, thinkingLevelMap: known.thinkingLevelMap,
    }),
  }, "anthropic-messages");
}

export async function fetchClaudeCatalog(provider: Relay, signal: AbortSignal, request = fetch) {
  if (provider.api !== "anthropic-messages" || !provider.baseUrl) throw new Error("Missing Claude provider");
  const url = new URL(provider.baseUrl);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("Invalid base URL");
  const base = url.pathname.replace(/\/+$/, "");
  url.pathname = base + (base.endsWith("/v1") ? "/models" : "/v1/models");
  const headers = new Headers({ "anthropic-version": "2023-06-01", accept: "application/json" });
  if (provider.apiKey) {
    const key = resolveValue(provider.apiKey);
    if (provider.authHeader) headers.set("authorization", "Bearer " + key);
    else headers.set("x-api-key", key);
  }
  for (const [name, value] of Object.entries(provider.headers ?? {})) headers.set(name, resolveValue(value));
  const models = new Map<string, ReturnType<typeof definition>>();
  for (let page = 0; page < 10; page++) {
    const response = await request(url.href, { headers, signal, redirect: "error", cache: "no-store" });
    const body = await boundedJson(response) as { data?: { id?: unknown; display_name?: unknown }[]; has_more?: boolean; last_id?: unknown };
    if (!Array.isArray(body?.data) || body.data.length > 1000) throw new Error("Invalid catalog");
    for (const item of body.data) {
      const id = item?.id;
      if (typeof id === "string" && /^[\w.:-][\w.:/-]{0,199}$/.test(id) && !models.has(id)) {
        models.set(id, definition(id, item.display_name));
      }
    }
    if (models.size > 1000) throw new Error("Catalog too large");
    if (!body.has_more) return [...models.values()];
    if (typeof body.last_id !== "string" || body.last_id.length > 200 || body.last_id === url.searchParams.get("after_id")) break;
    url.searchParams.set("after_id", body.last_id);
  }
  throw new Error("Incomplete catalog");
}
