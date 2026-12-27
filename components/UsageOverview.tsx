"use client";

import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { workspaceService } from "@/lib/workspace-scope";
import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { notificationOpenWorkspace } from "@/lib/activity-notifications";
import type { ProjectWorkspace } from "@/lib/project-workspaces";
import type { ActivityTarget } from "@/lib/rail-activity";
import { sessionFileConversation } from "@/lib/recent-conversations";
import { formatActiveTime, formatTokenCount, formatUsageCost, USAGE_PROVIDERS, USAGE_WINDOWS, usageBars, usageLine, usageTokensTitle, type UsageProvider, type UsageReport, type UsageWindow } from "@/lib/usage-summary";

const PROVIDER_LABELS: Record<UsageProvider, string> = { pi: "Pi", claude: "Claude", codex: "Codex" };
const WINDOW_LABELS: Record<UsageWindow, string> = { 24: "24h", 168: "7 days", 720: "30 days" };
const COLLAPSED_STORAGE_KEY = "pi-web:usage-collapsed";
const WINDOW_STORAGE_KEY = "pi-web:usage-window";
const PROJECT_ROWS = 8;
const SESSION_ROWS = 5;
const COST_NOTE = "Cost as recorded by Pi; Claude and Codex session files record tokens only";

/** Tokens per hour (24 hours) or per day, tallest bar = most tokens; run time and cost in each bar's label. */
export function UsageChart({ data, hours, now }: { data: UsageReport; hours: UsageWindow; now: number }) {
  const [shown, setShown] = useState<number | null>(null);
  const bars = usageBars(data.hours, data.since, hours, now);
  const most = Math.max(1, ...bars.map((bar) => bar.tokens));
  const labels = bars.map((bar) => [bar.label, `${formatTokenCount(bar.tokens)} tokens`, formatActiveTime(bar.activeMs), formatUsageCost(bar.cost)].filter(Boolean).join(" · "));
  const current = shown !== null ? bars.findIndex((bar) => bar.start === shown) : -1;
  return <div onMouseLeave={() => setShown(null)}>
    <div role="list" aria-label={hours === 24 ? "Tokens per hour" : "Tokens per day"} style={{ display: "flex", alignItems: "flex-end", gap: 1, height: 34, padding: "4px 7px 2px" }}>
      {bars.map((bar, index) => <div key={bar.start} role="listitem" tabIndex={0} aria-label={labels[index]} title={labels[index]}
        onMouseEnter={() => setShown(bar.start)} onFocus={() => setShown(bar.start)} onClick={() => setShown(bar.start)} onBlur={() => setShown(null)}
        style={{ flex: 1, minWidth: 0, height: "100%", display: "flex", alignItems: "flex-end", cursor: "default", outlineOffset: 1 }}>
        <div style={{ width: "100%", height: bar.tokens ? `${Math.max(6, (bar.tokens / most) * 100)}%` : 1, borderRadius: 1, background: bar.tokens ? "var(--accent)" : "var(--border)", opacity: bar.tokens ? (index === current ? 1 : 0.7) : 1 }} />
      </div>)}
    </div>
    {/* The bar under the pointer, focus or last tap; the range otherwise. */}
    <div data-testid="usage-chart-caption" style={{ ...ellipsis, padding: "0 7px 2px", color: "var(--text-dim)", fontSize: 10 }}>
      {current >= 0 ? labels[current] : bars.length ? `${bars[0].label} – ${bars[bars.length - 1].label}` : ""}
    </div>
  </div>;
}

const rowStyle = { minWidth: 0, width: "100%", minHeight: 32, display: "flex", alignItems: "center", gap: 8, padding: "4px 7px", border: 0, borderRadius: 6, background: "transparent", color: "var(--text)", cursor: "pointer", textAlign: "left", font: "11px/1.3 inherit" } as const;
const ellipsis = { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } as const;
const subheading = { padding: "6px 7px 2px", color: "var(--text-dim)", fontSize: 10 } as const;

