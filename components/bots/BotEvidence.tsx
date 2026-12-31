"use client";
import { useEffect, useState } from "react";
import type { Evidence, Proof } from "@/lib/bot-evidence";
import { useUiLanguage } from "@/hooks/useUiLanguage";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { fetchJsonFor } from "@/lib/fetch-json";

export function BotEvidence({ botId, work, version, revision }: { revision?: string; botId: string; work: string; version?: string }) {
  const {
    messages: { tasks: t, botDesk: d, botActivity: a, review: r },
  } = useUiLanguage();
  const scope = useWorkspaceScope();
  const url = "/api/bots/evidence?" + new URLSearchParams({ id: botId, work });
  const [open, toggle] = useState(false),
    [rows, show] = useState<Evidence[]>(),
    [busy, wait] = useState(false);
  const [error, fail] = useState("");
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    fetchJsonFor(scope)
      .fetchJsonWithTimeout<Evidence[]>(url, { signal: controller.signal, cache: "no-store" })
      .then(({ response, body }) => {
        if (!response.ok || !Array.isArray(body)) throw Error();
        if (!controller.signal.aborted) { show(body); fail(""); }
      })
      .catch(() => {
        if (!controller.signal.aborted) fail(d.loadError);
      });
    return () => controller.abort();
  }, [scope, url, open, d.loadError, revision]);
  async function upload(file: File) {
    if (!version || busy) return;
    wait(true);
    fail("");
    try {
      if (file.size > 12 * 1024 * 1024) throw Error();
      const response = await scope.fetch(url + "&" + new URLSearchParams({ version, name: file.name }), {
        method: "POST",
        headers: { "X-Bot-Evidence": "1" },
        body: file,
      });
      if (!response.ok) throw Error();
      show(await response.json());
    } catch {
      fail(d.uploadError);
    } finally {
      wait(false);
    }
  }
  async function download(file: Proof) {
    try {
      const response = await scope.fetch(url + "&file=" + encodeURIComponent(file.id));
      if (!response.ok) throw Error();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(await response.blob());
      a.download = file.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    } catch {
      fail(d.loadError);
    }
  }
  return (
    <details
      className="bot-history"
      onToggle={(e) => {
        if (e.target === e.currentTarget) {
          toggle(e.currentTarget.open);
          fail("");
        }
      }}
    >
      <summary>{d.evidence}</summary>
      {open && (
        <>
          {version && (
            <label>
              {d.upload}
              <small>{d.limit}</small>
              <input
                type="file"
                disabled={busy || !rows}
                accept="image/png,image/jpeg,image/webp,video/webm,video/mp4,.txt,.json,.log"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void upload(file);
                  e.target.value = "";
                }}
              />
            </label>
          )}
          {error && <span role="alert">{error}</span>}
          {!error && (!rows ? r.loading : !rows.length ? d.noRecords : null)}
          {rows?.map((record, i) => (
            <details key={[record.at, record.version ?? i].join("-")}>
              <summary>
                {new Date(record.at).toLocaleString()} · {record.retrospective ? t.retrospective : record.finding || record.correction ? t.finding : record.version?.slice(0, 10) || d.run}
              </summary>
              {record.finding && <p>{record.finding}</p>}
              {record.correction && <p>{t.correction[record.correction]}</p>}
              {record.retrospective && <p>{record.retrospective}</p>}
              {record.checks?.map((check, n) => (
                <div key={n}>
                  {check.ok ? "✓" : "✕"} {check.command}
                  {check.output && <pre>{check.output}</pre>}
                </div>
              ))}
              {record.skipped?.map((command, n) => (
                <div key={n}>
                  {a.skipped} · {command}
                </div>
              ))}
              {record.files.map((f) => (
                <button key={f.id} type="button" className="bot-button" onClick={() => void download(f)}>
                  ↓ {f.name}
                </button>
              ))}
            </details>
          ))}
        </>
      )}
    </details>
  );
}
