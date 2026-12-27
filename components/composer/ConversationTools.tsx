import { copyText } from "@/lib/clipboard";
import { useState, createContext, useContext } from "react";
import { ArrowDown, Copy, Trash2, Archive } from "lucide-react";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";

export const OutlineContext = createContext<() => { text: string; jump: (done: (found: boolean) => void) => void }[]>(() => []);

let jumpId = 0;
export function revealPrompt(row: HTMLElement | null | undefined) {
  if (!row?.isConnected) return false;
  row.scrollIntoView({ block: "start", behavior: "instant" });
  const id = String(++jumpId);
  row.dataset.outlineTarget = id;
  setTimeout(() => {
    if (row.dataset.outlineTarget === id) delete row.dataset.outlineTarget;
  }, 2500);
  return true;
}

export function ConversationOutline({ close, notify }: { close: () => void; notify: (message: string) => void }) {
  const entries = useContext(OutlineContext)();
  const [query, setQuery] = useState("");
  const [result, setResult] = useState("");
  const [limit, setLimit] = useState(60);
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const rows = entries.map((row, index) => ({ ...row, position: index + 1 })).filter(row => {
    const text = row.text.toLowerCase();
    return terms.every(term => text.includes(term));
  }).reverse();
  function excerpt(text: string) {
    const offset = Math.max(0, text.toLowerCase().indexOf(terms[0] ?? "") - 40);
    return (offset ? "…" : "") + text.slice(offset, offset + 160) + (text.length > offset + 160 ? "…" : "");
  }
  return <>
    <input type="search" placeholder="Search loaded prompts" aria-label="Search loaded prompts" value={query}
      onChange={event => { setQuery(event.target.value); setLimit(60); }} />
    <p>{rows.length} of {entries.length} loaded prompts · Select to jump to chat</p>
    {result && <p role="status">{result}</p>}
    <div className="composer-actions-results">{rows.slice(0, limit).map(({ text, jump, position }) =>
      <div className="saved-message" key={position}>
        <button type="button" onClick={() => {
          close();
          requestAnimationFrame(() => jump(found => notify(found
            ? "Jumped to prompt " + position + " of " + entries.length
            : "Prompt unavailable. Reopen the outline to try again.")));
        }}><small className="outline-number">#{position}</small><span>{excerpt(text)}</span></button>
        <button type="button" aria-label="Copy prompt" onClick={async () => {
          try { await copyText(text); setResult("Copied"); } catch { setResult("Could not copy"); }
        }}><Copy /></button>
      </div>)}
      {rows.length > limit && <button type="button" onClick={() => setLimit(limit + 60)}><ArrowDown />More prompts</button>}
    </div>
  </>;
}

export function DraftShelf({ draftKey, value, replace, close }: {
  draftKey: string; value: string; replace: (value: string) => void; close: () => void;
}) {
  const { workspaceStorage } = useWorkspaceScope();
  const key = "pi-web:stash:v1:" + draftKey;
  const read = (): string[] => {
    const entries: unknown = JSON.parse(workspaceStorage.getItem(key) ?? "[]");
    if (!Array.isArray(entries) || entries.some(entry => typeof entry !== "string")) throw Error();
    return entries;
  };
  const [entries, setEntries] = useState(() => { try { return read(); } catch { return null; } });
  const [error, setError] = useState("");
  function change(text: string, remove = false) {
    try {
      const updated = read().filter(entry => entry !== text);
      if (!remove) {
        if (updated.length >= 10 || text.length > 32000) return setError("Limit of 10 drafts, 32,000 characters each.");
        updated.unshift(text);
      }
      workspaceStorage.setItem(key, JSON.stringify(updated));
      setEntries(updated);
      setError("");
      if (!remove) { replace(""); close(); }
    } catch { setError("Could not save changes. Check browser storage."); }
  }
  return <>
    <p>Text only, on this device for this conversation. Attachments stay in the composer.</p>
    <button type="button" disabled={!entries || !value.trim()} onClick={() => change(value)}><Archive />Stash current text</button>
    {(!entries || error) && <p role="alert">{error || "Drafts unavailable"}</p>}
    <div className="composer-actions-results">{entries?.map(text => <div className="saved-message" key={text}>
      <button type="button" onClick={() => { replace(value ? value + "\n" + text : text); close(); }}>{text.slice(0, 160)}</button>
      <button type="button" aria-label="Delete stashed draft" onClick={() => change(text, true)}><Trash2 /></button>
    </div>)}</div>
  </>;
}
