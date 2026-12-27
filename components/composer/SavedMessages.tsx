import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { workspaceService } from "@/lib/workspace-scope";

import { useState } from "react";
import { LocateFixed, Bookmark, BookmarkCheck, Trash2 } from "lucide-react";

function key(cwd: string) { return "pi-web:saved-messages:v1:" + cwd; }

export type Saved = { text: string; conversation?: string; entry?: string };
function identity({ conversation, entry, text }: Saved) {
  return JSON.stringify(conversation && entry ? [conversation, "entry", entry] : [conversation, "text", text]);
}
export function SavedMessages({ cwd, message, select, conversation, sourceId, locate }: {
  conversation?: string; sourceId?: string; locate?: (entry: string) => void;
  cwd: string; message?: string; select?: (value: Saved) => void;
}) {
  const scope = useWorkspaceScope();
  const { load, read } = savedMessagesFor(scope);
  const { workspaceStorage } = scope;

  const [items, setItems] = useState(() => load(cwd));
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  function change(row: Saved, remove: boolean) {
    const { text } = row;
    try {
      const next = read(cwd).filter(item => identity(item) !== identity(row));
      if (!remove) {
        if (next.length >= 50) return setError("Remove a saved message first (50 per project).");
        if (text.length > 32000) return setError("Only messages up to 32,000 characters can be saved.");
        next.unshift(row);
      }
      if (next.length) workspaceStorage.setItem(key(cwd), JSON.stringify(next));
      else workspaceStorage.removeItem(key(cwd));
      setItems(next);
      setError("");
    } catch { setError("Could not update browser storage."); }
  }
  if (!items) return <p role="alert">Saved messages unavailable on this browser.</p>;
  const current = { text: message ?? "", conversation, entry: sourceId };
  const saved = !!message && items.some(item => identity(item) === identity(current));
  const matches = items.filter(item => item.text.toLowerCase().includes(query.trim().toLowerCase()));
  return <>
    {message ? <button type="button" onClick={() => change(current, saved)}>
      {saved ? <BookmarkCheck /> : <Bookmark />}{saved ? "Remove saved message" : "Save message on this device"}
    </button> : <>
      <p>Text saved for this project on this browser. Select to quote or ask in side chat.</p>
      <input type="search" aria-label="Search saved messages" placeholder="Search saved messages" value={query} onChange={e => setQuery(e.target.value)} />
      {!matches.length && <p>{items.length ? "No matches" : "Use Quote message to save text."}</p>}
      <div className="composer-actions-results">{matches.map(({ text, conversation: origin, entry }) => <div className="saved-message" key={identity({ text, conversation: origin, entry })}>
        <button type="button" onClick={() => select?.({ text, conversation: origin, entry })}>{text.length > 180 ? text.slice(0, 180) + "…" : text}</button>
        {entry && origin === conversation && locate && <button type="button" className="saved-locate" aria-label="Locate original message" title="Locate original message" onClick={() => locate(entry)}><LocateFixed /></button>}
        <button type="button" aria-label="Remove saved message" onClick={() => change({ text, conversation: origin, entry }, true)}><Trash2 /></button>
      </div>)}</div>
    </>}
    {error && <p role="alert">{error}</p>}
  </>;
}

const savedMessagesFor = workspaceService(scope => {
  const { workspaceStorage } = scope;
  function read(cwd: string): Saved[] {
    const items = JSON.parse(workspaceStorage.getItem(key(cwd)) ?? "[]");
    if (!Array.isArray(items) || items.some(item => typeof item !== "string" && typeof item?.text !== "string")) throw new Error();
    return items.map(item => typeof item === "string" ? { text: item } : item);
  }

  function load(cwd: string) {
    try { return read(cwd); } catch { return null; }
  }

  return { load, read };
});
