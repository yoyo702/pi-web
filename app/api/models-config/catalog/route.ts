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
      return Response.json({ error: "Save the Claude provider settings first" }, { status: 400 });
    }
    const models = await fetchClaudeCatalog(providers[provider], AbortSignal.any([req.signal, AbortSignal.timeout(12000)]));
    return Response.json({ models }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ error: "Could not fetch models. Check the URL, key and support for /v1/models." }, { status: 502 });
  }
}
