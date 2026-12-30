"use client";

import { useState } from "react";
import { DiffView } from "@/components/DiffView";
import { formatMessage } from "@/lib/ui-messages";
import { useUiLanguage } from "@/hooks/useUiLanguage";
import { archivedFailure, type BotWork } from "@/lib/bot-types";
import { fetchJsonFor } from "@/lib/fetch-json";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";

type Preview = { version?: string; base?: string; from?: string; patch?: string; truncated?: boolean; messages?: { role: string; text: string }[]; error?: string };
export function WorkReview({ work, mode, reviewed }: { reviewed?(version?: string): void; work: BotWork; mode: "diff" | "read" }) {
  const { tasks: t, review } = useUiLanguage().messages;
  const [view, setView] = useState<Preview | null>(null), [busy, setBusy] = useState(false);
  const { fetchJsonWithTimeout } = fetchJsonFor(useWorkspaceScope());
  async function load() {
    setBusy(true);
    try {
      const { body } = await fetchJsonWithTimeout<Preview>(`/api/bots?id=${work.botId}&work=${work.id}&${mode}=1`, { cache: "no-store" }, 15000);
      if (body?.version) reviewed?.(body.version);
      setView(body ?? { error: t.loadSessionError });
    } catch { setView({ error: t.readError }); }
    finally { setBusy(false); }
  }
  return <>
    <button type="button" className="bot-button" disabled={busy} onClick={() => void load()}>{mode === "diff" ? t.viewDiff : t.readSession}</button>
    {view && <div className="bot-review">
      <div className="bot-actions"><strong>{work.title}</strong><button className="bot-button" disabled={busy} onClick={() => void load()}>{review.refresh}</button><button className="bot-button" onClick={() => setView(null)}>{review.close}</button></div>
      <small>{work.cwd}</small>
      {view.error && <p role="alert">{view.error}</p>}
      {view.base && <><p>{view.base} · {view.from?.slice(0, 9)} → {work.worktree?.branch ?? t.tree}</p>
        {view.patch ? <DiffView patch={view.patch} /> : <p>{t.noChanges}</p>}{view.truncated && <p>{t.partial}</p>}</>}
      {view.messages?.map((m, i) => <div key={i}><strong>{m.role}</strong><pre>{m.text}</pre></div>)}
      {view.messages?.length === 0 && <p>{t.noMessages}</p>}
    </div>}
  </>;
}

export function useHistory(id: string, recent: BotWork[]) {
  const { fetchJsonWithTimeout } = fetchJsonFor(useWorkspaceScope());
  const { access: l, tasks: t } = useUiLanguage().messages;
  const [expanded, expand] = useState(false);
  const [history, set] = useState<BotWork[]>([]), [query, search] = useState(""), [status, select] = useState("");
  const [date, day] = useState(""), [error, fail] = useState("");
  async function load() {
    try {
      const { body } = await fetchJsonWithTimeout<{works: BotWork[]}>(`/api/bots?id=${id}&history=1`, { cache: "no-store" }, 15000);
      if (!body?.works) throw new Error();
      set(body.works); fail("");
    } catch { fail(t.historyError); }
  }
  const works = [...recent, ...history.filter((w) => w.botId === id && !recent.some((r) => r.id === w.id))].filter((w) => {
    const created = new Date(w.createdAt);
    const local = new Date(w.createdAt - created.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    return (!date || local === date) && (!status || w.status === status) &&
      [w.id, w.title, w.projectLabel, w.projectRoot, w.chatId, w.worker, w.engine, w.result, w.error, w.retryOf].join(" ").toLowerCase().includes(query.toLowerCase().trim());
  });
  const controls = <details className="bot-filters" onToggle={(event) => {
    expand(event.currentTarget.open);
    if (event.currentTarget.open) void load();
  }}>
    <summary>{l.workHistory} {query || status || date ? "· " + formatMessage(t.matches, { count: works.length }) : ""}</summary>
    <input type="search" placeholder={t.search} value={query} onChange={(e) => search(e.target.value)} />
    <input aria-label={t.started} type="date" value={date} onChange={(e) => day(e.target.value)} />
    <select aria-label={t.statusLabel} value={status} onChange={(e) => select(e.target.value)}><option value="">{t.all}</option>
      {Object.entries(t.status).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>
    <button className="bot-button" onClick={() => { search(""); select(""); day(""); }}>{t.clear}</button>
    <small>{t.historyHint}</small>{error && <p role="alert">{error}</p>}
  </details>;
  return {
    controls, filtered: !!(query || status || date), reloadHistory: load,
    works: works.filter((work) => !archivedFailure(work)),
    archived: expanded ? works.filter(archivedFailure) : [],
  };
}
