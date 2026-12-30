import type english from "@/server/locales/en.json";

export type UiMessages = typeof english;
export type UiCatalog = Record<string, UiMessages>;

/** Substitute once. Titles and other user text can themselves contain braces or '$'. */
export function formatMessage(template: string, values: Record<string, string | number>) {
  return template.replace(/\{(\w+)\}/g, (match, key) => Object.hasOwn(values, key) ? String(values[key]) : match);
}

export function localeCode(value: string) {
  if (!value || /^(auto|browser)$/i.test(value)) return;
  try { return Intl.getCanonicalLocales(value.replaceAll("_", "-"))[0]; }
  catch { return; }
}

/** Prefer an exact regional match, then successively less specific language tags. */
export function matchLanguage(catalog: UiCatalog, locales: readonly string[]) {
  for (const locale of locales) {
    let code = localeCode(locale);
    while (code) {
      if (Object.hasOwn(catalog, code)) return code;
      const dash = code.lastIndexOf("-");
      code = dash < 0 ? undefined : code.slice(0, dash);
    }
  }
  return "en";
}
