import { Bookmark, ChevronRight } from "lucide-react";
import { confirmAction } from "@/lib/confirm-action";
import { useState } from "react";
import { createTwoFilesPatch } from "diff";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useWorkspaceActions } from "@/components/workspace/WorkspaceActions";
import { encodeFilePathForApi, getRelativeFilePath } from "@/lib/file-paths";
import type { Output } from "./ChatFiles";

import { readOutputs, type Version, type Saved } from "@/lib/workbench-files";
import { chatPorts } from "./ChatBridge";
export function OutputLibrary({
  cwd,
  files,
  draft,
  close,
  locate,
  previewFile,
}: {
  cwd: string;
  files: Output[];
  draft?: string;
  close: () => void;
  previewFile: (path: string) => void;
  locate: (id: string) => void;
}) {
  const scope = useWorkspaceScope();
  const { workspaceStorage, fetch } = scope;
  const { insertPiDraft, openCodexChat, openClaudeChat } = useWorkspaceActions();
  const key = "pi-web:outputs:v1:" + cwd;
  const [error, setError] = useState("");
  const [notice, notify] = useState("");
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState("");
  const [preview, setPreview] = useState("");
  function read(): Saved[] {
    return readOutputs(workspaceStorage.getItem(key));
  }
  async function source(origin: string, entry: string) {
    if (origin === draft) return locate(entry);
    const target = { sessionId: origin.slice(origin.indexOf(":") + 1), sessionName: "", cwd };
    if (origin.startsWith("codex:")) openCodexChat({ ...target, approvalPolicy: "untrusted" });
    else if (origin.startsWith("claude:")) openClaudeChat(target);
    else {
      const error = await insertPiDraft("", origin);
      if (error) return setError(error);
    }
    close();
    for (let i = 0; i < 50; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const port = [...chatPorts(scope).entries()].map(([, p]) => p).find((p) => p.cwd === cwd && p.draft === origin);
      if (port?.locate(entry, i < 49)) return;
    }
  }
  const [saved, setSaved] = useState<Saved[]>(() => {
    try {
      return read();
    } catch {
      return [];
    }
  });
  const options = Array.from(new Map(files.filter((f) => !f.name).map((f) => [f.path, f])).keys());
  const [selected, select] = useState(options[0] ?? "");
  function update(path: string, action: "pin" | "forget" | "snapshot" | "auto", version?: Version) {
    try {
      const list = read();
      const item: Saved = list.find((s) => s.path === path) ?? { path, versions: [] };
      if (action === "auto") item.automatic = !item.automatic;
      const unchanged = version && item.versions[0]?.text === version.text;
      if (version && !unchanged) item.versions = [version, ...item.versions].slice(0, 8);
      const next = list.filter((s) => s.path !== path);
      if (action !== "forget") next.unshift(item);
      const raw = JSON.stringify(next);
      if (raw.length > 500000 || next.length > 50) return setError("Library full. Remove an old pin to save more.");
      workspaceStorage.setItem(key, raw);
      setSaved(next);
      notify(
        action === "snapshot"
          ? unchanged
            ? "Already up to date"
            : "Snapshot saved"
          : action === "pin"
            ? "File pinned"
            : action === "forget"
              ? "Pin removed"
              : item.automatic
                ? "Auto-snapshot enabled"
                : "Auto-snapshot disabled",
      );
      setError("");
      setPreview("");
    } catch {
      setError("Could not read or save this browser’s library.");
    }
  }
  async function snapshot(path: string) {
    setBusy(true);
    try {
      const params = new URLSearchParams({ type: "read" });
      if (draft && !/^(codex|claude|new):/.test(draft)) params.set("sessionId", draft);
      const response = await fetch("/api/files/" + encodeFilePathForApi(path) + "?" + params, {
        cache: "no-store",
        signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) throw Error();
      const data = await response.json();
      if (data.binary || data.truncated || typeof data.content !== "string" || data.content.length > 80000)
        throw Error();
      update(path, "snapshot", {
        text: data.content,
        date: Date.now(),
        entry: files.find((f) => f.path === path)?.entry ?? "",
        draft,
      });
    } catch {
      setError("Cannot snapshot this file. Choose an accessible text file up to 80,000 characters.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="workbench-tools">
      <summary>
        <Bookmark />
        <span>Project library · {saved.length} pinned</span>
        <ChevronRight />
      </summary>
      {!error && (busy || notice) && (
        <div className="output-feedback" role="status">
          {busy ? "Saving snapshot…" : notice}
        </div>
      )}
      <p>
        Saved only in this browser. Snapshot saves the current file text, up to 8 versions. Removing a pin deletes its
        saved copies.
      </p>
      {!!options.length && (
        <>
          <select aria-label="Choose an output" value={selected} onChange={(e) => select(e.target.value)}>
            {options.map((path) => (
              <option key={path} value={path}>
                {getRelativeFilePath(path, cwd)}
              </option>
            ))}
          </select>
          <button disabled={busy || !selected} onClick={() => update(selected, "pin")}>
            Pin file
          </button>
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {!!saved.length && (
        <input
          type="search"
          placeholder="Search pinned files"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
      )}
      {saved
        .filter((f) => f.path.toLowerCase().includes(filter.toLowerCase()))
        .map(({ path, versions, automatic }) => (
          <section key={path}>
            <button
              onClick={() => {
                previewFile(path);
              }}
            >
              {getRelativeFilePath(path, cwd)}
            </button>
            <button disabled={busy} onClick={() => snapshot(path)}>
              Snapshot
            </button>
            <button
              onClick={async () => {
                const error = await insertPiDraft("Review this project file: " + path + "\n");
                if (error) setError(error);
                else close();
              }}
            >
              Quote in Pi
            </button>
            <button
              disabled={busy}
              onClick={async () => {
                if (!versions.length || (await confirmAction("Remove pin and all saved copies?")))
                  update(path, "forget");
              }}
            >
              Remove pin
            </button>
            <label>
              <input type="checkbox" checked={!!automatic} onChange={() => update(path, "auto")} /> Auto-snapshot when
              opened, refreshed or saved in File Viewer
            </label>
            {versions.map((v, i) => (
              <div key={v.date}>
                <button onClick={() => setPreview(v.text || "(Empty file)")}>
                  {new Date(v.date).toLocaleString()}
                </button>
                {i > 0 && (
                  <button
                    onClick={() =>
                      setPreview(
                        createTwoFilesPatch("Saved", "Latest", v.text, versions[0].text, undefined, undefined, {
                          context: 4,
                          timeout: 200,
                        }) ?? "Comparison too large",
                      )
                    }
                  >
                    Compare to latest
                  </button>
                )}
                {v.entry && v.draft && !v.draft.startsWith("new:") && (
                  <button onClick={() => source(v.draft!, v.entry)}>Source reply</button>
                )}
                <a
                  download={path.split("/").pop() + ".txt"}
                  href={"data:text/plain;charset=utf-8," + encodeURIComponent(v.text)}
                >
                  Download
                </a>
              </div>
            ))}
          </section>
        ))}
      {preview && (
        <>
          <button onClick={() => setPreview("")}>Close preview</button>
          <pre style={{ whiteSpace: "pre-wrap", userSelect: "text" }}>{preview}</pre>
        </>
      )}
    </details>
  );
}
