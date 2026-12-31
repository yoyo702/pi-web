"use client";

import { useUiLanguage } from "@/hooks/useUiLanguage";

import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { CLAUDE_MODEL_OPTIONS } from "@/lib/agents/claude-models";
import { BOT_ENGINE_LABELS, BOT_ENGINES, type BotAgent, type BotEngine, type BotModel } from "@/lib/bot-types";
import { fetchJsonFor } from "@/lib/fetch-json";
import { EngineIcon } from "../EngineIcon";
import { ModelList, Popover } from "../ModelMenu";

interface ModelChoice { model: BotModel; label: string; note?: string; efforts: string[] }
export interface AgentCatalog { models: Record<BotEngine, ModelChoice[]>; notes: Partial<Record<BotEngine, string>>; loading: boolean }
type CodexModel = { id?: string; displayName?: string; supportedReasoningEfforts?: { reasoningEffort?: string }[] };

const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const CODEX_EFFORTS = ["low", "medium", "high", "xhigh"];
const PI_EFFORTS = ["off", "low", "medium", "high"];
const keyOf = (model: BotModel | null) => model ? `${model.provider}\n${model.modelId}` : "";


/** What each agent offers in `cwd`; the server answers for a folder it knows only, so nothing is asked without one. Undefined while it is not known yet, null when there is none. */
export function useAgentCatalog(cwd: string | null | undefined): AgentCatalog {
  const ui=useUiLanguage().messages.botSettings;
  const { fetchJsonWithTimeout } = fetchJsonFor(useWorkspaceScope());
  const [catalog, setCatalog] = useState<AgentCatalog>({ models: { pi: [], claude: [], codex: [] }, notes: {}, loading: true });
  useEffect(() => {
    if (cwd === null) setCatalog({ models: { pi: [], claude: CLAUDE_MODEL_OPTIONS.map(({ id, label }) => ({ model: { provider: "", modelId: id }, label, efforts: CLAUDE_EFFORTS })), codex: [] }, notes: { pi: ui.later, codex: ui.later }, loading: false });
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
        !body ? ui.loadFailed : body.modelList?.length ? undefined : ui.configure)),
      read<{ models?: { id: string; label: string; resolved?: string }[] }>("/api/claude/chat/commands").then((body) => put("claude",
        (body?.models?.length ? body.models : CLAUDE_MODEL_OPTIONS).map(({ id, label, resolved }) => ({ model: { provider: "", modelId: id }, label, note: resolved && resolved !== id ? resolved : undefined, efforts: CLAUDE_EFFORTS })))),
      read<{ result?: { data?: CodexModel[]; models?: CodexModel[] } }>("/api/codex/models").then((body) => put("codex",
        (body?.result?.data ?? body?.result?.models ?? []).flatMap(({ id, displayName, supportedReasoningEfforts }) => id ? [{ model: { provider: "", modelId: id }, label: displayName || id, efforts: supportedReasoningEfforts?.flatMap((item) => item.reasoningEffort ?? []) ?? CODEX_EFFORTS }] : []),
        body ? undefined : ui.fallback)),
    ]).then(() => { if (!controller.signal.aborted) setCatalog((current) => ({ ...current, loading: false })); });
    return () => controller.abort();
  }, [cwd, fetchJsonWithTimeout, ui]);
  return catalog;
}

const modelLabel = ({ engine, model }: Pick<BotAgent, "engine" | "model">, catalog: AgentCatalog, inherited: string): string =>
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
  const ui=useUiLanguage().messages.botSettings;
  const [open, setOpen] = useState(false), [engine, setEngine] = useState(value.engine), mobile = useIsMobile();
  const button = useRef<HTMLButtonElement>(null);
  const all = catalog.models[engine];
  const efforts = (value.model && catalog.models[value.engine].find((item) => keyOf(item.model) === keyOf(value.model))?.efforts)
    || (value.engine === "claude" ? CLAUDE_EFFORTS : value.engine === "codex" ? CODEX_EFFORTS : PI_EFFORTS);
  const pick = (model: BotModel | null, offered?: string[]) => onChange({ engine, model, effort: engine === value.engine && (!offered || !value.effort || offered.includes(value.effort)) ? value.effort : "" });
  const effortLabel = (value: string) => Object.hasOwn(ui, value) ? ui[value as keyof typeof ui] : value;
  const name = modelLabel(value, catalog, inherited(value.engine));

  return <>
    <button ref={button} type="button" className="agent-picker" aria-haspopup="dialog" aria-expanded={open} aria-label={`${label}: ${BOT_ENGINE_LABELS[value.engine]}, ${name}${value.effort ? `, ${effortLabel(value.effort)}` : ""}`} onClick={() => { setEngine(value.engine); setOpen(!open); }}>
      <EngineIcon engine={value.engine} /><strong data-inherited={!value.model || undefined}>{name}</strong>{value.effort && <span>{effortLabel(value.effort)}</span>}<ChevronDown size={14} />
    </button>
    {open && <Popover anchor={button} align="end" label={label} className="agent-picker-panel" onClose={() => setOpen(false)}>
      <div className="agent-picker-agents" role="tablist" aria-label={ui.agents}>{BOT_ENGINES.map((item) => <button key={item} type="button" role="tab" aria-selected={engine === item} onClick={() => setEngine(item)}><EngineIcon engine={item} size={16} />{BOT_ENGINE_LABELS[item]}</button>)}</div>
      <div className="agent-picker-models">
        <ModelList key={engine} label={`${BOT_ENGINE_LABELS[engine]} models`} models={all.map((item) => ({ key: keyOf(item.model), label: item.label, detail: item.note }))} value={value.engine === engine ? keyOf(value.model) : null}
          none={inherited(engine)} note={catalog.loading && !all.length ? ui.loadingModels : catalog.notes[engine]} autoFocus={!mobile} onPick={(key) => { const item = all.find((entry) => keyOf(entry.model) === key); pick(item?.model ?? null, item?.efforts); }} />
        <div className="agent-picker-effort" role="radiogroup" aria-label={ui.effort}>
          <small>{ui.effort}</small>
          {["", ...efforts].map((effort) => <button key={effort} type="button" role="radio" aria-checked={value.effort === effort} disabled={engine !== value.engine} onClick={() => onChange({ ...value, effort })}>{effort ? effortLabel(effort) : ui.default}</button>)}
        </div>
      </div>
    </Popover>}
  </>;
}
