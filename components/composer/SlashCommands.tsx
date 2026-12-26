import { useState } from "react";

export function SlashCommands({ commands, loading, insert }: {
  commands: { name: string; description?: string }[]; loading?: boolean; insert: (text: string, prepend: boolean) => void;
}) {
  const [query, setQuery] = useState("");
  const matches = commands.filter(c => (c.name + " " + (c.description ?? "")).toLowerCase().includes(query.trim().replace(/^\//, "").toLowerCase()));
  return <>
    <input type="search" placeholder="Search commands" aria-label="Search commands" value={query} onChange={event => setQuery(event.target.value)} />
    {loading && <p role="status">Loading commands…</p>}
    {!loading && !matches.length && <p>No matching commands</p>}
    <div className="composer-actions-results">{matches.map((c, i) => <button type="button" key={i} onClick={() => insert("/" + c.name + " ", true)}>
      <span>/{c.name}{c.description && <small>{c.description}</small>}</span>
    </button>)}</div>
  </>;
}
