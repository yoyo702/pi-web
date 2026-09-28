"use client";

import { useState } from "react";
import type { SessionIssue } from "@/lib/session-diagnosis";

interface Report {
  size: number;
  entries: number;
  issues: SessionIssue[];
  repairable: boolean;
  backup?: string;
}

async function readJson(response: Response): Promise<Report> {
  const data = await response.json().catch(() => ({})) as Report & { error?: string };
  if (!response.ok) throw new Error(data.error || `Request failed (HTTP ${response.status})`);
  return data;
}

const buttonStyle = {
  padding: "3px 10px",
  fontSize: 12,
  fontFamily: "inherit",
  color: "var(--text)",
  background: "var(--bg)",
  border: "1px solid var(--border)",
  borderRadius: 4,
  cursor: "pointer",
} as const;

/** Session info → check the session file for damage Pi reads past silently, and repair it. */
export function SessionFileCheck({ sessionId }: { sessionId: string }) {
  const [report, setReport] = useState<Report | null>(null);
  const [busy, setBusy] = useState<"check" | "repair" | null>(null);
  const [error, setError] = useState("");
  const url = `/api/sessions/${encodeURIComponent(sessionId)}/diagnose`;

  const run = async (kind: "check" | "repair") => {
    if (kind === "repair" && !window.confirm("Repair this session file? The original is kept as a .bak file next to it.")) return;
    setBusy(kind);
    setError("");
    try {
      const next = await readJson(await fetch(url, kind === "repair" ? { method: "POST" } : { cache: "no-store" }));
      setReport(next);
      // The idle session reloads from disk when the window regains focus; repair changed the file.
      if (kind === "repair") window.dispatchEvent(new Event("focus"));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const fixable = report?.issues.filter((issue) => issue.fixable).length ?? 0;
  return (
    <section aria-label="Session file check" style={{ marginTop: 14, paddingTop: 12, borderTop: "1px solid var(--border)", fontSize: 12, lineHeight: 1.5, fontFamily: "var(--font-mono)" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <div style={{ fontSize: 11, fontWeight: 700, color: "var(--text)" }}>Session File</div>
        <button type="button" style={buttonStyle} disabled={busy !== null} onClick={() => void run("check")}>
          {busy === "check" ? "Checking…" : report ? "Check again" : "Check file"}
        </button>
        {report?.repairable && (
          <button type="button" style={{ ...buttonStyle, color: "var(--accent)", borderColor: "var(--accent)" }} disabled={busy !== null} onClick={() => void run("repair")}>
            {busy === "repair" ? "Repairing…" : `Repair ${fixable === 1 ? "1 problem" : `${fixable} problems`}`}
          </button>
        )}
      </div>
      {error && <div role="alert" style={{ marginTop: 6, color: "var(--status-failed)" }}>{error}</div>}
      {report && (
        <div role="status" style={{ marginTop: 6, color: "var(--text-muted)" }}>
          {report.backup && <div>Repaired. The original is saved as {report.backup}</div>}
          {report.issues.length === 0
            ? <div>No problems found in {report.entries.toLocaleString()} {report.entries === 1 ? "entry" : "entries"}.</div>
            : <ul style={{ margin: 0, paddingLeft: 16 }}>
                {report.issues.map((issue) => (
                  <li key={issue.kind} style={{ color: issue.fixable ? "var(--text-muted)" : "var(--text-dim)" }}>
                    {issue.message} <span style={{ color: "var(--text-dim)" }}>({issue.count === 1 ? "line" : "lines"} {issue.lines.join(", ")}{issue.count > issue.lines.length ? ", …" : ""})</span>
                  </li>
                ))}
              </ul>}
        </div>
      )}
    </section>
  );
}
