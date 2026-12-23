// Only capability fields may cross provider boundaries. Keep credentials, relay
// compatibility, visibility, pricing and the display name on their original row.
export const parameterKeys = ["contextWindow", "maxTokens", "reasoning", "input", "thinkingLevelMap"] as const;
export type ParameterKey = typeof parameterKeys[number];
export interface ModelParameters {
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: string[];
  thinkingLevelMap?: Record<string, string | null>;
}
export interface ProfileModel extends ModelParameters {
  id: string;
  piWebOverrides?: ParameterKey[];
}
export type Profiles = Record<string, ModelParameters>;
export interface ProfileConfig {
  providers?: Record<string, { models?: ProfileModel[] }>;
  piWebShared?: Profiles;
}

export function parameters(model: ModelParameters): ModelParameters {
  return Object.fromEntries(parameterKeys.filter(k => model[k] !== undefined).map(k => [k, model[k]]));
}

export function profileFor(config: ProfileConfig, id: string) {
  const profiles = config.piWebShared;
  return profiles && Object.hasOwn(profiles, id) ? profiles[id] : undefined;
}

// Materialize inherited values so native Pi, test requests and session reloads
// use the same limits without knowing about the web editor.
export function inheritProfile<T extends ProfileModel>(model: T, profile: ModelParameters, overrides: ParameterKey[] = []): T {
  const next = { ...model, piWebOverrides: overrides };
  for (const key of parameterKeys) {
    if (overrides.includes(key)) continue;
    if (profile[key] !== undefined) Object.assign(next, { [key]: profile[key] });
    else if (model.piWebOverrides?.includes(key)) delete next[key];
  }
  return next;
}

function same(a: unknown, b: unknown) {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function editParameters<T extends ProfileModel>(old: T, next: T, config: ProfileConfig): T {
  const profile = profileFor(config, next.id);
  if (next.id !== old.id) {
    const renamed = { ...next };
    delete renamed.piWebOverrides;
    return profile ? inheritProfile(renamed, profile) : renamed;
  }
  if (!profile) return next;
  const overrides = parameterKeys.filter(key => {
    if (same(next[key], old[key])) return next.piWebOverrides?.includes(key);
    if (next[key] === undefined) return false;
    return !same(next[key], profile[key]);
  });
  return inheritProfile(next, profile, overrides);
}

export function shareParameters<T extends ProfileConfig>(config: T, ids: string[], values: ModelParameters, replace = false, source?: string): T {
  const profiles: Profiles = Object.assign(Object.create(null), config.piWebShared);
  const patch = parameters(values);
  const targets = new Set(ids.filter(Boolean));
  for (const id of targets) profiles[id] = { ...profileFor(config, id), ...patch };
  // Bulk editing an unshared ID updates common settings directly. Distinct
  // values on its relays need an explicit decision before being overwritten.
  const existing = new Map<string, ProfileModel[]>();
  for (const provider of Object.values(config.providers ?? {})) {
    for (const model of provider.models ?? []) {
      if (!targets.has(model.id)) continue;
      const rows = existing.get(model.id) ?? [];
      rows.push(model);
      existing.set(model.id, rows);
    }
  }
  const providers = Object.fromEntries(Object.entries(config.providers ?? {}).map(([name, provider]) => {
    if (!provider.models) return [name, provider];
    const models = provider.models.map(model => {
      if (!targets.has(model.id)) return model;
      const previous = profileFor(config, model.id);
      const overrides = parameterKeys.filter(key => {
        if ((replace || source === name) && patch[key] !== undefined) return false;
        if (model.piWebOverrides?.includes(key)) return true;
        if (model[key] === undefined || previous?.[key] !== undefined || patch[key] === undefined) return false;
        if (source !== undefined) return !same(model[key], patch[key]);
        return !same(model[key], patch[key]) && !!existing.get(model.id)?.some(row => !same(row[key], model[key]));
      });
      return inheritProfile(model, profiles[model.id], overrides);
    });
    return [name, { ...provider, models }];
  }));
  return { ...config, providers, piWebShared: profiles };
}

export function invalidLimits(model: ModelParameters) {
  return [model.contextWindow, model.maxTokens].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 1))
    || (model.contextWindow !== undefined && model.maxTokens !== undefined && model.maxTokens > model.contextWindow);
}
