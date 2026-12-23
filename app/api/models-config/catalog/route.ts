import { readModelsJson } from "@/lib/models-config-file";
import { fetchClaudeCatalog } from "@/lib/claude-catalog";

export async function POST(req: Request) {
  if (!req.headers.get("content-type")?.startsWith("application/json") || req.headers.get("sec-fetch-site") === "cross-site") {
    return Response.json({ error: "Invalid request" }, { status: 403 });
  }
  try {
    // Only saved providers can supply a destination and credentials.
    const { provider } = await req.json();
    const providers = readModelsJson().providers as Record<string, Parameters<typeof fetchClaudeCatalog>[0]>;
    if (typeof provider !== "string" || !providers || !Object.hasOwn(providers, provider) || providers[provider]?.api !== "anthropic-messages") {
      return Response.json({ error: "请先保存 Claude 供应商配置" }, { status: 400 });
    }
    const models = await fetchClaudeCatalog(providers[provider], AbortSignal.any([req.signal, AbortSignal.timeout(12000)]));
    return Response.json({ models }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ error: "无法获取模型列表，请检查地址、密钥和 /v1/models 支持情况。" }, { status: 502 });
  }
}
