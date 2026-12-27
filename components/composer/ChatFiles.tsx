"use client";

import { OutputPreview } from "./OutputPreview";
import { OutputLibrary } from "./OutputLibrary";
import { useMemo, useState } from "react";
import {
  FileText,
  MapPin,
  FileDiff,
  Search,
  FolderOpen,
  CheckCircle2,
  ChevronRight,
  FileCode2,
  FileImage,
} from "lucide-react";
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
    items.set(key, {
      path,
      entry,
      change,
      source: element,
      name: change || selected ? undefined : element.dataset.outputName,
    });
  }
  return [...items.values()].reverse();
}

export function ChatFiles({
  previewPath,
  previewFile,
  files,
  cwd,
  draft,
  locate,
  close,
}: {
  previewPath: string;
  previewFile: (path: string) => void;
  files: Output[];
  cwd: string;
  draft?: string;
  locate: (entry: string) => void;
  close: () => void;
}) {
  const { find, picker } = useProjectFileLookup();
  const actions = useWorkspaceActions();
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const groups = useMemo(() => {
    const paths = new Map<string, Output[]>();
    for (const file of files) {
      const key = JSON.stringify([file.name ?? "", file.path]);
      const group = paths.get(key);
      if (group) group.push(file);
      else paths.set(key, [file]);
    }
    return [...paths.values()];
  }, [files]);
  const visible = groups.filter(([file]) => file.path.toLowerCase().includes(query.trim().toLowerCase()));
  const sessionId = draft && !/^(codex|claude|new):/.test(draft) ? draft : undefined;
  function changes(change: HTMLButtonElement) {
    if (!change.isConnected) return setError("Reopen outputs to refresh the file list.");
    close();
    change.click();
  }
  return (
    <div className="output-browser">
      {picker}
      <div className="output-list">
        <div className="output-feedback" role="status" aria-live="polite">
          {visible.length > 0 ? (
            <>
              <CheckCircle2 aria-hidden="true" />
              <span>
                {query.trim()
                  ? visible.length + " of " + groups.length + " files"
                  : "Found " + visible.length + (visible.length === 1 ? " file" : " files") + " in loaded replies"}
              </span>
            </>
          ) : (
            <>
              <FolderOpen aria-hidden="true" />
              {groups.length ? "No matching files" : "No files in loaded replies"}
            </>
          )}
        </div>
        {!!groups.length && (
          <label className="output-search">
            <Search aria-hidden="true" />
            <input
              type="search"
              aria-label="Filter outputs"
              placeholder="Search by name or path"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
        )}
        {error && <p role="alert">{error}</p>}
        {!visible.length && (
          <div className="output-empty">
            {groups.length ? (
              <button type="button" onClick={() => setQuery("")}>
                Clear search
              </button>
            ) : (
              <p>Files linked or edited by the assistant appear here. Load earlier messages to include older files.</p>
            )}
          </div>
        )}
        <div className="output-rows">
          {visible.map((group) => {
            const { path, entry, name, source } = group[0];
            const resolved = source && chosenFile(source);
            const label = getRelativeFilePath(resolved || path, cwd);
            const change = group.find((f) => f.change)?.change;
            const Icon = /\.(png|jpe?g|gif|webp|avif)$/i.test(label)
              ? FileImage
              : /\.(js|ts|tsx|jsx|css|html|json|py|go|rs)$/i.test(label)
                ? FileCode2
                : FileText;
            const selected = previewPath === (resolved || path);
            return (
              <section key={JSON.stringify([entry, path])} className="chat-output" data-selected={selected}>
                <button
                  type="button"
                  className="output-file"
                  aria-pressed={selected}
                  title={"Preview " + label}
                  onClick={() => {
                    setError("");
                    if (name && !resolved) find({ cwd, name, source, open: previewFile });
                    else previewFile(resolved || path);
                  }}
                >
                  <span className="output-icon">
                    <Icon />
                  </span>
                  <span className="output-label">{label}</span>
                  <span className="output-action">
                    {selected ? "Viewing" : "Preview"}
                    <ChevronRight />
                  </span>
                </button>
                <div className="output-links">
                  <span className="output-kind" data-edit={!!change}>
                    {change ? "Edited" : "Linked"}
                  </span>
                  {change && (
                    <button type="button" onClick={() => changes(change)}>
                      <FileDiff />
                      Changes
                    </button>
                  )}
                  {group.length === 1 ? (
                    <button type="button" onClick={() => locate(entry)} title="Jump to this reply">
                      <MapPin />
                      Source
                    </button>
                  ) : (
                    <details>
                      <summary>{group.length} replies</summary>
                      {group.map((file, i) => (
                        <div key={file.entry}>
                          <button type="button" onClick={() => locate(file.entry)}>
                            {i === 0 ? "Latest reply" : "Reply " + (group.length - i)}
                          </button>
                          {file.change && (
                            <button type="button" onClick={() => changes(file.change!)}>
                              Changes
                            </button>
                          )}
                        </div>
                      ))}
                    </details>
                  )}
                </div>
              </section>
            );
          })}
        </div>
        <OutputLibrary {...{ cwd, files, draft, close, locate, previewFile }} />
      </div>
      {previewPath && (
        <OutputPreview
          key={previewPath}
          path={previewPath}
          cwd={cwd}
          sessionId={sessionId}
          onOpen={() => {
            close();
            actions.openFile(previewPath, { sourceSessionId: sessionId });
          }}
        />
      )}
    </div>
  );
}
