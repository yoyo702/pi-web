import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { workspaceService } from "@/lib/workspace-scope";

import { useState } from "react";
import { Bookmark, BookmarkCheck, Trash2 } from "lucide-react";

function key(cwd: string) { return "pi-web:saved-messages:v1:" + cwd; }

export function SavedMessages({ cwd, message, select }: {
  cwd: string; message?: string; select: (value: string) => void;
}) {
  const scope = useWorkspaceScope();
  const { load, read } = savedMessagesFor(scope);
  const { workspaceStorage } = scope;

  const [items, setItems] = useState(() => load(cwd));
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  function change(text: string, remove: boolean) {
    try {
      const next = read(cwd).filter(item => item !== text);
      if (!remove) {
        if (next.length >= 50) return setError("Remove a saved message first (50 per project).");
        if (text.length > 32000) return setError("Only messages up to 32,000 characters can be saved.");
        next.unshift(text);
      }
      if (next.length) workspaceStorage.setItem(key(cwd), JSON.stringify(next));
      else workspaceStorage.removeItem(key(cwd));
      setItems(next);
      setError("");
    } catch { setError("Could not update browser storage."); }
  }
  if (!items) return <p role="alert">Saved messages unavailable on this browser.</p>;
  const saved = !!message && items.includes(message);
  const matches = items.filter(item => item.toLowerCase().includes(query.trim().toLowerCase()));
  return <>
    {message ? <button type="button" onClick={() => change(message, saved)}>
      {saved ? <BookmarkCheck /> : <Bookmark />}{saved ? "Remove saved message" : "Save message on this device"}
    </button> : <>
      <p>Text saved for this project on this browser. Select to quote or ask in side chat.</p>
      <input type="search" aria-label="Search saved messages" placeholder="Search saved messages" value={query} onChange={e => setQuery(e.target.value)} />
      {!matches.length && <p>{items.length ? "No matches" : "Use Quote message to save text."}</p>}
      <div className="composer-actions-results">{matches.map(text => <div className="saved-message" key={text}>
        <button type="button" onClick={() => select(text)}>{text.length > 180 ? text.slice(0, 180) + "…" : text}</button>
        <button type="button" aria-label="Remove saved message" onClick={() => change(text, true)}><Trash2 /></button>
      </div>)}</div>
    </>}
    {error && <p role="alert">{error}</p>}
  </>;
}

const savedMessagesFor = workspaceService(scope => {
  const { workspaceStorage } = scope;
  function read(cwd: string): string[] {
    const items = JSON.parse(workspaceStorage.getItem(key(cwd)) ?? "[]");
    if (!Array.isArray(items) || items.some(item => typeof item !== "string")) throw new Error();
    return items;
  }

  function load(cwd: string) {
    try { return read(cwd); } catch { return null; }
  }

  return { load, read };
});
