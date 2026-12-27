/** Client-safe types and formatting for run time and token usage (lib/usage-stats.ts reads it on the server). */

export const USAGE_PROVIDERS = ["pi", "claude", "codex"] as const;
export type UsageProvider = typeof USAGE_PROVIDERS[number];

/** The windows the usage view offers, in hours. */
export const USAGE_WINDOWS = [24, 24 * 7, 24 * 30] as const;
export type UsageWindow = typeof USAGE_WINDOWS[number];

export interface UsageTokens { input: number; output: number; cacheRead: number; cacheWrite: number }
export const emptyUsageTokens = (): UsageTokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

/** `cost` is what Pi recorded; Claude and Codex session files have tokens only. */
export interface UsageTotals { sessions: number; activeMs: number; tokens: UsageTokens; cost: number }

export interface UsageSession {
  childTokens?: number;
  parentSessionId?: string;
  provider: UsageProvider;
  id: string;
  path: string;
  cwd: string;
  projectRoot: string;
  title: string | null;
  activeMs: number;
  tokens: UsageTokens;
  cost: number;
  lastActive: number;
}

export interface UsageQuota { at:number; window:"primary"|"secondary"; minutes:number; remaining:number; resetsAt:number }
export interface UsageReport {
  codexQuota?: UsageQuota[];
  since: number;
  totals: UsageTotals;
  providers: Record<UsageProvider, UsageTotals>;
  /** Most tokens first. */
  projects: (UsageTotals & { projectRoot: string; cwd: string })[];
  /** The sessions with the most tokens, at most 10. */
  sessions: UsageSession[];
  /** Every hour of the window with run time or tokens, oldest first. */
  hours: UsageHour[];
}

/** One hour of all sessions: `hour` is its start (ms since epoch), `tokens` all four kinds summed. */
export interface UsageHour { hour: number; activeMs: number; tokens: number; cost: number }

export interface UsageBar { start: number; end: number; label: string; activeMs: number; tokens: number; cost: number }

/**
 * The window's hours as bars in this browser's time zone: one per hour for
 * 24 hours, otherwise one per day from the day the window starts to today.
 */
export function usageBars(hours: UsageHour[], since: number, window: UsageWindow, now = Date.now()): UsageBar[] {
  const HOUR = 3_600_000;
  const bars: UsageBar[] = [];
  if (window === 24) {
    for (let start = Math.floor(since / HOUR) * HOUR; start <= now; start += HOUR) {
      bars.push({ start, end: start + HOUR, label: new Date(start).toLocaleTimeString(undefined, { hour: "numeric" }), activeMs: 0, tokens: 0, cost: 0 });
    }
  } else {
    const day = new Date(since);
    day.setHours(0, 0, 0, 0);
    while (day.getTime() <= now) {
      const start = day.getTime();
      const label = day.toLocaleDateString(undefined, { month: "short", day: "numeric" });
      day.setDate(day.getDate() + 1);
      bars.push({ start, end: day.getTime(), label, activeMs: 0, tokens: 0, cost: 0 });
    }
  }
  for (const hour of hours) {
    const bar = bars.find((candidate) => candidate.start <= hour.hour && hour.hour < candidate.end);
    if (!bar) continue;
    bar.activeMs += hour.activeMs; bar.tokens += hour.tokens; bar.cost += hour.cost;
  }
  return bars;
}

export const usageTokenTotal = (tokens: UsageTokens) => tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;

/** 950, 12k, 3.4M. */
export function formatTokenCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1000) return `${Math.round(count / 1000)}k`;
  return String(count);
}

export function formatUsageCost(cost: number): string | null {
  if (cost <= 0) return null;
  return cost >= 0.01 ? `$${cost.toFixed(2)}` : "<$0.01";
}

/** Active time: "0m", "45m", "3h 10m". */
export function formatActiveTime(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** "2h 5m · 1.2M tokens · $0.40" */
export function usageLine(totals: Pick<UsageTotals, "activeMs" | "tokens" | "cost">): string {
  return [formatActiveTime(totals.activeMs), `${formatTokenCount(usageTokenTotal(totals.tokens))} tokens`, formatUsageCost(totals.cost)].filter(Boolean).join(" · ");
}

/** Tooltip breakdown of a token count. */
export function usageTokensTitle(tokens: UsageTokens): string {
  return `Input ${tokens.input.toLocaleString()} · Output ${tokens.output.toLocaleString()} · Cache read ${tokens.cacheRead.toLocaleString()} · Cache write ${tokens.cacheWrite.toLocaleString()}`;
}
