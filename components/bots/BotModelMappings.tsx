"use client";

import { useEffect, useState } from "react";
import { ArrowRight, Plus, X } from "lucide-react";
import { useUiLanguage } from "@/hooks/useUiLanguage";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { fetchJsonFor } from "@/lib/fetch-json";
import { confirmAction } from "@/lib/confirm-action";
import { formatMessage } from "@/lib/ui-messages";
import { mappedBotModel, type BotMachine, type BotModel, type BotModelMapping, type BotModelMappings, type BotView } from "@/lib/bot-types";

const modelName = (m: BotModel) => m.provider + " / " + m.modelId;
const pair = (provider: string, model?: string) => JSON.stringify([provider, model]);
const unique = (models: BotModel[]) => [...new Map(models.map(m => [pair(m.provider, m.modelId), m])).values()];

export function useMachineCatalog(bot: string, machine: string, open: boolean) {
  const { fetchJsonWithTimeout } = fetchJsonFor(useWorkspaceScope());
  const [catalog, setCatalog] = useState<BotModel[] | null>();
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ bot, models: machine });
    fetchJsonWithTimeout<{ models: BotModel[] }>("/api/bots/machines?" + params, { signal: controller.signal, cache: "no-store" }, 15_000)
      .then(({ response, body }) => {
        if (!controller.signal.aborted) setCatalog(response.ok && Array.isArray(body?.models) ? body.models : null);
      }).catch(() => { if (!controller.signal.aborted) setCatalog(null); });
    return () => { controller.abort(); setCatalog(undefined); };
  }, [open, fetchJsonWithTimeout, bot, machine]);
  return catalog;
}

export function useMachineMappings(bot: string, machine: string, open: boolean) {
  const { fetchJsonWithTimeout } = fetchJsonFor(useWorkspaceScope());
  const [data, setData] = useState<BotModelMappings>();
  const [error, setError] = useState<"mapError" | "mapChanged">();
  const [saving, setSaving] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ bot, mappings: machine });
    fetchJsonWithTimeout<BotModelMappings>("/api/bots/machines?" + params, { signal: controller.signal, cache: "no-store" })
      .then(({ response, body }) => {
        if (controller.signal.aborted) return;
        if (!response.ok || !Array.isArray(body?.rules)) { setError("mapError"); return; }
        setData(body);
        setError(old => old === "mapChanged" ? old : undefined);
      }).catch(() => { if (!controller.signal.aborted) setError("mapError"); });
    return () => controller.abort();
  }, [bot, machine, open, refresh, fetchJsonWithTimeout]);
  const save = async (rules: BotModelMapping[]) => {
    if (!data || saving) return;
    setSaving(true);
    try {
      const { response, body } = await fetchJsonWithTimeout<BotModelMappings>("/api/bots/machines", {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bot, machine, rules, revision: data.revision }),
      });
      if (response.status === 409) { setError("mapChanged"); setRefresh(n => n + 1); return; }
      if (!response.ok) { setError("mapError"); return; }
      setData(body);
      setError(undefined);
      return true;
    } catch { setError("mapError"); }
    finally { setSaving(false); }
  };
  return { rules: data?.rules ?? [], ready: !!data, saving, save, error };
}

