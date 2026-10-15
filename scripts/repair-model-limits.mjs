import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createJiti } from "jiti";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

const jiti = createJiti(import.meta.url);
const { normalizeModelCompat } = await jiti.import("../lib/model-compat.ts");
const configPath = process.argv[2] ? path.resolve(process.argv[2]) : path.join(getAgentDir(), "models.json");
let temporary;
try {
  const original = fs.readFileSync(configPath);
  const config = JSON.parse(original.toString("utf8"));
  const changes = [];
  for (const [providerName, provider] of Object.entries(config.providers ?? {})) {
    if (!provider || !Array.isArray(provider.models)) continue;
    provider.models = provider.models.map((model) => {
      const normalized = normalizeModelCompat(model, provider.api);
      if (JSON.stringify(normalized) !== JSON.stringify(model)) changes.push({
        provider: providerName, id: normalized.id,
        contextWindow: normalized.contextWindow, maxTokens: normalized.maxTokens,
      });
      return normalized;
    });
  }
  if (!changes.length) {
    console.log("No model definitions need repair.");
  } else {
    const suffix = randomUUID();
    const backup = `${configPath}.before-model-limits-${suffix}`;
    temporary = `${configPath}.repair-${suffix}`;
    fs.writeFileSync(backup, original, { mode: 0o600, flag: "wx" });
    fs.writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    if (!fs.readFileSync(configPath).equals(original)) throw new Error("Configuration changed meanwhile; repair was not applied.");
    fs.renameSync(temporary, configPath);
    temporary = undefined;
    console.log(JSON.stringify({ repaired: changes, backup }, null, 2));
  }
} catch (error) {
  console.error(`Repair was not applied: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (temporary) {
    try { fs.unlinkSync(temporary); } catch { /* Keep the original configuration untouched on failure. */ }
  }
}
