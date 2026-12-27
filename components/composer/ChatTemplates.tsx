"use client";

import { useState } from "react";
import { Trash2 } from "lucide-react";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useHubEmbed } from "@/hooks/useHubEmbed";
import { localDate } from "@/lib/task-template-variables";

type Template = { name: string; text: string };
const parameter = /\{\{\s*([\p{L}_][\p{L}\p{N}_-]{0,39})\s*\}\}/gu;

export function ChatTemplates({ draft, cwd, value, add }: {
  draft: string; cwd: string; value: string; add: (text: string) => void;
}) {
  const { workspaceStorage, workspaceMachine } = useWorkspaceScope();
  const { machineName } = useHubEmbed();
  const key = "tianforge:chat-templates:v1:" + cwd;
  function read(): Template[] {
    const entries = JSON.parse(workspaceStorage.getItem(key) ?? "[]");
    if (!Array.isArray(entries) || !entries.every(t => typeof t?.name === "string" && typeof t?.text === "string")) throw Error();
    return entries;
  }
  const [items, setItems] = useState(() => { try { return read(); } catch { return null; } });
  const [name, setName] = useState("");
  const [text, setText] = useState(value);
  const [values, setValues] = useState(new Map<string, string>());
  const [error, setError] = useState("");
  const engine = draft.startsWith("codex:") ? "Codex" : draft.startsWith("claude:") ? "Claude" : "Pi";
  const machine = machineName || workspaceMachine() || "This machine";
  const builtins = new Map(Object.entries({ machine, cwd, project: cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd, date: localDate(), agent: engine }));
  const fields = [...new Set(Array.from(text.matchAll(parameter), match => match[1]))].filter(field => !builtins.has(field));
  const preview = text.replace(parameter, (raw, field) => builtins.get(field) ?? (values.get(field)?.trim() || raw));
  function change(item: Template, remove = false) {
    try {
      const current = read();
      if (remove && !current.some(t => t.name === item.name && t.text === item.text)) return setError("Template changed. Reopen the list.");
      if (!remove && current.some(t => t.name === item.name)) return setError("Choose a different name to save another version.");
      const next = remove ? current.filter(t => t.name !== item.name) : [item, ...current];
      if (next.length > 40 || (!remove && item.text.length > 16000)) return setError("Limit of 40 templates, 16,000 characters each.");
      workspaceStorage.setItem(key, JSON.stringify(next));
      setItems(next);
      setError("");
    } catch { setError("Could not update templates in this browser."); }
  }
  return <>
    <p>{machine} · {engine} · {cwd}</p>
    <small>Saved in this browser for this machine and directory. Text only.</small>
    {items && items.length > 0 && <div className="template-list">{items.map(item => <div className="saved-message" key={item.name}>
      <button type="button" onClick={() => { setName(item.name); setText(item.text); setValues(new Map()); setError(""); }}>{item.name}</button>
      <button type="button" aria-label={"Delete template " + item.name} onClick={() => change(item, true)}><Trash2 /></button>
    </div>)}</div>}
    <input aria-label="Template name" placeholder="Template name" maxLength={64} value={name} onChange={e => setName(e.target.value)} />
    <textarea aria-label="Template text" rows={3} placeholder="Review {{file}} in {{project}}" value={text} onChange={e => setText(e.target.value)} />
    <small>{"Use {{project}}, {{cwd}}, {{machine}}, {{agent}}, {{date}} or add a parameter like {{file}}."}</small>
    <button type="button" disabled={!items || !text.trim() || !name.trim()} onClick={() => change({ name: name.trim(), text })}>Save template</button>
    {(error || !items) && <p role="alert">{error || "Storage unavailable"}</p>}
    {fields.map(field => <label key={field}>{field}<input value={values.get(field) ?? ""} onChange={e => setValues(new Map(values).set(field, e.target.value))} /></label>)}
    <small>Preview · Adds to your draft without sending</small>
    <pre className="chat-preview">{preview}</pre>
    <button type="button" className="composer-actions-primary" disabled={!text.trim() || fields.some(field => !values.get(field)?.trim())}
      onClick={() => add(preview)}>Add to draft</button>
  </>;
}
