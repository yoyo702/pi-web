"use client";

import { createContext, createElement, useContext, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { matchLanguage, type UiCatalog } from "@/lib/ui-messages";

const key = "pi-web:ui-language";
const changes = new EventTarget();
let fallback: string | undefined;

function subscribe(update: () => void) {
  changes.addEventListener("change", update);
  window.addEventListener("languagechange", update);
  window.addEventListener("storage", update);
  return () => {
    changes.removeEventListener("change", update);
    window.removeEventListener("languagechange", update);
    window.removeEventListener("storage", update);
  };
}

function preference() {
  if (fallback) return fallback;
  try { return localStorage.getItem(key) || "auto"; }
  catch { return "auto"; }
}

export function setUiLanguage(value: string) {
  try {
    if (value === "auto") localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    fallback = undefined;
  } catch { fallback = value; }
  changes.dispatchEvent(new Event("change"));
}

function selection(catalog: UiCatalog) {
  const chosen = preference();
  if (Object.hasOwn(catalog, chosen)) return chosen;
  if (chosen === "browser") {
    return "browser:" + matchLanguage(catalog, navigator.languages?.length ? navigator.languages : [navigator.language]);
  }
  return "auto:" + matchLanguage(catalog, [document.documentElement.lang]);
}

function useSelection(catalog: UiCatalog) {
  const snapshot = useSyncExternalStore(subscribe, () => selection(catalog), () => "auto:en");
  return useMemo(() => {
    const [preference, language = preference] = snapshot.split(":");
    const languages = Object.entries(catalog).map(([code, pack]) => [code, pack.name] as const);
    return { preference, language, languages, messages: catalog[language], catalog };
  }, [catalog, snapshot]);
}

const Language = createContext<ReturnType<typeof useSelection> | null>(null);

export function UiLanguageProvider({ catalog, children }: { catalog: UiCatalog; children: ReactNode }) {
  const value = useSelection(catalog);
  return createElement(Language.Provider, { value }, children);
}

export function useUiLanguage() {
  const context = useContext(Language);
  if (!context) throw new Error("UiLanguageProvider is missing");
  return context;
}
