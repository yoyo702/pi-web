import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useEffect, useState } from "react";
import { buildAtMentionText, type FileIndexEntry } from "@/lib/file-fuzzy";

export function ProjectFilePicker({ cwd, select, rawPath }: { cwd: string; rawPath?: boolean; select: (text: string) => void }) {
  const scope = useWorkspaceScope();
  const { fetch } = scope;

  const [query, setQuery] = useState("");
  const [paths, setPaths] = useState<string[]>([]);
  const [status, setStatus] = useState("Loading files…");
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fetch("/api/file-index?" + new URLSearchParams({ cwd, q: query.trim() }), { signal: controller.signal });
        if (!response.ok) throw new Error();
        const data: { files?: string[]; matches?: FileIndexEntry[] } = await response.json();
        if (controller.signal.aborted) return;
        const found = data.files ?? data.matches?.filter(item => !item.isDir).map(item => item.path) ?? [];
        setPaths(found.slice(0, 100));
        setStatus(found.length ? "" : "No matching files");
      } catch { if (!controller.signal.aborted) setStatus("Could not load project files."); }
    }, query ? 160 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [cwd, fetch, query]);
  return <>
    <input type="search" placeholder="Search project files" aria-label="Search project files" value={query}
      onChange={event => { setQuery(event.target.value); setStatus("Searching…"); setPaths([]); }} />
    {status && <p role="status">{status}</p>}
    <div className="composer-actions-results">{paths.map(path => <button type="button" key={path} onClick={() => select(rawPath ? path : buildAtMentionText(path, false))}>{path}</button>)}</div>
  </>;
}
