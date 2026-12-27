"use client";

import { useState } from "react";
import { FileText, MapPin, ExternalLink, FileDiff } from "lucide-react";
import { useWorkspaceActions } from "@/components/workspace/WorkspaceActions";
import { chosenFile, useProjectFileLookup } from "@/components/ProjectFileLookup";
import { getRelativeFilePath } from "@/lib/file-paths";

export type Output = { path: string; entry: string; name?: string; source?: HTMLElement; change?: HTMLButtonElement };

// Only include assistant links already resolved by MarkdownBody and recorded tool edits.
// Never follow a URL or fetch a file just because it appeared in a message.
export function loadedOutputs(root?: HTMLElement | null) {
  const items = new Map<string, Output>();
  for (const element of root?.querySelectorAll<HTMLElement>("[data-output-path]") ?? []) {
    const row = element.closest<HTMLElement>("[data-entry-id]");
    const selected = element.dataset.outputName && chosenFile(element);
    const path = selected || element.dataset.outputPath;
    const entry = element.dataset.outputEntry ?? row?.dataset.entryId;
    if (!entry || !path || row?.hasAttribute("data-prompt")) continue;
    const key = JSON.stringify([entry, path]);
    const change = element instanceof HTMLButtonElement ? element : items.get(key)?.change;
    items.set(key, { path, entry, change, source: element, name: change || selected ? undefined : element.dataset.outputName });
  }
  return [...items.values()].reverse();
}

export function ChatFiles({ files, cwd, draft, locate, close }: {
  files: Output[]; cwd: string; draft?: string; locate: (entry: string) => void; close: () => void;
}) {
  const { find, picker } = useProjectFileLookup();
  const actions = useWorkspaceActions();
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const visible = files.filter(file => file.path.toLowerCase().includes(query.trim().toLowerCase()));
  return <>
    {picker}
    <input type="search" aria-label="Filter outputs" placeholder="Find a file" value={query} onChange={e => setQuery(e.target.value)} />
    <p>Loaded replies · Preview opens the current file. Changes opens the recorded version.</p>
    {error && <p role="alert">{error}</p>}
    {!visible.length && <p>No linked files or recorded edits found.</p>}
    <div className="composer-actions-results">{visible.map(({ path, entry, change, name, source }) =>
      <section key={JSON.stringify([entry, path])} className="chat-output">
        <strong><FileText />{getRelativeFilePath(path, cwd)}</strong>
        <small>Reply {entry.slice(-12)}</small>
        <div>
          <button type="button" onClick={() => {
            const open = (resolved: string) => {
              close();
              actions.openFile(resolved, { sourceSessionId: draft && !/^(codex|claude|new):/.test(draft) ? draft : undefined });
            };
            if (name) find({ cwd, name, source, open });
            else open(path);
          }}><ExternalLink />Preview</button>
          {change && <button type="button" onClick={() => {
            if (!change.isConnected) return setError("Reopen outputs to refresh the file list.");
            close();
            change.click();
          }}><FileDiff />Changes</button>}
          <button type="button" onClick={() => locate(entry)}><MapPin />Source</button>
        </div>
      </section>)}</div>
  </>;
}
