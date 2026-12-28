"use client";

import { Search, X } from "lucide-react";

export function SearchField({ label, placeholder, value, autoFocus, onChange }: { label: string; placeholder: string; value: string; autoFocus?: boolean; onChange(value: string): void }) {
  return <label className="search-field">
    <Search size={13} aria-hidden="true" />
    <input type="search" aria-label={label} placeholder={placeholder} value={value} autoFocus={autoFocus} onChange={(event) => onChange(event.target.value)} />
    {value && <button type="button" aria-label={`Clear ${label.replace(/^Search /, "")} search`} title="Clear" onClick={() => onChange("")}><X size={13} aria-hidden="true" /></button>}
  </label>;
}

/** Above any list of chats: what to look for, and whether among those put away. `kind` is whose list it is. */
export function ChatListTools({ kind, query, archived, onQuery, onArchived }: { kind: string; query: string; archived: boolean; onQuery(query: string): void; onArchived(archived: boolean): void }) {
  return <div className="chat-list-tools">
    <SearchField label={`Search ${kind} sessions`} placeholder="Search sessions" value={query} onChange={onQuery} />
    <div role="group" aria-label={`${kind} session filter`}>
      <button type="button" aria-pressed={!archived} onClick={() => onArchived(false)}>Active</button>
      <button type="button" aria-pressed={archived} onClick={() => onArchived(true)}>Archived</button>
    </div>
  </div>;
}
