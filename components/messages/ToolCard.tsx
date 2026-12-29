"use client";

import { useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { isAbsoluteFilePath, joinFilePath } from "@/lib/file-paths";
import { useDisplay } from "../ConversationDisplay";
import { PatchView } from "./PatchView";

export interface ToolResult { text: string; isError?: boolean; diff?: string }
type Input = Record<string, unknown>;

const TITLES = ["command", "path", "file_path", "filePath", "notebook_path", "pattern", "query"];
/** What fits in the line, also beside a panel. */
const LINE = 40;
const PATHS = ["path", "file_path", "filePath", "notebook_path"];
/** Tools whose path is a file; others look into folders. */
const FILE_TOOL = /^(?:notebook|multi)?(?:read|edit|write)(?:_file)?$|str_replace|[_.](?:read|edit|write)$/i;
const textIn = (input: Input, keys: string[]) => { const key = keys.find((item) => typeof input[item] === "string" && input[item]); return key ? { key, text: input[key] as string } : undefined; };

/** What a call is about, for its one line. */
function titleOf(input: Input): string {
  const [first] = Object.values(input), title = textIn(input, TITLES)?.text ?? (first === undefined ? "" : typeof first === "string" ? first : JSON.stringify(first));
  return title.slice(0, 1000);
}
const isLong = ({ command }: Input): boolean => typeof command === "string" && (command.length > LINE || command.includes("\n"));
/** What the line above does not say: a long command, to be read and copied, and the input without the file it names. Empty when that is all. */
function detailOf(input: Input): string {
  const { command, ...rest } = input;
  if (typeof command === "string") return [...(isLong(input) ? [command] : []), ...(Object.keys(rest).length ? [JSON.stringify(rest, null, 2)] : [])].join("\n\n");
  const file = textIn(input, PATHS)?.key;
  const left = Object.fromEntries(Object.entries(input).filter(([key]) => key !== file));
  return Object.keys(left).length ? JSON.stringify(left, null, 2) : "";
}

/**
 * One tool call of any agent: a line, and on request what it was given and what came of it. `result` is missing
 * while there is nothing to show yet. `files` are those it changed when its input does not name them; `children` follow the line.
 */
export function ToolCard({ name, input = {}, files, result, running = !result, seconds, cwd, onOpenFile, children }: { name: string; input?: Input; files?: string[]; result?: ToolResult; running?: boolean; seconds?: number; /** For paths that are not absolute. */ cwd?: string; onOpenFile?: (path: string) => void; children?: ReactNode }) {
  const { mode } = useDisplay();
  const [manual, setManual] = useState<{ mode: string; open: boolean }>();
  const open = manual?.mode === mode ? manual.open : mode === "detailed";
  const named = textIn(input, PATHS)?.text, paths = files ?? (named && FILE_TOOL.test(name) && !named.startsWith("~") ? [named] : []);
  const title = files ? files.length === 1 ? files[0] : `${files.length} files` : titleOf(input);
  // Written out only when open: the input of a write holds the whole file. With a diff it would say the same twice.
  const diff = result?.isError ? undefined : result?.diff, detail = open && !diff ? detailOf(input) : "", output = result?.text.trimEnd() ?? "";
  return <div className="tool-card" data-state={running ? "running" : result?.isError ? "failed" : "done"}>
    <button type="button" className="tool-card-line" aria-expanded={open} onClick={() => setManual({ mode, open: !open })}>
      <strong>{name}</strong><span title={title} data-whole={(open && !isLong(input)) || undefined}>{title}</span>{seconds !== undefined && <small>{seconds}s</small>}<ChevronDown size={12} aria-hidden="true" />
    </button>
    {children}
    {open && <div className="tool-card-body">
      {onOpenFile && paths.length > 0 && <div className="tool-card-files">{paths.map((path) => <button type="button" key={path} title={`Open ${path}`} onClick={() => onOpenFile(!cwd || isAbsoluteFilePath(path) ? path : joinFilePath(cwd, path))}>{paths.length === 1 ? "Open file" : path}</button>)}</div>}
      {detail && <pre>{detail}</pre>}
      {!result && !detail && <pre className="tool-card-output" data-empty>Running…</pre>}
      {result && (diff ? <PatchView text={diff} /> : <pre className="tool-card-output" data-empty={!output || output === "(no output)" || undefined}>{output || "(no output)"}</pre>)}
    </div>}
  </div>;
}