/**
 * Run time (records less than five minutes apart), tokens and Pi's recorded
 * cost of Pi, Claude and Codex sessions in the last 24 hours, 7 or 30 days:
 * in total, per CLI, per project and for the heaviest sessions. Collapsed by
 * default (remembered on this device) so opening the activity center does
 * not read session files until asked.
 */
export function UsageOverview({ workspaces, onSelectWorkspace, onOpen }: {
  workspaces: ProjectWorkspace[];
  onSelectWorkspace: (workspace: ProjectWorkspace) => void;
  onOpen: (workspace: ProjectWorkspace, target: ActivityTarget) => void;
}) {
  const scope = useWorkspaceScope();
  const { readCollapsed, readWindow } = usageOverviewFor(scope);
  const { fetch, workspaceStorage } = scope;

  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [hours, setHours] = useState(readWindow);
  const [report, setReport] = useState<{ hours: UsageWindow; data: UsageReport; at: number } | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (collapsed) return;
    const controller = new AbortController();
    setFailed(false);
    fetch(`/api/usage?hours=${hours}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        setReport({ hours, data: await response.json() as UsageReport, at: Date.now() });
      })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [collapsed, fetch, hours]);

  const remember = (key: string, value: string) => { try { workspaceStorage.setItem(key, value); } catch { /* storage can be unavailable */ } };
  const toggle = () => { setCollapsed(!collapsed); remember(COLLAPSED_STORAGE_KEY, collapsed ? "0" : "1"); };
  const choose = (next: UsageWindow) => { setHours(next); remember(WINDOW_STORAGE_KEY, String(next)); };
  const data = !failed && report?.hours === hours ? report.data : null;

  return <section aria-label="Usage" aria-busy={!collapsed && !data && !failed} style={{ display: "grid", gap: 1 }}>
    <header style={{ display: "flex", alignItems: "center", gap: 4, padding: "4px 3px 2px" }}>
      <button type="button" aria-expanded={!collapsed} onClick={toggle} style={{ flex: 1, display: "flex", alignItems: "center", gap: 4, padding: 4, border: 0, borderRadius: 5, background: "transparent", color: "var(--text-muted)", cursor: "pointer", textAlign: "left", font: "inherit" }}>
        {collapsed ? <ChevronRight size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
        <strong style={{ fontSize: 10, textTransform: "uppercase", letterSpacing: ".04em" }}>Usage</strong>
      </button>
      {!collapsed && <div role="group" aria-label="Usage period" style={{ display: "flex", gap: 2 }}>
        {USAGE_WINDOWS.map((option) => <button key={option} type="button" aria-pressed={hours === option} onClick={() => choose(option)}
          style={{ padding: "2px 6px", border: 0, borderRadius: 4, background: hours === option ? "var(--bg-hover)" : "transparent", color: hours === option ? "var(--text)" : "var(--text-dim)", cursor: "pointer", font: "10px inherit" }}>
          {WINDOW_LABELS[option]}
        </button>)}
      </div>}
    </header>
    {!collapsed && <>
      {failed && <div role="alert" style={{ padding: "4px 7px", color: "var(--status-failed)", fontSize: 11 }}>Could not read usage</div>}
      {!data && !failed && <div style={{ padding: "6px 7px", color: "var(--text-dim)", fontSize: 11 }}>Reading session files…</div>}
      {data && data.totals.sessions === 0 && <div style={{ padding: "6px 7px", color: "var(--text-dim)", fontSize: 11 }}>No sessions in this period</div>}
      {data && data.totals.sessions > 0 && <>
        <div data-testid="usage-total" title={`${usageTokensTitle(data.totals.tokens)}\nRun time counts records less than 5 minutes apart. The period starts on the hour. ${COST_NOTE}.`} style={{ padding: "2px 7px", color: "var(--text)", fontSize: 12 }}>
          {usageLine(data.totals)} <small style={{ color: "var(--text-dim)" }}>· {data.totals.sessions} {data.totals.sessions === 1 ? "session" : "sessions"}</small>
        </div>
        <UsageChart data={data} hours={hours} now={report?.at ?? data.since} />
        <ul aria-label="Usage by CLI" style={{ display: "grid", gap: 1, margin: 0, padding: "0 7px 2px", listStyle: "none", color: "var(--text-muted)", fontSize: 10 }}>
          {USAGE_PROVIDERS.filter((provider) => data.providers[provider].sessions > 0).map((provider) => <li key={provider} title={usageTokensTitle(data.providers[provider].tokens)}>
            {PROVIDER_LABELS[provider]}: {usageLine(data.providers[provider])}
            {provider !== "pi" && <small> · Cost unavailable</small>}
          </li>)}
        </ul>
        {data.projects.length > 0 && <div role="group" aria-label="Usage by project" style={{ display: "grid", gap: 1 }}>
          <div style={subheading}>Projects</div>
          {data.projects.slice(0, PROJECT_ROWS).map((project) => {
            const { workspace, closed } = notificationOpenWorkspace({ cwd: project.cwd, projectRoot: project.projectRoot }, workspaces);
            return <button key={project.projectRoot} type="button" onClick={() => onSelectWorkspace(workspace)}
              aria-label={`${workspace.label} · ${usageLine(project)}`}
              title={`${project.projectRoot}\n${usageTokensTitle(project.tokens)}${closed ? "\nThis project is closed. Opening it reopens it." : ""}`} style={rowStyle}>
              <span style={{ ...ellipsis, flex: 1 }}>{workspace.label}</span>
              <small style={{ flexShrink: 0, color: "var(--text-dim)", fontSize: 10 }}>{usageLine(project)}</small>
            </button>;
          })}
        </div>}
        {data.sessions.length > 0 && <div role="group" aria-label="Sessions with the most tokens" style={{ display: "grid", gap: 1 }}>
          <div style={subheading}>Sessions with the most tokens</div>
          {data.sessions.slice(0, SESSION_ROWS).map((session) => {
            const { workspace } = notificationOpenWorkspace({ cwd: session.cwd, projectRoot: session.projectRoot }, workspaces);
            const title = session.title ?? "Untitled session";
            return <button key={`${session.provider}:${session.id}`} type="button" onClick={() => onOpen(workspace, sessionFileConversation(session).target)}
              aria-label={`${title} · ${PROVIDER_LABELS[session.provider]} · ${workspace.label} · ${usageLine(session)}`}
              title={`${title}\n${session.cwd}\n${usageTokensTitle(session.tokens)}`} style={rowStyle}>
              <span style={{ minWidth: 0, flex: 1, display: "grid", gap: 2 }}>
                <span style={ellipsis}>{title}</span>
                {!!session.childTokens && <small>Includes {formatTokenCount(session.childTokens)} sub-agent tokens</small>}
                {session.parentSessionId && <small title={session.parentSessionId}>Child of {session.parentSessionId.slice(0,12)}</small>}
                <small style={{ ...ellipsis, color: "var(--text-dim)", fontSize: 10 }}>{[workspace.label, PROVIDER_LABELS[session.provider], usageLine(session)].join(" · ")}</small>
              </span>
            </button>;
          })}
        </div>}
      </>}
    </>}
  </section>;
}

const usageOverviewFor = workspaceService(scope => {
  const { workspaceStorage } = scope;
  function readCollapsed() {
    try { return workspaceStorage.getItem(COLLAPSED_STORAGE_KEY) !== "0"; } catch { return true; /* storage can be unavailable */ }
  }

  function readWindow(): UsageWindow {
    try {
      const stored = Number(workspaceStorage.getItem(WINDOW_STORAGE_KEY));
      return USAGE_WINDOWS.find((hours) => hours === stored) ?? 24;
    } catch { return 24; /* storage can be unavailable */ }
  }

  return { readCollapsed, readWindow };
});
