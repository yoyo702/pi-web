"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { joinFilePath } from "@/lib/file-paths";

// Keep a selection local to the rendered message, never across machines or chats.
const choices = new WeakMap<HTMLElement, { reference: string; path: string }>();
export function chosenFile(element: HTMLElement) {
  const choice = choices.get(element);
  return choice && choice.reference === element.dataset.outputPath ? choice.path : undefined;
}

type Lookup = { cwd: string; name: string; source?: HTMLElement; open: (path: string) => void };

export function useProjectFileLookup() {
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const dismiss = useCallback(() => setLookup(null), []);
  return {
    find: setLookup,
    picker: lookup && createPortal(<FilePicker lookup={lookup} dismiss={dismiss} />, document.body),
  };
}

function FilePicker({ lookup, dismiss }: { lookup: Lookup; dismiss: () => void }) {
  const { cwd, name, open } = lookup;
  const choose = useCallback((path: string) => {
    const reference = joinFilePath(cwd, name);
    if (lookup.source?.dataset.outputPath === reference) choices.set(lookup.source, { reference, path });
    dismiss();
    open(path);
  }, [lookup, dismiss, open, cwd, name]);
  const { fetch } = useWorkspaceScope();
  const dialog = useRef<HTMLDialogElement>(null);
  const [paths, setPaths] = useState<string[]>([]);
  const [status, setStatus] = useState("Searching this workspace…");
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const el = dialog.current!;
    el.showModal();
    async function search() {
      const response = await fetch("/api/file-index?" + new URLSearchParams({ cwd, includeIgnored: "1", basename: name }), { signal });
      if (!response.ok) throw new Error();
      const data = await response.json();
      // Older nodes return their capped file list. Never guess a missing match.
      const legacy = !Array.isArray(data.matches) && Array.isArray(data.files);
      const matches = legacy ? data.files.filter((p: unknown) =>
        typeof p === "string" && p.split("/").at(-1) === name) : data.matches;
      const truncated = data.truncated ?? (legacy ? true : undefined);
      if (signal.aborted) return;
      if (!Array.isArray(matches) || typeof truncated !== "boolean" || !matches.every(path =>
        typeof path === "string" && !path.includes("\\") && !path.includes(":") &&
        path.split("/").every(part => part && part !== "." && part !== "..") && path.split("/").at(-1) === name
      )) throw new Error();
      if (legacy && matches.includes(name)) {
        choose(joinFilePath(cwd, name));
        return;
      }
      if (matches.length === 1 && !truncated) {
        choose(joinFilePath(cwd, matches[0]));
        return;
      }
      setPaths(matches);
      setStatus(legacy ? "Limited file index. Update this machine’s pi-web server for full filename search."
        : truncated ? "Search incomplete. Only available matches are shown."
        : matches.length ? "Choose a file" : "File not found in this workspace.");
    }
    // Skip a discarded mount before starting a potentially expensive directory walk.
    queueMicrotask(() => {
      if (!signal.aborted) void search().catch(() => {
        if (!signal.aborted) setStatus("Could not search this workspace.");
      });
    });
    return () => { controller.abort(); el.close(); };
  }, [cwd, name, fetch, choose]);

  return <dialog ref={dialog} className="composer-actions-sheet" aria-label={name} onCancel={dismiss}>
    <div className="composer-actions-content">
      <header><strong style={{ overflowWrap: "anywhere" }}>{name}</strong>
        <button type="button" aria-label="Close" onClick={dismiss}><X /></button></header>
      <p role="status">{status}</p>
      <div className="composer-actions-results">{paths.map(path =>
        <button key={path} type="button" onClick={() => { choose(joinFilePath(cwd, path)); }}>{path}</button>
      )}</div>
    </div>
  </dialog>;
}
