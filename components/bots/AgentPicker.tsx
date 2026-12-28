"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Search } from "lucide-react";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { CLAUDE_MODEL_OPTIONS } from "@/lib/agents/claude-models";
import { BOT_ENGINE_LABELS, BOT_ENGINES, type BotAgent, type BotEngine, type BotModel } from "@/lib/bot-types";
import { fetchJsonFor } from "@/lib/fetch-json";
import { EngineIcon } from "./BotAvatar";

interface ModelChoice { model: BotModel; label: string; note?: string; efforts: string[] }
export interface AgentCatalog { models: Record<BotEngine, ModelChoice[]>; notes: Partial<Record<BotEngine, string>>; loading: boolean }
type CodexModel = { id?: string; displayName?: string; supportedReasoningEfforts?: { reasoningEffort?: string }[] };

const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const CODEX_EFFORTS = ["low", "medium", "high", "xhigh"];
const PI_EFFORTS = ["off", "low", "medium", "high"];
const EFFORT_LABELS: Record<string, string> = { off: "Off", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max", ultra: "Ultra" };
export const effortLabel = (effort: string) => EFFORT_LABELS[effort] ?? effort;
const keyOf = (model: BotModel | null) => model ? `${model.provider}\n${model.modelId}` : "";

/** What each agent offers in `cwd`; the server answers for a folder it knows only, so nothing is asked without one. */
export function useAgentCatalog(cwd: string | undefined): AgentCatalog {
  const { fetchJsonWithTimeout } = fetchJsonFor(useWorkspaceScope());
  const [catalog, setCatalog] = useState<AgentCatalog>({ models: { pi: [], claude: [], codex: [] }, notes: {}, loading: true });
  useEffect(() => {
    if (!cwd) return;
    const controller = new AbortController(), query = `?cwd=${encodeURIComponent(cwd)}`;
    const read = async <T,>(url: string): Promise<T | null> => {
      try { const { response, body } = await fetchJsonWithTimeout<T>(url + query, { signal: controller.signal, cache: "no-store" }, 30_000); return response.ok ? body : null; }
      catch { return null; }
    };
    const put = (engine: BotEngine, models: ModelChoice[], note?: string) => {
      if (!controller.signal.aborted) setCatalog((current) => ({ ...current, models: { ...current.models, [engine]: models }, notes: { ...current.notes, [engine]: note } }));
    };
    void Promise.all([
      read<{ modelList?: { id: string; name: string; provider: string }[]; thinkingLevels?: Record<string, string[]> }>("/api/models").then((body) => put("pi",
        (body?.modelList ?? []).map(({ id, name, provider }) => ({ model: { provider, modelId: id }, label: name, note: provider, efforts: body?.thinkingLevels?.[`${provider}:${id}`] ?? PI_EFFORTS })),
        !body ? "The models could not be loaded." : body.modelList?.length ? undefined : "No models are set up. Add one in Settings → Models.")),
      read<{ models?: { id: string; label: string; resolved?: string }[] }>("/api/claude/chat/commands").then((body) => put("claude",
        (body?.models?.length ? body.models : CLAUDE_MODEL_OPTIONS).map(({ id, label, resolved }) => ({ model: { provider: "", modelId: id }, label, note: resolved && resolved !== id ? resolved : undefined, efforts: CLAUDE_EFFORTS })))),
      read<{ result?: { data?: CodexModel[]; models?: CodexModel[] } }>("/api/codex/models").then((body) => put("codex",
        (body?.result?.data ?? body?.result?.models ?? []).flatMap(({ id, displayName, supportedReasoningEfforts }) => id ? [{ model: { provider: "", modelId: id }, label: displayName || id, efforts: supportedReasoningEfforts?.flatMap((item) => item.reasoningEffort ?? []) ?? CODEX_EFFORTS }] : []),
        body ? undefined : "Codex did not list its models. Its default can still be used.")),
    ]).then(() => { if (!controller.signal.aborted) setCatalog((current) => ({ ...current, loading: false })); });
    return () => controller.abort();
  }, [cwd, fetchJsonWithTimeout]);
  return catalog;
}

export const modelLabel = ({ engine, model }: Pick<BotAgent, "engine" | "model">, catalog: AgentCatalog, inherited: string): string =>
  !model ? inherited : catalog.models[engine].find((item) => keyOf(item.model) === keyOf(model))?.label ?? model.modelId;

/** Agent, model and effort in one control: agents on the left, their models on the right, effort below. */
export function AgentPicker({ value, onChange, catalog, label, inherited }: {
  value: BotAgent;
  onChange(next: BotAgent): void;
  catalog: AgentCatalog;
  /** What it is for, as its accessible name. */
  label: string;
  /** What no model means for an agent. */
  inherited(engine: BotEngine): string;
}) {
  const [open, setOpen] = useState(false);
  const [engine, setEngine] = useState(value.engine);
  const [query, setQuery] = useState("");
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null), panel = useRef<HTMLDivElement>(null);
  const show = () => { setEngine(value.engine); setQuery(""); setOpen(true); };
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (!panel.current?.contains(event.target as Node) && !button.current?.contains(event.target as Node)) setOpen(false); };
    const keys = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); setOpen(false); button.current?.focus(); } };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", keys, true);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", keys, true); };
  }, [open]);
  useLayoutEffect(() => {
    if (!open) return setPlace(null);
    const put = () => {
      const from = button.current?.getBoundingClientRect(), size = panel.current?.getBoundingClientRect();
      if (!from || !size) return;
      const below = from.bottom + 6 + size.height <= window.innerHeight - 8;
      setPlace({ left: Math.max(8, Math.min(from.right - size.width, window.innerWidth - size.width - 8)), top: below ? from.bottom + 6 : Math.max(8, from.top - size.height - 6) });
    };
    put();
    window.addEventListener("resize", put); window.addEventListener("scroll", put, true);
    return () => { window.removeEventListener("resize", put); window.removeEventListener("scroll", put, true); };
  }, [open, engine]);

  const all = catalog.models[engine], needle = query.trim().toLowerCase();
  const models = useMemo(() => all.filter((item) => !needle || `${item.label} ${item.note ?? ""} ${item.model.modelId}`.toLowerCase().includes(needle)), [all, needle]);
  const chosen = value.engine === engine ? keyOf(value.model) : null;
  const efforts = (value.model && catalog.models[value.engine].find((item) => keyOf(item.model) === keyOf(value.model))?.efforts)
    || (value.engine === "claude" ? CLAUDE_EFFORTS : value.engine === "codex" ? CODEX_EFFORTS : PI_EFFORTS);
  const pick = (model: BotModel | null, offered?: string[]) => onChange({ engine, model, effort: engine === value.engine && (!offered || !value.effort || offered.includes(value.effort)) ? value.effort : "" });
  const name = modelLabel(value, catalog, inherited(value.engine));

  return <>
    <button ref={button} type="button" className="agent-picker" aria-haspopup="dialog" aria-expanded={open} aria-label={`${label}: ${BOT_ENGINE_LABELS[value.engine]}, ${name}${value.effort ? `, ${effortLabel(value.effort)}` : ""}`} onClick={() => open ? setOpen(false) : show()}>
      <EngineIcon engine={value.engine} /><strong data-inherited={!value.model || undefined}>{name}</strong>{value.effort && <span>{effortLabel(value.effort)}</span>}<ChevronDown size={14} />
    </button>
    {open && createPortal(<div ref={panel} className="agent-picker-panel" role="dialog" aria-label={label} style={place ? { left: place.left, top: place.top } : { visibility: "hidden" }}>
      <div className="agent-picker-agents" role="tablist" aria-label="Agents">{BOT_ENGINES.map((item) => <button key={item} type="button" role="tab" aria-selected={engine === item} onClick={() => { setEngine(item); setQuery(""); }}><EngineIcon engine={item} size={16} />{BOT_ENGINE_LABELS[item]}</button>)}</div>
      <div className="agent-picker-models">
        {all.length > 7 && <label className="agent-picker-search"><Search size={13} aria-hidden="true" /><input type="search" autoFocus aria-label="Search models" placeholder={`Search ${BOT_ENGINE_LABELS[engine]} models`} value={query} onChange={(event) => setQuery(event.target.value)} /></label>}
        <div role="listbox" aria-label={`${BOT_ENGINE_LABELS[engine]} models`}>
          {!needle && <button type="button" role="option" aria-selected={chosen === ""} onClick={() => pick(null)}><span><strong>{inherited(engine)}</strong></span>{chosen === "" && <Check size={14} />}</button>}
          {models.map((item) => { const key = keyOf(item.model); return <button key={key} type="button" role="option" aria-selected={chosen === key} onClick={() => pick(item.model, item.efforts)}><span><strong>{item.label}</strong>{item.note && <small>{item.note}</small>}</span>{chosen === key && <Check size={14} />}</button>; })}
          {catalog.loading && !all.length && <p>Loading models…</p>}
          {needle && !models.length && <p>No matching model</p>}
          {catalog.notes[engine] && <p>{catalog.notes[engine]}</p>}
        </div>
        <div className="agent-picker-effort" role="radiogroup" aria-label="Effort">
          <small>Effort</small>
          {["", ...efforts].map((effort) => <button key={effort} type="button" role="radio" aria-checked={value.effort === effort} disabled={engine !== value.engine} onClick={() => onChange({ ...value, effort })}>{effort ? effortLabel(effort) : "Default"}</button>)}
        </div>
      </div>
    </div>, document.body)}
  </>;
}
