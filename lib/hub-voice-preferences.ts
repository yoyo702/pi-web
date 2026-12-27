export const labels = {
  approval: "Replies and approvals",
  failed: "Failures",
  stalled: "Stalled tasks",
  completed: "Completed tasks",
};
export type Kind = keyof typeof labels;
export type Options = {
  favorites?: string[];
  overrides?: Record<string, Partial<Record<Kind, string>>>;
  volume: number;
  muted: Kind[];
  voices: Partial<Record<Kind, string>>;
};
export const keys = Object.keys(labels) as Kind[];
export const storage = "pi-web:hub:tones";
export function options(): Options {
  try {
    const saved = JSON.parse(localStorage.getItem(storage) || "{}");
    return {
      favorites: Array.isArray(saved.favorites) ? saved.favorites : [],
      overrides: saved.overrides ?? {},
      voices: saved.voices && typeof saved.voices === "object" ? saved.voices : {},
      volume: Number.isInteger(saved.volume) ? Math.max(0, Math.min(100, saved.volume)) : 60,
      muted: Array.isArray(saved.muted)
        ? saved.muted
        : localStorage.getItem("pi-sound-enabled") === "false"
          ? [...keys]
          : [],
    };
  } catch {
    return { volume: 60, muted: [], voices: {} };
  }
}
export function scoped(prefs: Options, machine?: string, project?: string) {
  return {
    ...prefs,
    voices: { ...prefs.voices, ...prefs.overrides?.["m:" + machine], ...prefs.overrides?.["p:" + project] },
  };
}

export function saveOptions(prefs: Options) {
  localStorage.setItem(storage, JSON.stringify(prefs));
}
export function voiceChange(prefs: Options, scope: string, kind: Kind, value: string): Partial<Options> {
  const selection = scope ? prefs.overrides?.[scope] : prefs.voices;
  const next = { ...selection, [kind]: value };
  if (!value) delete next[kind];
  if (!scope) return { voices: next };
  const overrides = { ...prefs.overrides };
  if (Object.keys(next).length) overrides[scope] = next;
  else delete overrides[scope];
  return { overrides };
}
export function toggleFavorite(favorites: string[], value: string) {
  return favorites.includes(value) ? favorites.filter((f) => f !== value) : [...favorites, value];
}
