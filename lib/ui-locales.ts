import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import english from "@/server/locales/en.json";
import { localeCode, type UiCatalog, type UiMessages } from "@/lib/ui-messages";

const placeholders = (value: string) => [...new Set(value.match(/\{\w+\}/g))].sort().join(",");

/** Only known message keys can reach the UI. Incomplete translations fall back per string. */
function translate(base: unknown, value: unknown): unknown {
  if (typeof base === "string") {
    return typeof value === "string" && value.trim() && placeholders(value) === placeholders(base) ? value : base;
  }
  if (!base || typeof base !== "object" || !value || typeof value !== "object" || Array.isArray(value)) return base;
  return Object.fromEntries(Object.entries(base).map(([key, text]) =>
    [key, translate(text, (value as Record<string, unknown>)[key])]));
}

/** Read installed packs at page load, including in the Hub, without a separate public endpoint. */
export async function readUiLocales(directory = join(process.cwd(), "server", "locales")): Promise<UiCatalog> {
  const catalog: UiCatalog = { en: english };
  const files = await readdir(directory, { withFileTypes: true }).catch(() => []);
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith(".json")) continue;
    const code = localeCode(file.name.slice(0, -5));
    if (!code || code === "en" || Object.hasOwn(catalog, code)) continue;
    try {
      const pack = JSON.parse(await readFile(join(directory, file.name), "utf8"));
      if (typeof pack?.name !== "string" || !pack.name.trim()) continue;
      catalog[code] = translate(english, pack) as UiMessages;
    } catch { /* A malformed or partially installed pack must not break the page. */ }
  }
  return catalog;
}
