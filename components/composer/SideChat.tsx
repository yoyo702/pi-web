import { draftStoreFor } from "@/lib/draft-store";
import { nodeCapabilitiesFor } from "@/lib/node-capabilities";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ChevronDown, FolderSearch, ImagePlus, X } from "lucide-react";
import { ProjectFilePicker } from "@/components/composer/ProjectFilePicker";
import { encodeFilePathForApi, joinFilePath } from "@/lib/file-paths";

import { parseSideTurns, recentSideTurns, type SideTurn } from "@/lib/btw-context";
import { readSideAnswer } from "@/lib/btw-response";
import { CopyTextButton } from "@/components/CopyTextButton";
import { MarkdownBody } from "@/components/MarkdownBody";

export type SideStart = { question?: string; mainImages?: boolean; quote?: string };

export function SideChat({ cwd, draftKey, start, visible, waiting, setWaiting, onInsert }: {
  cwd?: string | null; draftKey?: string; start: SideStart; visible: boolean;
  onInsert: (answer: string) => void;
  waiting: boolean; setWaiting: (value: boolean) => void;
}) {
  const scope = useWorkspaceScope();
  const { getDraft, setDraft, clearDraft } = draftStoreFor(scope);
  const { fetch } = scope;
  const { nodeCapabilities } = nodeCapabilitiesFor(scope);

  const key = "side:" + (draftKey || cwd || "new");
  const [question, setQuestion] = useState(() => getDraft(key)?.value || "");
  const [images, setImages] = useState(() => getDraft(key)?.images ?? []);
  const [options, setOptions] = useState(false);
  const [files, setFiles] = useState(false);
  const [loading, setLoading] = useState(false);
  const [models, setModels] = useState<{ provider: string; id: string }[]>([]);
  const [model, setModel] = useState("");
  const picker = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!options || !cwd) return;
    const controller = new AbortController();
    void fetch("/api/models?" + new URLSearchParams({ cwd }), { signal: controller.signal })
      .then(response => response.json()).then(data => {
        if (Array.isArray(data.modelList)) setModels(data.modelList);
      }).catch(() => {});
    return () => controller.abort();
  }, [options, cwd, fetch]);
  const archive = "history:" + key;
  const [history, setHistory] = useState<SideTurn[]>(() => {
    try { return parseSideTurns(JSON.parse(scope.workspaceStorage.getItem(archive) || "[]")) ?? []; }
    catch { return []; }
  });
  const [historyError, setHistoryError] = useState(false);
  function saveHistory(next: SideTurn[]) {
    setHistory(next);
    try {
      if (next.length) scope.workspaceStorage.setItem(archive, JSON.stringify(next));
      else scope.workspaceStorage.removeItem(archive);
      setHistoryError(false);
    } catch { setHistoryError(true); }
  }
  const [turns, setTurns] = useState<SideTurn[]>([]);
  const [partial, setPartial] = useState<SideTurn | null>(null);
  const follow = useRef(true);
  const [error, setError] = useState("");
  const [unsupported, setUnsupported] = useState(false);
  const current = useRef<AbortController | null>(null);
  const output = useRef<HTMLDivElement>(null);
  useEffect(() => {
    void nodeCapabilities().then(flags => { setUnsupported(flags.btw === false); setOptions(flags.btwOptions === true); });
    return () => {
      pending.current?.abort();
      current.current?.abort();
      current.current = null;
    };
  }, [nodeCapabilities]);
  useEffect(() => {
    if (visible && follow.current && output.current) output.current.scrollTop = output.current.scrollHeight;
  }, [turns, visible, partial]);

  function edit(value: string, attachments = images) {
    setQuestion(value);
    setImages(attachments);
    setDraft(key, { value, images: attachments });
  }

  async function attach(source: File | string) {
    if (!cwd || current.current || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setFiles(false);
    setLoading(true);
    setError("");
    try {
      if (typeof source === "string") {
        if (/^[\\/]|^[a-z]:/i.test(source) || source.split(/[\\/]/).includes("..")) throw new Error("Choose a project file.");
        const response = await fetch("/api/files/" + encodeFilePathForApi(joinFilePath(cwd, source)) + "?type=read",
          { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) });
        const file = response.ok && await response.json();
        if (!file.editable || file.truncated || typeof file.content !== "string" || file.content.includes("\0"))
          throw new Error("Choose a complete UTF-8 text file.");
        const text = question + "\n\n" + source + "\n" + file.content.replace(/^/gm, "> ") + "\n";
        if (text.length > 16000) throw new Error("File too long. Paste an excerpt instead.");
        if (!controller.signal.aborted) edit(text);
      } else {
        if (images.length >= 3 || !source.size || source.size > 4194304 || !/^image\/(png|jpeg|webp|gif)$/.test(source.type))
          throw new Error("Use up to three PNG, JPEG, WebP or GIF images of 4 MB each.");
        const data = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(",")[1]);
          reader.onerror = () => reject(new Error("Could not read image."));
          reader.readAsDataURL(source);
        });
        if (!controller.signal.aborted) edit(question, [...images, { data, mimeType: source.type }]);
      }
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not read file.");
    } finally {
      pending.current = null;
      setLoading(false);
    }
  }

  async function ask(value: string) {
    const prompt = value.trim();
    if (!prompt || pending.current || !cwd || current.current || unsupported || prompt.length > 16000) return;
    const controller = new AbortController();
    current.current = controller;
    follow.current = true;
    setPartial(null);
    setWaiting(true);
    let frame: number | undefined;
    let latest = "";
    setError("");
    try {
      const flags = await nodeCapabilities();
      if (controller.signal.aborted) return;
      if (flags.btw === false) { setUnsupported(true); return; }
      if ((images.length || model) && !flags.btwOptions) throw new Error("Reconnect to verify attachment and model support.");
      setFiles(false);
      const context = recentSideTurns(turns);
      const response = await fetch("/api/btw", {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/x-ndjson, application/json" },
        body: JSON.stringify({ cwd, question: prompt, ...(model && { model: JSON.parse(model) }), ...(images.length && { images }), ...(context.length && { history: context }) }), signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (response.status === 404 || response.status === 405) { setUnsupported(true); return; }
      const answer = await readSideAnswer(response, text => {
        latest = text;
        if (frame !== undefined) return;
        frame = requestAnimationFrame(() => {
          frame = undefined;
          if (current.current === controller) setPartial({ question: prompt, answer: latest });
        });
      });
      controller.signal.throwIfAborted();
      setPartial(null);
      setTurns([...turns, { question: prompt, answer }]);
      const archived = recentSideTurns([...history, { question: prompt, answer }]);
      if (archived.length) saveHistory(archived);
      else setHistoryError(true);
      setImages([]);
      setQuestion("");
      if (getDraft(key)?.value === value) clearDraft(key);
    } catch (cause) {
      if (current.current !== controller) return;
      if (latest) setPartial({ question: prompt, answer: latest });
      setError(controller.signal.aborted ? "Request cancelled." : cause instanceof Error ? cause.message : "Could not get an answer.");
    } finally {
      if (frame !== undefined) cancelAnimationFrame(frame);
      if (current.current === controller) {
        current.current = null;
        setWaiting(false);
      }
    }
  }

  // A new command is consumed once. Restoring a minimized dialog never resends it.
  const consumed = useRef<SideStart | null>(null);
  const consume = useEffectEvent(() => {
    if (start.quote) edit(start.quote + question);
    else if (start.question) {
      // Never submit a previously unsent draft as part of a slash command.
      if (question || images.length || start.mainImages) edit([question, start.question].filter(Boolean).join("\n\n"));
      else { edit(start.question); void ask(start.question); }
    }
  });
  useEffect(() => {
    if (consumed.current === start || waiting || loading) return;
    const timer = setTimeout(() => {
      consumed.current = start;
      consume();
    }, 0);
    return () => clearTimeout(timer);
  }, [start, waiting, loading]);

  return <>
    {!turns.length && !partial && <p>Only side chat text and current attachments are sent. Close to reset context.</p>}
    {historyError && <small>Could not update local history.</small>}
    {!!history.length && !partial && !turns.length && <details className="btw-history">
      <summary>Side chat history · This device ({history.length})</summary>
      {[...history].reverse().map((turn, i) => <details key={i}>
        <summary>{turn.question}</summary>
        <div>{turn.answer}</div>
        <div className="btw-actions">
          <CopyTextButton text={turn.answer} ariaLabel="Copy previous answer" />
          <button type="button" onClick={() => edit(question ? question + "\n" + turn.question : turn.question)}>Reuse question</button>
          <button type="button" onClick={() => onInsert(turn.answer)}>Quote</button>
        </div>
      </details>)}
      <button type="button" onClick={() => saveHistory([])}>Clear history</button>
    </details>}
    {(turns.length > 0 || partial) && <>
      <div className="composer-actions-results btw-answer" aria-label="Side answer" role="region" ref={output}
        onScroll={event => {
          const el = event.currentTarget;
          follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 48;
        }}>
        {turns.map((turn, index) => <div key={index}>
          <div className="btw-question">{turn.question}</div>
          <MarkdownBody>{turn.answer}</MarkdownBody>
          <div className="btw-actions">
            <CopyTextButton text={turn.answer} ariaLabel="Copy side answer" />
            <button type="button" onClick={() => onInsert(turn.answer)}>Quote in main draft</button>
          </div>
        </div>)}
        {partial && <div>
          <div className="btw-question">{partial.question}</div>
          <MarkdownBody isStreaming={waiting}>{partial.answer}</MarkdownBody>
          {!waiting && <small>Incomplete answer · excluded from follow-ups</small>}
        </div>}
      </div>
      {turns.length > 0 && <small>Follow-up context · {recentSideTurns(turns).length} of {turns.length} turns. Close to reset context.</small>}
    </>}
    {files && cwd && <ProjectFilePicker cwd={cwd} rawPath select={path => void attach(path)} />}
    {!!images.length && <div className="btw-images">{images.map((image, i) =>
      <button type="button" key={i} aria-label={"Remove image " + (i + 1)} disabled={waiting || loading}
        style={{ backgroundImage: "url(data:" + image.mimeType + ";base64," + image.data + ")" }}
        onClick={() => edit(question, images.filter((_, index) => index !== i))}><X /></button>)}</div>}
    <textarea aria-label="Side question" placeholder={turns.length ? "Ask a follow-up…" : "Ask a question…"} rows={turns.length ? 2 : 3} maxLength={16000}
      readOnly={waiting || loading} value={question} onChange={event => edit(event.target.value)}
      onKeyDown={event => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
          event.preventDefault();
          void ask(question);
        }
      }} />
    {options && cwd && <div className="btw-options">
      <input type="file" hidden ref={picker} accept="image/png,image/jpeg,image/webp,image/gif"
        onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void attach(file); }} />
      <button type="button" aria-label="Attach side image" title="Attach image" disabled={waiting || loading || images.length >= 3}
        onClick={() => picker.current?.click()}><ImagePlus /></button>
      <button type="button" aria-label="Insert project text" title="Insert project text" aria-expanded={files} disabled={waiting || loading}
        onClick={() => setFiles(!files)}><FolderSearch /></button>
      <div className="btw-model"><select aria-label="Side model" disabled={waiting} value={model} onChange={event => setModel(event.target.value)}>
        <option value="">Default Pi model</option>
        {models.map(({ provider, id }) => <option key={JSON.stringify([provider, id])} value={JSON.stringify({ provider, id })}>{provider} / {id}</option>)}
      </select><ChevronDown aria-hidden="true" /></div>
    </div>}
    {loading && <small role="status">Reading attachment…</small>}
    {start.mainImages && !turns.length && <small>Main chat images stay in the main draft. Attach images here for this question.</small>}
    {!cwd && <p role="alert">Select a workspace to ask a question.</p>}
    {question.length > 16000 && <p role="alert">Shorten the question to 16,000 characters.</p>}
    {unsupported && <p role="alert">This machine needs an update to support /btw. Your draft stays on this device.</p>}
    {error && <p role="alert">{error}</p>}
    {waiting ? <button type="button" onClick={() => current.current?.abort()}>Cancel request</button>
      : <button type="button" className="composer-actions-primary" disabled={loading || unsupported || !question.trim() || question.length > 16000 || !cwd} onClick={() => void ask(question)}>Ask</button>}
    {waiting && <p role="status">{partial ? "Answering…" : "Thinking…"}</p>}
  </>;
}
