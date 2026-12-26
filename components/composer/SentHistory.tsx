import { sentHistoryClientFor } from "@/lib/sent-history-client";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useEffect, useRef, useState } from "react";
import { type SentHistoryResult } from "@/lib/sent-history-client";

export function SentHistory({ cwd, history, select }: { cwd?: string | null; history: string[]; select: (text: string) => void }) {
  const scope = useWorkspaceScope();
  const { workspaceHistory, originalCodexInputs } = sentHistoryClientFor(scope);

  const [query, setQuery] = useState("");
  const [saved, setSaved] = useState<SentHistoryResult | null>(null);
  const [retry, setRetry] = useState(0);
  const [status, setStatus] = useState(cwd ? "Loading workspace history…" : "");
  const [failed, setFailed] = useState(false);
  const [originals, setOriginals] = useState<string[] | null>(null);
  const [opening, setOpening] = useState(false);
  const detail = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!cwd) return;
    const controller = new AbortController();
    workspaceHistory(cwd, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setSaved(result);
      setFailed(result.partial);
      setStatus(result.partial ? "Some conversations could not be read." : result.limited ? "Showing recent messages only." : "");
    }).catch(() => {
      if (controller.signal.aborted) return;
      setFailed(true);
      setStatus("Could not load workspace history.");
    });
    return () => { controller.abort(); detail.current?.abort(); };
  }, [cwd, retry, workspaceHistory]);
  const matches = (text: string) => text.trim() && text.toLowerCase().includes(query.trim().toLowerCase());
  const entries = (originals ?? [...new Set([...history.slice(-50).reverse(), ...(saved?.messages ?? [])])]).filter(matches);
  const previews = originals ? [] : saved?.previews.filter(p => matches(p.text)) ?? [];
  async function openOriginals(id: string) {
    if (!cwd || opening) return;
    const controller = new AbortController();
    detail.current = controller;
    setOpening(true);
    try {
      const inputs = await originalCodexInputs(id, cwd, controller.signal);
      if (!controller.signal.aborted) { setOriginals(inputs); setQuery(""); }
    } catch {
      if (!controller.signal.aborted) setStatus("Could not load the original prompts. Select the preview to retry.");
    } finally { setOpening(false); }
  }
  return <>
    <input type="search" placeholder="Search sent messages" aria-label="Search sent messages" value={query} onChange={event => setQuery(event.target.value)} />
    {originals ? <button type="button" onClick={() => setOriginals(null)}>Back to workspace history</button> : <>
      {status && <p role="status">{status}</p>}
      {failed && <button type="button" onClick={() => { setFailed(false); setStatus("Loading workspace history…"); setRetry(n => n + 1); }}>Retry</button>}
      {previews.length > 0 && <p>Codex previews may be shortened. Select one to open the Codex runtime and choose the original prompt.</p>}
    </>}
    {!failed && (saved || !cwd) && !entries.length && !previews.length && <p>{query ? "No matching messages" : saved?.limited ? "No prompts found in recent messages." : "No sent messages in this workspace yet."}</p>}
    <div className="composer-actions-results" role="listbox" aria-label="Input history">
      {entries.map(text => <button type="button" role="option" aria-selected={false} key={text} onClick={() => select(text)}><span>{text}</span></button>)}
      {previews.map(({ id, text }, index) => <button type="button" role="option" aria-selected={false} disabled={opening} key={id + index} onClick={() => void openOriginals(id)}><span><small>Codex preview</small>{text}</span></button>)}
    </div>
  </>;
}
