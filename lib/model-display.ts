export interface ModelListEntry {
  id: string;
  name: string;
  provider: string;
  access?: "account" | "api";
  contextWindow?: number;
  maxTokens?: number;
}
export function formatContextWindow(value: number | undefined): string {
  if (!value || !Number.isFinite(value) || value < 1) return "Context unknown";
  const count = value >= 1_000_000 ? `${Number((value / 1_000_000).toFixed(2))}M` : value >= 1000 ? `${Number((value / 1000).toFixed(1))}K` : value.toLocaleString("en-US");
  return `${count} context`;
}
export function modelAccessLabel(access: ModelListEntry["access"]): string {
  return access === "account" ? "Account sign-in" : access === "api" ? "API" : "Connection unknown";
}
export function modelConnectionLabel(model: Pick<ModelListEntry, "provider" | "access" | "contextWindow">): string {
  return `${model.provider} · ${modelAccessLabel(model.access)} · ${formatContextWindow(model.contextWindow)}`;
}
