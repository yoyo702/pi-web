import { NextResponse } from "next/server";
import { chmodSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { dirname } from "path";
import { invalidateModelsCache } from "@/lib/models-cache";
import { requestModelCatalogRefresh } from "@/lib/model-catalog-refresh";
import { inheritProfile, invalidLimits, profileFor, type ProfileModel, type ProfileConfig } from "@/lib/model-profiles";
import { normalizeModelCompat } from "@/lib/model-compat";
import { getModelsPath, markModelsConfigSaved, readModelsJson } from "@/lib/models-config-file";
import { redactModelsConfig, restoreModelsConfigSecrets } from "@/lib/models-config-secrets";
import { errorResponse } from "@/lib/http-error";

export const dynamic = "force-dynamic";

function writeModelsJson(data: Record<string, unknown>): void {
  const path = getModelsPath();
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  // models.json holds provider API keys; keep it private to the owner.
  writeFileSync(path, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
  chmodSync(path, 0o600);
}

export async function GET() {
  try {
    return NextResponse.json(redactModelsConfig(readModelsJson()), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PUT(req: Request) {
  try {
    const body = restoreModelsConfigSecrets(await req.json() as Record<string, unknown>, readModelsJson());
    const config = body as ProfileConfig;
    for (const [id, profile] of Object.entries(config.piWebShared ?? {})) {
      if (!profile || invalidLimits(profile)) return NextResponse.json({ error: id + " has an invalid shared context window or output limit" }, { status: 400 });
    }
    if (body.providers && typeof body.providers === "object") {
      for (const provider of Object.values(body.providers)) {
        if (!provider || typeof provider !== "object" || !Array.isArray(provider.models)) continue;
        for (const [index, model] of (provider.models as ProfileModel[]).entries()) {
          const shared = profileFor(config, model.id);
          const resolved = shared && model.piWebOverrides
            ? inheritProfile(model, shared, model.piWebOverrides) : model;
          const normalized = normalizeModelCompat(resolved, provider.api);
          if (shared && invalidLimits(normalized)) {
            return NextResponse.json({ error: model.id + " has an output limit larger than its context window. Check provider overrides." }, { status: 400 });
          }
          provider.models[index] = normalized;
        }
      }
    }
    writeModelsJson(body);
    markModelsConfigSaved();
    invalidateModelsCache();
    requestModelCatalogRefresh();
    return NextResponse.json({ success: true });
  } catch (error) {
    return errorResponse(error);
  }
}