export function ModelMappings({ bot, machine, sources, catalog, state, focus }: {
  bot: BotView; machine: BotMachine; sources: BotModel[]; catalog?: BotModel[] | null;
  state: ReturnType<typeof useMachineMappings>; focus?: BotModel;
}) {
  const ui = useUiLanguage().messages.botSettings;
  const [editing, setEditing] = useState(false);
  const [source, setSource] = useState("");
  const [destination, setDestination] = useState("");
  const { rules, saving, save, ready, error } = state;
  const relevant = focus ? [focus] : unique([
    ...(bot.agent.engine === "pi" && bot.agent.model ? [bot.agent.model] : []),
    ...bot.workers.flatMap(w => w.engine === "pi" && w.model ? [w.model] : []),
    ...bot.works.flatMap(w => w.machine?.id === machine.id && w.engine === "pi" && w.status === "failed" &&
      w.model && !w.adopted && w.modelSource !== "relay" && w.modelSource !== "override" ? [w.mappedFrom ?? w.model] : []),
  ]);
  const all = unique([...relevant, ...sources]);
  const providers = [...new Set(all.map(m => m.provider))];
  const targets = [...new Set(catalog?.map(m => m.provider))];
  const configured = (key: string) => rules.some(r => pair(r.from, r.model) === key);
  const suggestions = relevant.flatMap(m => {
    if (mappedBotModel(rules, m)) return [];
    const matches = catalog?.filter(other => other.modelId === m.modelId);
    return matches?.length === 1 && matches[0].provider !== m.provider
      ? [{ from: m.provider, model: m.modelId, to: matches[0].provider, target: m.modelId }] : [];
  });
  const model = all.find(m => pair(m.provider, m.modelId) === source);
  const provider = providers.find(p => pair(p) === source);
  const candidates = model ? catalog?.filter(m => pair(m.provider, m.modelId) !== source) : [];
  const target = candidates?.find(m => pair(m.provider, m.modelId) === destination);
  const draft = model && target ? { from: model.provider, model: model.modelId, to: target.provider, target: target.modelId }
    : provider && targets.includes(destination) && provider !== destination ? { from: provider, to: destination } : null;
  const describe = (provider: string, id?: string) => provider + " / " + (id ?? "*");
  const row = (r: BotModelMapping, suggested: boolean) => {
    const left = describe(r.from, r.model), right = describe(r.to, r.target);
    const name = left + " → " + right;
    return <div className="bot-map-row" key={pair(r.from, r.model)}>
      <span>{left}</span><ArrowRight size={14} aria-hidden/><span>{right}</span>
      {suggested ? <button type="button" className="bot-button" aria-label={ui.mapApply + " " + name}
        disabled={saving} onClick={() => void save([...rules, r])}>{ui.mapApply}</button>
        : <button type="button" className="bot-icon-button" title={ui.remove} aria-label={ui.remove + " " + name}
          disabled={saving} onClick={async () => {
            if (await confirmAction(formatMessage(ui.mapRemove, { name, machine: machine.name })))
              await save(rules.filter(item => item !== r));
          }}><X size={14}/></button>}
    </div>;
  };
  return <section className="bot-mappings" aria-label={ui.mappings}>
    <header><strong>{ui.mappings}</strong>
      <button type="button" className="bot-button" aria-expanded={editing} disabled={!ready || !catalog?.length || saving}
        onClick={() => { setSource(focus ? pair(focus.provider, focus.modelId) : ""); setDestination(""); setEditing(!editing); }}>
        {editing ? <X size={14}/> : <Plus size={14}/>}{editing ? ui.mapCancel : ui.add}</button>
    </header>
    <small>{formatMessage(ui.mapHint, { machine: machine.name })}</small>
    {error && <small role="alert">{ui[error]}</small>}
    {rules.filter(r => !focus || (r.from === focus.provider && (!r.model || r.model === focus.modelId))).map(r => row(r, false))}
    {ready && !editing && suggestions.map(r => row(r, true))}
    {editing && <div className="bot-map-row">
      <select aria-label={ui.mapFrom} value={source} onChange={e => { setSource(e.target.value); setDestination(""); }}>
        <option value="">{ui.mapFrom}</option>
        {!focus && <optgroup label={ui.mapProvider}>{providers.map(p => <option key={p} value={pair(p)} disabled={configured(pair(p))}>{describe(p)}</option>)}</optgroup>}
        <optgroup label={ui.mapExact}>{all.map(m => <option key={pair(m.provider, m.modelId)} value={pair(m.provider, m.modelId)}
          disabled={configured(pair(m.provider, m.modelId))}>{modelName(m)}</option>)}</optgroup>
      </select>
      <ArrowRight size={14} aria-hidden/>
      <select aria-label={ui.mapTo} value={destination} disabled={!source} onChange={e => setDestination(e.target.value)}>
        <option value="">{ui.mapTo}</option>
        {provider ? targets.filter(p => p !== provider).map(p => <option key={p} value={p}>{describe(p)}</option>)
          : candidates?.map(m => <option key={pair(m.provider, m.modelId)} value={pair(m.provider, m.modelId)}>{modelName(m)}</option>)}
      </select>
      <button type="button" className="bot-button is-primary" disabled={saving || !draft || configured(source)}
        onClick={async () => { if (draft && await save([...rules, draft])) setEditing(false); }}>{ui.save}</button>
    </div>}
  </section>;
}

/** No network traffic until the user expands the failed task's mapping control. */
export function TaskMapping({ bot, machine, model }: { bot: BotView; machine: BotMachine; model: BotModel }) {
  const ui = useUiLanguage().messages.botSettings;
  const [open, setOpen] = useState(false);
  const state = useMachineMappings(bot.id, machine.id, open);
  const catalog = useMachineCatalog(bot.id, machine.id, open);
  return <div className="bot-task-mapping">
    <button type="button" className="bot-button" aria-expanded={open} onClick={() => setOpen(!open)}>
      {ui.mappings} · {machine.name}
    </button>
    {open && <>
      {!catalog?.length && <small role="status">{catalog === undefined ? ui.loadingModels : catalog === null ? ui.loadFailed : ui.configure}</small>}
      <ModelMappings bot={bot} machine={machine} sources={[model]} catalog={catalog} state={state} focus={model}/>
    </>}
  </div>;
}
