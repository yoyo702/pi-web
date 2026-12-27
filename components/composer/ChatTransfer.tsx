"use client";

import { useContext, useState } from "react";
import { ChatTab, Transfer, type Handoff } from "./ChatBridge";
import { useBots } from "@/hooks/useBots";
import { useHubEmbed } from "@/hooks/useHubEmbed";
import { getRelativeFilePath } from "@/lib/file-paths";
import { useProjectFileLookup } from "@/components/ProjectFileLookup";
import type { Output } from "./ChatFiles";
import { ProjectFilePicker } from "./ProjectFilePicker";

export function ChatTransfer({ cwd, draft, entry, initial, files, close }: {
  cwd: string; draft: string; entry?: string; initial: string; files: Output[]; close: () => void;
}) {
  const { machineName } = useHubEmbed();
  const from = useContext(ChatTab);
  const transfer = useContext(Transfer);
  const bots = useBots().filter((bot) => bot.workspace !== cwd);
  const [target, setTarget] = useState<Handoff["target"]>(draft.startsWith("codex:") ? "claude" : "codex");
  const [summary, setSummary] = useState(initial.slice(0, 16000));
  const { find, picker } = useProjectFileLookup();
  const [pending, setPending] = useState(() => files.filter(file => file.entry === entry && file.name));
  const [paths, setPaths] = useState(() => [...new Set(files.filter(file => file.entry === entry && !file.name).map(file => getRelativeFilePath(file.path, cwd)))]);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");
  if (adding) return <>
    <button type="button" onClick={() => setAdding(false)}>Cancel file selection</button>
    <ProjectFilePicker cwd={cwd} rawPath select={path => { setPaths([...new Set([...paths, path])]); setAdding(false); }} />
  </>;
  const source = (from === "pi" ? "pi:" : "") + draft + (entry ? " #" + entry : "");
  const text = ["Handoff from " + source, target.startsWith("bot:") ? "Project " + cwd : "", summary.trim(), paths.length ? "Files in scope\n" + paths.map(path => "- " + path).join("\n") : ""].filter(Boolean).join("\n\n");
  return <>
    <p>{machineName || "This machine"} · {cwd}</p>
    <select aria-label="Target agent" value={target} onChange={e => setTarget(e.target.value as Handoff["target"])}>
      <option value="codex">New Codex chat</option><option value="claude">New Claude chat</option>
      {from !== "pi" && <option value="pi">Current Pi chat</option>}
      {bots.map((bot) => <option key={bot.id} value={`bot:${bot.workspace}`}>Bot · {bot.name}</option>)}
    </select>
    <textarea rows={4} maxLength={16000} aria-label="Handoff summary" placeholder="Goal, progress and next steps" value={summary} onChange={e => setSummary(e.target.value)} />
    {initial.length > 16000 && <p>Prefilled with the first 16,000 characters.</p>}
    {picker}
    {pending.map(file => <div key={file.path} className="chat-output">
      <div>
        <button type="button" onClick={() => find({ cwd, name: file.name!, source: file.source, open: resolved => {
          setPaths(current => [...new Set([...current, getRelativeFilePath(resolved, cwd)])]);
          setPending(current => current.filter(item => item !== file));
        } })}>Choose file · {file.name}</button>
        <button type="button" onClick={() => setPending(current => current.filter(item => item !== file))}>Skip</button>
      </div>
    </div>)}
    {paths.map(path => <button key={path} type="button" aria-label={"Remove " + path} onClick={() => setPaths(paths.filter(p => p !== path))}>× {path}</button>)}
    <button type="button" onClick={() => setAdding(true)}>+ Add file reference</button>
    <small>Draft preview · File paths only · Nothing will be sent</small>
    <pre className="chat-preview">{text}</pre>
    {error && <p role="alert">{error}</p>}
    <button type="button" className="composer-actions-primary" disabled={pending.length > 0 || !summary.trim() || !transfer} onClick={() => {
      const issue = transfer?.({ target, cwd, text, from, draft, entry });
      if (issue) setError(issue);
      else close();
    }}>Create handoff draft</button>
  </>;
}
