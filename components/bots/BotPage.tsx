"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowLeft, ArrowUp, Bell, BookOpen, Check, ChevronDown, ChevronRight, Clock, Folder, Gauge, ListChecks, Monitor, LibraryBig, Plug, ShieldCheck, Radio, PackageOpen, PauseCircle, Plus, Sparkles, Trash2, UserRound, X } from "lucide-react";
import { useWorkspaceActions } from "@/components/workspace/WorkspaceActions";
import { botsFor, useBotMachines, useBots } from "@/hooks/useBots";
import { useProjectGroups } from "@/hooks/useProjectGroups";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { ModelMappings, useMachineCatalog, useMachineMappings } from "./BotModelMappings";
import { mappedBotModel, BOT_COLORS, BOT_LIMITS, memoryHealth, DEFAULT_BOT_LIMITS, grantName, sameGrant, type BotAgent, type BotAvatar as Avatar, type BotGrant, type BotMachine, type BotModel, type BotLimits, type BotNotify, type BotSchedule, type BotServiceConfig, type BotTiming, type BotView, type BotWorker } from "@/lib/bot-types";
import { confirmAction } from "@/lib/confirm-action";
import { fetchJsonFor } from "@/lib/fetch-json";
import { isComposingKeyEvent } from "@/lib/keyboard";
import { AgentPicker, useAgentCatalog, type AgentCatalog } from "./AgentPicker";
import { Group, Row, Unsaved, useUnsaved } from "./BotSettingRows";
import { formatMessage } from "@/lib/ui-messages";
import { botAccessLabels, noteConfirmation } from "@/lib/bot-access-labels";
import { useUiLanguage } from "@/hooks/useUiLanguage";
import { BotAccess, type AccessPage } from "./BotAccess";
import { BotAvatar } from "./BotAvatar";
import { BotFolder } from "./BotPanel";
import { Switch } from "../Switch";

export type BotPageId = AccessPage | "identity" | "agent" | "work" | "projects" | "memory" | "schedules" | "notifications" | "limits" | "lifecycle";
interface Project { projectRoot: string; label: string }
/** Lists and groups of settings are saved whole, so a change is made from what the change before it left. */
type Patch = Record<string, unknown> | ((bot: BotView) => Record<string, unknown>);
type Save = (patch: Patch) => Promise<boolean>;

type Settings = import("@/lib/ui-messages").UiMessages["botSettings"];
const weekday = (language: string, index: number) =>
  new Date(2023, 0, 1 + index).toLocaleDateString(language, { weekday: "long" }); // Jan 1 was Sunday.
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const handleFrom = (name: string) => name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+|[-_]+$/g, "").slice(0, 24);

/** Tells the page around it, the browser before it closes and the Hub (`data-unsaved`). */
function useUnsavedCount(onDirtyChange: (dirty: boolean) => void) {
  const [unsaved, setUnsaved] = useState(0), dirty = unsaved > 0;
  const note = useCallback(() => { setUnsaved((count) => count + 1); return () => setUnsaved((count) => count - 1); }, []);
  useEffect(() => {
    onDirtyChange(dirty);
    if (!dirty) return;
    const ask = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", ask);
    return () => { window.removeEventListener("beforeunload", ask); onDirtyChange(false); };
  }, [dirty, onDirtyChange]);
  return { dirty, note };
}
/** Something that is written and then saved with a button. Asks before it is replaced by another one. */
function useForm<T>() {
  const { botSettings: ui } = useUiLanguage().messages;
  const [form, setForm] = useState<{ start: T; now: T } | null>(null), dirty = !!form && JSON.stringify(form.now) !== JSON.stringify(form.start);
  useUnsaved(dirty);
  return {
    value: form?.now ?? null,
    open: async (value: T) => { if (!dirty || await confirmAction(ui.discard)) setForm({ start: value, now: value }); },
    change: (now: T) => setForm((current) => current && { ...current, now }),
    close: () => setForm(null),
  };
}

/** Every project the rail knows, and where the server can be asked for models. Null until they are known. */
function useProjects(): Project[] | null {
  const { fetchJsonWithTimeout } = fetchJsonFor(useWorkspaceScope());
  const [projects, setProjects] = useState<Project[] | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetchJsonWithTimeout<{ projects?: Project[] }>("/api/projects", { signal: controller.signal, cache: "no-store" })
      .then(({ response, body }) => { if (!controller.signal.aborted) setProjects(response.ok ? body.projects ?? [] : []); }, () => { /* The rest of the page works without the list. */ if (!controller.signal.aborted) setProjects([]); });
    return () => controller.abort();
  }, [fetchJsonWithTimeout]);
  return projects;
}

/** A field that saves by itself: on Enter or when it is left. Empty or refused values go back. */
function TextField({ value, label, onSave, placeholder, maxLength, required, prefix, className = "" }: { value: string; label: string; onSave(next: string): Promise<boolean> | void; placeholder?: string; maxLength?: number; required?: boolean; prefix?: string; className?: string }) {
  const [text, setText] = useState(value);
  const [seen, setSeen] = useState(value);
  if (seen !== value) { setSeen(value); setText(value); }
  const commit = async () => {
    const next = text.trim();
    if (next === value) return setText(value);
    if (required && !next) return setText(value);
    if (await onSave(next) === false) setText(value);
  };
  return <span className={`bot-input ${className}`}>{prefix && <i>{prefix}</i>}<input aria-label={label} value={text} placeholder={placeholder} maxLength={maxLength} onChange={(event) => setText(event.target.value)} onBlur={() => void commit()}
    onKeyDown={(event) => { if (event.key === "Enter" && !isComposingKeyEvent(event)) event.currentTarget.blur(); if (event.key === "Escape") { event.stopPropagation(); setText(value); } }} /></span>;
}

/** Longer text: saved with its own button, so a half-written role never takes effect. */
function LongText({ value, label, onSave, placeholder, rows = 12, maxLength }: { value: string; label: string; onSave(next: string): Promise<boolean>; placeholder?: string; rows?: number; maxLength: number }) {
  const { botSettings: ui } = useUiLanguage().messages;
  const [text, setText] = useState(value);
  // Saved is saved, also while the list on screen is still the one before.
  const [saved, setSaved] = useState(value);
  const dirty = text !== value && text !== saved;
  useUnsaved(dirty);
  return <div className="bot-long">
    <textarea aria-label={label} value={text} rows={rows} maxLength={maxLength} placeholder={placeholder} onChange={(event) => setText(event.target.value)} />
    {dirty && <footer><button type="button" onClick={() => setText(value)}>{ui.undo}</button><button type="button" className="is-primary" onClick={async () => { if (await onSave(text)) setSaved(text); }}>{ui.save}</button></footer>}
  </div>;
}

function AvatarField({ value, name, onChange }: { value: Avatar; name: string; onChange(next: Avatar): void }) {
  const { botSettings: ui, botDesk: desk } = useUiLanguage().messages;
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);
  return <div ref={root} className="bot-avatar-field">
    <button type="button" aria-label={ui.avatar} aria-expanded={open} title={ui.avatar} onClick={() => setOpen(!open)}><BotAvatar bot={{ avatar: value, name }} size={56} /></button>
    {open && <div className="bot-avatar-panel" role="dialog" aria-label={ui.picture}>
      <TextField label={ui.letters} value={value.text} placeholder={desk.avatarText} maxLength={12} onSave={(text) => onChange({ ...value, text })} />
      <div role="radiogroup" aria-label={ui.color}>{BOT_COLORS.map((color) => <button key={color} type="button" role="radio" aria-checked={value.color === color} aria-label={color} style={{ background: color }} onClick={() => onChange({ ...value, color })}>{value.color === color && <Check size={13} />}</button>)}</div>
    </div>}
  </div>;
}

// Settings of one Bot, a page at a time. What is changed applies at once.

const navigation = (ui: Settings, { pages, sections }: ReturnType<typeof botAccessLabels>): { id: BotPageId; label: string; icon: typeof Bell; sub: string }[][] => [
  [
    { id: "identity", label: sections.identity, icon: UserRound, sub: ui.about },
    { id: "agent", label: sections.agent, icon: Sparkles, sub: ui.agentHint },
    { id: "work", label: sections.work, icon: ListChecks, sub: ui.workHint },
  ], [
    { id: "projects", label: sections.projects, icon: Folder, sub: ui.projectHint },
    { id: "memory", label: sections.memory, icon: BookOpen, sub: ui.memoryHint },
    { id: "schedules", label: sections.schedules, icon: Clock, sub: ui.scheduleHint },
  ], [
    { id: "skills", icon: LibraryBig, ...pages.skills },
    { id: "mcp", icon: Plug, ...pages.mcp },
    { id: "access", icon: ShieldCheck, ...pages.access },
    { id: "channels", icon: Radio, ...pages.channels },
  ], [
    { id: "notifications", label: sections.notifications, icon: Bell, sub: ui.notifyHint },
    { id: "limits", label: sections.limits, icon: Gauge, sub: ui.limitsHint },
    { id: "transfer", icon: PackageOpen, ...pages.transfer },
    { id: "lifecycle", label: sections.lifecycle, icon: PauseCircle, sub: ui.lifecycleHint },
  ],
];

export function BotPage({ botId, page, onPage, onClose, onDirtyChange, onDeleted }: { botId: string; page: BotPageId; onPage(page: BotPageId): void; onClose(): void; onDirtyChange(dirty: boolean): void; onDeleted(): void }) {
  const { botSettings: ui, botDesk: desk } = useUiLanguage().messages;
  const labels = botAccessLabels(useUiLanguage().messages.access);
  const nav = navigation(ui, labels);
  const bots = useBots(), bot = bots.find((item) => item.id === botId);
  const { changeBots } = botsFor(useWorkspaceScope());
  const [error, setError] = useState<string | null>(null);
  const { dirty, note } = useUnsavedCount(onDirtyChange);
  const scroll = useRef<HTMLDivElement>(null);
  const queue = useRef<{ last: Promise<unknown>; bot: BotView | null }>({ last: Promise.resolve(), bot: null });
  useEffect(() => { scroll.current?.scrollTo({ top: 0 }); setError(null); }, [page]);
  const leave = async (go: () => void) => { if (!dirty || await confirmAction(ui.discardAll)) go(); };
  const leaveRef = useRef(leave);
  leaveRef.current = leave;
  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || document.querySelector(".agent-picker-panel, [role=dialog][aria-modal=true]")) return;
      if (event.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName)) return;
      void leaveRef.current(onClose);
    };
    document.addEventListener("keydown", keys);
    return () => document.removeEventListener("keydown", keys);
  }, [onClose]);

  if (!bot) return <main className="bot-page"><div className="bot-page-missing"><p>{bots.length ? ui.gone : ui.loading}</p><button type="button" onClick={onClose}>{ui.back}</button></div></main>;
  const change = (body: Patch): Promise<boolean> => {
    setError(null);
    // The list on screen can be older than the answer to the last change.
    const saves = queue.current;
    const run = saves.last.then(async () => {
      try {
        const { bots: all } = await changeBots({ id: bot.id, ...(typeof body === "function" ? body(saves.bot && saves.bot.revision > bot.revision ? saves.bot : bot) : body) });
        saves.bot = all.find((item) => item.id === bot.id) ?? null;
        return true;
      } catch (cause) { const msg = cause instanceof Error ? cause.message : ui.saveError;
        setError(msg.includes("Remove credentials") ? labels.memorySecret : msg.includes("Memory title already exists") ? labels.memoryConflict
          : msg.includes("memories. Nothing saved") ? labels.memoryFull : msg.includes("Memory changed") ? labels.memoryStale
          : msg.includes("Previous schedule run still active") ? labels.runOverlap : msg);
        return false; }
    });
    saves.last = run;
    return run;
  };
  const save: Save = (patch) => change((current) => ({ action: "update", bot: typeof patch === "function" ? patch(current) : patch }));
  const { label, sub } = nav.flat().find((item) => item.id === page)!;
  const navigate = (id: BotPageId) => { if (id !== page) void leave(() => onPage(id)); };
  const counts: Partial<Record<BotPageId, number>> = { projects: bot.grants.length, memory: bot.memories.length, schedules: bot.schedules.length };
  return <Unsaved.Provider value={note}><main className="bot-page" aria-label={formatMessage(desk.main, { name: bot.name })} data-unsaved={dirty || undefined}>
    <aside>
      <button type="button" className="bot-page-back" onClick={() => void leave(onClose)}><ArrowLeft size={14} />{labels.back}</button>
      <div className="bot-page-who"><BotAvatar bot={bot} size={34} /><span><strong>{bot.name}</strong><small>@{bot.handle}{bot.paused ? " · Paused" : ""}</small></span></div>
      <nav aria-label={labels.navigation}>
        <label className="bot-page-jump">
          {labels.allSettings}<ChevronDown size={14} />
          <select aria-label={labels.allSettings} value={page} onChange={e => navigate(e.target.value as BotPageId)}>
            {nav.flat().map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>
        {nav.map((group, index) => <div key={index}>{group.map(({ id, label: name, icon: Icon }) =>
          <button key={id} type="button" aria-current={page === id ? "page" : undefined} onClick={() => navigate(id)}>
            <Icon size={15} />{name}{!!counts[id] && <small>{counts[id]}</small>}
          </button>)}</div>)}
      </nav>
    </aside>
    <div className="bot-page-scroll" ref={scroll}><div className="bot-page-body" key={page}>
      <h1>{label}</h1><p className="bot-page-sub">{sub}</p>
      {error && <p role="alert" className="bot-error">{error}</p>}
      {page === "identity" && <Identity bot={bot} bots={bots} save={save} change={change} />}
      {page === "agent" && <AgentSettings bot={bot} save={save} />}
      {page === "work" && <WorkKinds bot={bot} save={save} />}
      {page === "projects" && <Projects bot={bot} save={save} />}
      {page === "memory" && <BotAccess bot={bot} save={save} page="memory" labels={labels}><Memory bot={bot} change={change} /></BotAccess>}
      {(page === "access" || page === "skills" || page === "mcp" || page === "channels" || page === "transfer") &&
        <BotAccess bot={bot} save={save} page={page} labels={labels} />}
      {page === "schedules" && <Schedules bot={bot} save={save} retry={key=>change({action:"retry-schedule",targetId:key})} />}
      {page === "notifications" && <Notifications value={bot.notify} save={save} />}
      {page === "limits" && <Limits value={bot.limits} save={save} />}
      {page === "lifecycle" && <Group>
        <Row title={bot.paused ? formatMessage(desk.pausedName, { name: bot.name }) : formatMessage(desk.pauseName, { name: bot.name })} hint={bot.paused ? ui.pausedHint : ui.pauseHint}><button type="button" className="bot-button" onClick={() => void change({ action: bot.paused ? "resume" : "pause" })}>{bot.paused ? ui.resume : ui.pause}</button></Row>
        <Row title={formatMessage(desk.deleteName, { name: bot.name })} hint={ui.deleteHint}><button type="button" className="bot-button is-danger" onClick={async () => { if (await confirmAction(formatMessage(desk.confirmDelete, { name: bot.name })) && await change({ action: "delete" })) onDeleted(); }}><Trash2 size={13} />{ui.removeBot}</button></Row>
      </Group>}
    </div></div>
  </main></Unsaved.Provider>;
}

function Identity({ bot, bots, save, change }: { bot: BotView; bots: BotView[]; save: Save; change(body: Record<string, unknown>): Promise<boolean> }) {
  const { botSettings: ui, botDesk: desk } = useUiLanguage().messages;
  const index = bots.indexOf(bot), move = (target: BotView, position: "before" | "after") => void change({ action: "move", targetId: target.id, position });
  return <>
    <Group><div className="bot-identity-row">
      <AvatarField value={bot.avatar} name={bot.name} onChange={(avatar) => void save({ avatar })} />
      <div>
        <TextField className="is-name" label={ui.name} value={bot.name} required maxLength={BOT_LIMITS.name} onSave={(name) => save({ name })} />
        <TextField label={ui.handle} prefix="@" value={bot.handle} required maxLength={BOT_LIMITS.handle} onSave={(handle) => save({ handle })} />
      </div>
    </div>
    <Row title={ui.summary} hint={ui.idle}><TextField label={ui.summary} value={bot.description} maxLength={BOT_LIMITS.description} placeholder={ui.optional} onSave={(description) => save({ description })} /></Row>
    <Row title={ui.folder} hint={ui.folderHint}><BotFolder path={bot.workspace} /></Row>
    {bots.length > 1 && <Row title={ui.order} hint={formatMessage(desk.position, { index: index + 1, total: bots.length })}><span className="bot-actions"><button type="button" className="bot-icon-button" aria-label={ui.up} title={ui.up} disabled={index === 0} onClick={() => move(bots[index - 1], "before")}><ArrowUp size={15} /></button><button type="button" className="bot-icon-button" aria-label={ui.down} title={ui.down} disabled={index === bots.length - 1} onClick={() => move(bots[index + 1], "after")}><ArrowDown size={15} /></button></span></Row>}</Group>
    <Group title={ui.role} note={ui.roleHint}>
      <LongText key={bot.role} label={ui.role} value={bot.role} maxLength={BOT_LIMITS.role} placeholder={ui.brief} onSave={(role) => save({ role })} />
    </Group>
  </>;
}

const inheritedMain = (ui: Settings) => (engine: BotAgent["engine"]) => engine === "pi" ? ui.piModel : engine === "claude" ? ui.claudeModel : ui.codexModel;
function AgentSettings({ bot, save }: { bot: BotView; save: Save }) {
  const { botSettings: ui } = useUiLanguage().messages;
  const catalog = useAgentCatalog(bot.workspace);
  return <>
    <Group>
      <Row title={ui.model} hint={ui.defaultHint}><AgentPicker label={ui.agentOfBot} value={bot.agent} catalog={catalog} inherited={inheritedMain(ui)} onChange={(agent) => void save({ agent })} /></Row>
    </Group>
    <Group title={ui.permissions} note={ui.permissionsHint}>
      <Row title={ui.commands} hint={bot.approvals === "auto" ? ui.automatic : ui.askHint}>
        <select aria-label={ui.commands} value={bot.approvals} onChange={(event) => void save({ approvals: event.target.value })}><option value="ask">{ui.ask}</option><option value="auto">{ui.auto}</option></select></Row>
    </Group>
  </>;
}

/** Fetch only when the user opens a machine. A temporarily missing catalog
 * must never reset a saved provider/model pair. */
function MachineModels({ bot, machine, save, local }: { bot: BotView; machine: BotMachine; save: Save; local: AgentCatalog }) {
  const ui = useUiLanguage().messages.botSettings;
  const [open, setOpen] = useState(false);
  const catalog = useMachineCatalog(bot.id, machine.id, open);
  const mappings = useMachineMappings(bot.id, machine.id, open);
  const workers = bot.workers.filter(worker => worker.engine === "pi");
  const sources = local.models.pi.map(item => item.model);
  const binding = (w: BotWorker) => w.machineModels?.find(item => item.machineId === machine.id);
  const active = workers.filter(binding);
  const key = (m: BotModel, viaBot = false) => JSON.stringify([viaBot, m.provider, m.modelId]);
  const label = (m: BotModel) => m.provider + " / " + m.modelId;
  const select = (id: string, value: string) => {
    const viaBot = sources.some(item => key(item, true) === value);
    const model = (viaBot ? sources : catalog)?.find(item => key(item, viaBot) === value);
    if (!model && value !== "inherit" && value !== "default") return;
    void save(({ workers }) => ({ workers: workers.map(worker => {
      if (worker.id !== id || worker.engine !== "pi") return worker;
      const machineModels = (worker.machineModels ?? []).filter(item => item.machineId !== machine.id);
      if (value !== "inherit") machineModels.push({ machineId: machine.id, model: model ?? null, ...(viaBot && {viaBot: true as const}) });
      return { ...worker, machineModels };
    }) }));
  };
  return <div className="bot-machine-models">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
      <Monitor size={15} /><strong>{machine.name}</strong>
      <span>{active.length ? active.map(w => w.name).join(", ") : ui.followKind}</span>
      {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
    </button>
    {open && <>
      {!catalog?.length && <p role="status">{catalog === undefined ? ui.loadingModels : catalog === null ? ui.loadFailed : ui.configure}</p>}
      <ModelMappings bot={bot} machine={machine} sources={sources} catalog={catalog} state={mappings} />
      {workers.map(worker => {
        const chosen = binding(worker), model = chosen?.model;
        const inherited = worker.model ? label(worker.model) : bot.agent.engine === "pi" ? ui.same : ui.piModel;
        const original = worker.model ?? (bot.agent.engine === "pi" ? bot.agent.model : null);
        const mapped = !chosen && original ? mappedBotModel(mappings.rules, original) : undefined;
        const expected = chosen ? model : mapped ?? original;
        const choices = chosen?.viaBot ? sources : catalog;
        const missing = expected && choices && !choices.some(m => key(m) === key(expected));
        return <Row key={worker.id} title={worker.name} hint={missing ? formatMessage(ui.missingOnMachine, { model: label(expected) }) : mapped ? "→ " + label(mapped) : undefined}>
          <select aria-label={formatMessage(ui.machineChoice, { machine: machine.name, kind: worker.name })}
            value={model ? key(model, chosen?.viaBot) : chosen ? "default" : "inherit"} onChange={e => select(worker.id, e.target.value)}>
            <option value="inherit">{inherited}</option>
            <option value="default">{ui.machineDefault}</option>
            {model && (missing || !choices) && <option value={key(model, chosen?.viaBot)}>{chosen?.viaBot && ui.viaBot + " · "}{label(model)}</option>}
            {!!catalog?.length && <optgroup label={machine.name}>
              {catalog.map(item => <option value={key(item)} key={key(item)}>{label(item)}</option>)}
            </optgroup>}
            {!!sources.length && <optgroup label={ui.viaBot}>
              {sources.map(item => <option value={key(item, true)} key={key(item, true)}>{ui.viaBot} · {label(item)}</option>)}
            </optgroup>}
          </select>
        </Row>;
      })}
    </>}
  </div>;
}

function WorkKinds({ bot, save }: { bot: BotView; save: Save }) {
  const { botSettings: ui, botDesk: desk } = useUiLanguage().messages;
  const catalog = useAgentCatalog(bot.workspace);
  const change = (id: string, patch: Partial<BotWorker>) => save(({ workers }) => ({ workers: workers.map((worker) => worker.id === id ? { ...worker, ...patch } : worker) }));
  const add = () => {
    void save(({ workers }) => {
      let name = ui.newKind;
      for (let index = 2; workers.some((worker) => worker.name === name); index++) name = `${ui.newKind} ${index}`;
      return { workers: [...workers, { name, use: "", engine: "pi", model: null, effort: "" }] };
    });
  };
  const machines = [...new Map(bot.grants.flatMap(g => g.machine ? [[g.machine.id, g.machine] as const] : [])).values()];
  return <>
  <Group note={ui.kindHint} action={bot.workers.length < BOT_LIMITS.workers && <button type="button" className="bot-button" onClick={add}><Plus size={14} />{ui.addKind}</button>}>
    {bot.workers.map((worker, index) => <div key={worker.id} className="bot-kind">
      <div className="bot-kind-line">
        <TextField className="is-plain is-strong" label={formatMessage(desk.workerName, { name: worker.name })} value={worker.name} required maxLength={BOT_LIMITS.workerName} onSave={(name) => change(worker.id, { name })} />
        {index === 0 && <em>{ui.default}</em>}
        <AgentPicker label={formatMessage(desk.workerAgent, { name: worker.name })} value={worker} catalog={catalog} inherited={(engine) => engine === "pi" && bot.agent.engine === "pi" ? ui.same : inheritedMain(ui)(engine)} onChange={(agent) => void change(worker.id, agent)} />
        {index > 0 ? <button type="button" className="bot-icon-button" aria-label={formatMessage(desk.removeName, { name: worker.name })} title={ui.remove} onClick={() => void save(({ workers }) => ({ workers: workers.filter((item) => item.id !== worker.id) }))}><X size={14} /></button> : <span className="bot-icon-space" />}
      </div>
      <TextField className="is-plain is-dim" label={formatMessage(desk.useName, { name: worker.name })} value={worker.use} maxLength={BOT_LIMITS.workerUse} placeholder={ui.when} onSave={(use) => change(worker.id, { use })} />
    </div>)}
  </Group>
  {!!machines.length && bot.workers.some(w => w.engine === "pi") && <Group title={ui.machineModels} note={ui.machineHint}>
    {machines.map(machine => <MachineModels local={catalog} key={machine.id} bot={bot} machine={machine} save={save} />)}
  </Group>}
  </>;
}

const grantKey = ({ machine, projectRoot }: Pick<BotGrant, "machine" | "projectRoot">) => JSON.stringify([machine?.id ?? null, projectRoot]);

function ProjectAdd({ grants, onAdd }: { grants: BotGrant[]; onAdd(grants: BotGrant[]): void }) {
  const { botSettings: ui, botDesk: desk } = useUiLanguage().messages;
  const projects = useProjects() ?? [], groups = useProjectGroups(), machines = useBotMachines();
  type Choice = Pick<BotGrant, "machine" | "projectRoot" | "label">;
  const isFree = (project: Choice) => !grants.some((grant) => sameGrant(grant, project));
  const places = [{ name: ui.local, projects: projects.filter(isFree) as Choice[] },
    ...machines.map(({ id, name, state, projects: all }) => ({ name: `${name}${state === "online" ? "" : state === "offline" ? desk.projectOffline : desk.needsUpdate}`, projects: all.map((project): Choice => ({ machine: { id, name }, ...project })).filter(isFree) }))].filter((place) => place.projects.length);
  const add = (chosen: Choice[]) => onAdd(chosen.filter(isFree).map(({ machine, projectRoot, label }) => ({ ...(machine ? { machine } : {}), projectRoot, label, access: "write" as const, worktree: true })));
  const here = (projectRoot: string): Choice => ({ projectRoot, label: projects.find((project) => project.projectRoot === projectRoot)?.label ?? projectRoot.split(/[\\/]/).filter(Boolean).at(-1) ?? projectRoot });
  const optionsOf = (place: typeof places[number]) => place.projects.map((project) => <option key={grantKey(project)} value={grantKey(project)}>{project.label}</option>);
  return <div className="bot-add">
    <select aria-label={ui.addProject} value="" onChange={(event) => { const project = places.flatMap((place) => place.projects).find((item) => grantKey(item) === event.target.value); if (project) add([project]); }}><option value="">{ui.project}</option>
      {machines.length ? places.map((place) => <optgroup key={place.name} label={place.name}>{optionsOf(place)}</optgroup>) : places.flatMap(optionsOf)}</select>
    {groups.length > 0 && <select aria-label={ui.addGroup} value="" onChange={(event) => { const group = groups.find((item) => item.id === event.target.value); if (group) add(group.projectRoots.map(here)); }}><option value="">{ui.group}</option>{groups.map((group) => <option key={group.id} value={group.id}>{group.name} ({group.projectRoots.length})</option>)}</select>}
  </div>;
}

function GrantRow({ grant, change, remove }: { grant: BotGrant; change?(patch: Partial<BotGrant>): void; remove(): void }) {
  const { botSettings: ui, botDesk: desk } = useUiLanguage().messages;
  const name = grantName(grant), Icon = grant.machine ? Monitor : Folder;
  return <div className="bot-project-line">
    <Icon size={15} aria-hidden="true" />
    <span><strong>{name}</strong><small title={grant.projectRoot}>{grant.machine?.offline && ui.offline}{grant.projectRoot}</small></span>
    <select aria-label={formatMessage(desk.projectAccess, { name: name })} value={grant.access === "read" ? "read" : grant.worktree ? "worktree" : "folder"} onChange={(event) => change?.(event.target.value === "read" ? { access: "read" } : { access: "write", worktree: event.target.value === "worktree" })}>
      <option value="read">{ui.read}</option><option value="worktree">{ui.tree}</option><option value="folder">{ui.direct}</option></select>
    <button type="button" className="bot-icon-button" aria-label={formatMessage(desk.removeName, { name: name })} title={ui.remove} onClick={remove}><X size={14} /></button>
  </div>;
}

function Projects({ bot, save }: { bot: BotView; save: Save }) {
  const { botSettings: ui } = useUiLanguage().messages;
  const change = (changed: BotGrant, patch: Partial<BotGrant> | ((grant: BotGrant) => Partial<BotGrant>)) => save(({ grants }) => ({ grants: grants.map((grant) => sameGrant(grant, changed) ? { ...grant, ...(typeof patch === "function" ? patch(grant) : patch) } : grant) }));
  return <Group note={ui.accessHint}>
    {!bot.grants.length && <p className="bot-empty">{ui.empty}</p>}
    {bot.grants.map((grant) => <div key={grantKey(grant)}>
      <GrantRow grant={grant} change={(patch) => void change(grant, patch)} remove={() => void save(({ grants }) => ({ grants: grants.filter((item) => !sameGrant(item, grant)) }))} />
      {grant.access === "write" && grant.worktree && <div className="bot-merge-policy">
        <label><span>{ui.mergePolicy}</span>
          <select aria-label={formatMessage(ui.mergeFor, {name:grantName(grant)})} value={grant.autoMerge ?? "manual"}
            onChange={event => {
              const value = event.target.value;
              void change(grant, {autoMerge: value === "review" || value === "checks" ? value : undefined});
            }}>
            <option value="manual">{ui.manualMerge}</option>
            <option value="review" disabled={!grant.checks?.length}>{ui.reviewMerge}</option>
            <option value="checks" disabled={!grant.checks?.length}>{ui.checksMerge}</option>
          </select>
        </label>
        <small>{!grant.checks?.length ? ui.mergeNeedsChecks : ui.autoMergeHint}</small>
      </div>}
      <Commands grant={grant} change={(patch) => change(grant, patch)} />
    </div>)}
    <ProjectAdd grants={bot.grants} onAdd={(added) => void save(({ grants }) => ({ grants: [...grants, ...added.filter((item) => !grants.some((grant) => sameGrant(grant, item)))] }))} />
  </Group>;
}

function Commands({ grant, change }: { grant: BotGrant; change(patch: Partial<BotGrant> | ((grant: BotGrant) => Partial<BotGrant>)): Promise<boolean> }) {
  const { botSettings: ui, botDesk: desk } = useUiLanguage().messages;
  const checks = grant.checks ?? [], services = grant.services ?? [];
  const canServe=!grant.machine || (grant.access==="write" && grant.worktree);
  const [text, setText] = useState(checks.join("\n"));
  const [seen, setSeen] = useState(checks.join("\n"));
  if (seen !== checks.join("\n")) { setSeen(checks.join("\n")); setText(checks.join("\n")); }
  const form = useForm<BotServiceConfig>(), draft = form.value;
  const setService = (index: number, patch: Partial<BotServiceConfig>) => change((current) => ({ services: (current.services ?? []).map((item, at) => at === index ? { ...item, ...patch } : item) }));
  const checkCount = checks.length === 1 ? desk.oneCheck : formatMessage(desk.checksCount, { count: checks.length });
  const serviceCount = services.length === 1 ? desk.oneService : formatMessage(desk.servicesCount, { count: services.length });
  return <details className="bot-fold">
    <summary><ChevronRight size={13} /><span>{canServe ? ui.checksAndServices : ui.checks}</span><small>{!canServe && checks.length ? checkCount : checks.length || services.length ? `${checkCount}, ${serviceCount}` : desk.noneYet}</small></summary>
    <div className="bot-fold-body">
      <label><strong>{ui.after}</strong><small>{ui.perLine}</small><textarea aria-label={formatMessage(desk.projectChecks, { name: grantName(grant) })} className="is-code" rows={3} value={text} placeholder={"npm run typecheck\nnpm test"} onChange={(event) => setText(event.target.value)}
        onBlur={() => { const next = text.split("\n").map((line) => line.trim()).filter(Boolean); if (next.join("\n") !== checks.join("\n")) void change({ checks: next }); }} /></label>
      {/* Services on other machines cannot be started from here yet. */}
      {canServe && <div><strong>{ui.services}</strong><small>{ui.serviceHint}</small>
        {services.map((service, index) => <div key={index} className="bot-service">
          <TextField label={ui.serviceName} value={service.name} required placeholder="api" onSave={(name) => setService(index, { name })} />
          <TextField className="is-code" label={ui.command} value={service.command} required placeholder="npm run dev" onSave={(command) => setService(index, { command })} />
          <TextField className="is-code" label={ui.address} value={service.url ?? ""} placeholder="http://127.0.0.1:3000" onSave={(url) => setService(index, { url })} />
          <button type="button" className="bot-icon-button" aria-label={formatMessage(desk.removeService, { name: service.name })} title={ui.remove} onClick={() => void change((current) => ({ services: (current.services ?? []).filter((_, at) => at !== index) }))}><X size={14} /></button>
        </div>)}
        {draft ? <form className="bot-service" onSubmit={async (event) => { event.preventDefault(); if (draft.name.trim() && draft.command.trim() && await change((current) => ({ services: [...current.services ?? [], draft] }))) form.close(); }}>
          <input aria-label={ui.newName} autoFocus placeholder="api" value={draft.name} onChange={(event) => form.change({ ...draft, name: event.target.value })} />
          <input aria-label={ui.newCommand} className="is-code" placeholder="npm run dev" value={draft.command} onChange={(event) => form.change({ ...draft, command: event.target.value })} />
          <input aria-label={ui.newAddress} className="is-code" placeholder="http://127.0.0.1:3000" value={draft.url ?? ""} onChange={(event) => form.change({ ...draft, url: event.target.value })} />
          <button type="submit" className="bot-icon-button" aria-label={ui.saveService} title={ui.add}><Check size={14} /></button>
        </form> : <button type="button" className="bot-button" onClick={() => void form.open({ name: "", command: "", url: "" })}><Plus size={14} />{ui.addService}</button>}
      </div>}
    </div>
  </details>;
}

function Memory({ bot, change }: { bot: BotView; change(body: Record<string, unknown>): Promise<boolean> }) {
  const l = botAccessLabels(useUiLanguage().messages.access);
  const [query, search] = useState("");
  const { value: editing, open, change: setEditing, close } = useForm<{ id?: string; title: string; body: string; summary?: string; updatedAt?:number }>();
  const health = memoryHealth(bot.memories);
  const filtered = bot.memories.filter(n => [n.title,n.summary,n.body].join(" ").toLowerCase().includes(query.trim().toLowerCase()) || n.id===editing?.id);
  const form = editing && <form className="bot-memory-form" onSubmit={async (event) => { event.preventDefault(); if (await change({ action: "save-memory", memoryId: editing.id, title: editing.title, summary:editing.summary, updatedAt:editing.updatedAt, text: editing.body })) close(); }}>
    <input aria-label={l.noteTitle} autoFocus placeholder={l.noteTitle} maxLength={BOT_LIMITS.memoryTitle} value={editing.title} onChange={(event) => setEditing({ ...editing, title: event.target.value })} />
    <input aria-label={l.noteSummary} placeholder={l.noteSummary} maxLength={200} value={editing.summary ?? ""} onChange={e => setEditing({...editing,summary:e.target.value})}/>
    <textarea aria-label={l.noteBody} rows={5} placeholder={l.noteBody} maxLength={BOT_LIMITS.memoryBody} value={editing.body} onChange={(event) => setEditing({ ...editing, body: event.target.value })} />
    <footer><button type="button" className="bot-button" onClick={close}>{l.cancel}</button><button type="submit" className="bot-button is-primary" disabled={!editing.title.trim()}>{l.save}</button></footer>
  </form>;
  return <Group title={formatMessage(l.memorySpace,{count:bot.memories.length,limit:BOT_LIMITS.memories})}
    action={!editing && <button type="button" className="bot-button" onClick={() => void open({ title: "", body: "" })}><Plus size={14} />{l.newNote}</button>}>
    {!!bot.memories.length && <div className="bot-access-field"><input type="search" aria-label={l.searchNotes} placeholder={l.searchNotes} value={query} onChange={e=>search(e.target.value)} />
      {health.state === "unavailable" ? <p role="alert" className="bot-error">{l.checksUnavailable}</p> :
        <small className="bot-note-source">{formatMessage(l.checkProgress, {
          verified:health.verified, stale:health.stale, unchecked:health.unchecked,
        })}</small>}
    </div>}
    {!health.available && <p className="bot-empty">{health.state === "blocked" ? l.noSafeSpace : l.memoryFull}</p>}
    {!!bot.memories.length && !filtered.length && <p className="bot-empty">{l.noMatchesMemory}</p>}
    {editing && !editing.id && form}
    {!bot.memories.length && !editing && <p className="bot-empty">{l.noNotes}</p>}
    {filtered.map((memory) => editing?.id === memory.id ? <div key={memory.id}>{form}</div> : <details key={memory.id} className="bot-fold is-row">
      <summary><ChevronRight size={13} /><span>{memory.title}</span><small>{memory.check ? (memory.check.state === "stale" ? l.staleNote : l.verifiedNote) : new Date(memory.updatedAt).toLocaleDateString()}</small></summary>
      <div className="bot-fold-body">
        {memory.summary && <strong>{memory.summary}</strong>}
        {memory.check && <div className="bot-note-source">
          {new Date(memory.check.at).toLocaleString()} · {memory.check.engine} · {memory.check.session}
          <p>{memory.check.evidence}</p>
        </div>}
        {memory.source && <small className="bot-note-source">{[memory.source.engine,memory.source.session,memory.source.workId].filter(Boolean).join(" · ")}</small>}
        <p>{memory.body || "—"}</p><span className="bot-actions"><button type="button" className="bot-button" onClick={() => void open({ id: memory.id, title: memory.title, body: memory.body, summary:memory.summary, updatedAt:memory.updatedAt })}>{l.edit}</button><button type="button" className="bot-button is-danger" aria-label={`${l.forget} ${memory.title}`} onClick={async () => {if(await confirmAction(noteConfirmation(l.confirmForget, l.forget, memory.title, bot.name, true))) await change({ action: "delete-memory", memoryId: memory.id, updatedAt:memory.updatedAt });}}>{l.forget}</button></span></div>
    </details>)}
  </Group>;
}

const TIMINGS: Record<BotTiming["kind"], (timeZone: string) => BotTiming> = {
  daily: (timeZone) => ({ kind: "daily", time: "09:00", timeZone }), weekly: (timeZone) => ({ kind: "weekly", time: "09:00", weekday: 1, timeZone }),
  interval: (timeZone) => ({ kind: "interval", minutes: 60, timeZone }), once: (timeZone) => ({ kind: "once", at: new Date(Date.now() + 3_600_000).toISOString(), timeZone }),
};
function when(timing: BotTiming, language: string, l: ReturnType<typeof botAccessLabels>) {
  switch (timing.kind) {
    case "daily": return formatMessage(l.atTime, { time: timing.time });
    case "weekly": return formatMessage(l.onWeekday, { day: weekday(language, timing.weekday), time: timing.time });
    case "interval": return formatMessage(l.every, {
      interval: new Intl.NumberFormat(language, { style: "unit", unit: "minute", unitDisplay: "long" }).format(timing.minutes),
    });
    case "once": return formatMessage(l.runOnce, { date: new Date(timing.at).toLocaleString(language) });
  }
}
type ScheduleDraft = Pick<BotSchedule, "title" | "prompt" | "timing" | "enabled"> & { id?: string };

function Schedules({ bot, save, retry }: { bot: BotView; save: Save; retry(key:string):Promise<boolean> }) {
  const { language, messages } = useUiLanguage(), l = botAccessLabels(messages.access);
  const {openSession} = useWorkspaceActions();
  const status = {starting:l.runStarting,started:l.runSent,skipped:l.runSkipped,failed:l.runError,uncertain:l.runUnknown};
  const runs = bot.scheduleRuns ?? [];
  const reason = (error?:string) => error === "Paused" ? l.runPaused : error === "Missed" ? l.runMissed : error === "Overlap" ? l.runOverlap : error;
  const { value: editing, open, change, close } = useForm<ScheduleDraft>();
  const put = (draft: ScheduleDraft) => save(({ schedules }) => ({ schedules: draft.id ? schedules.map((item) => item.id === draft.id ? { ...item, ...draft } : item) : [...schedules, draft] }));
  const form = editing && <ScheduleForm draft={editing} change={change} onSave={async () => { if (await put(editing)) close(); }} onCancel={close} onDelete={editing.id ? () => { void save(({ schedules }) => ({ schedules: schedules.filter((item) => item.id !== editing.id) })); close(); } : undefined} />;
  return <><Group note={l.scheduleHint} action={!editing && <button type="button" className="bot-button" onClick={() => void open({ title: "", prompt: "", enabled: true, timing: TIMINGS.daily(zone()) })}><Plus size={14} />{l.scheduleAdd}</button>}>
    {editing && !editing.id && form}
    {!bot.schedules.length && !editing && <p className="bot-empty">{l.scheduleEmpty}</p>}
    {bot.schedules.map((schedule) => editing?.id === schedule.id ? <div key={schedule.id}>{form}</div> : <div key={schedule.id} className="bot-set-row">
      <button type="button" className="bot-row-open" onClick={() => void open(schedule)}><strong>{schedule.title}</strong><small>{[when(schedule.timing, language, l), schedule.timing.timeZone, schedule.enabled && schedule.nextAt && `${l.nextRun} ${new Date(schedule.nextAt).toLocaleString(language)}`, reason(schedule.lastError)].filter(Boolean).join(" · ")}</small></button>
      <Switch label={formatMessage(l.scheduleEnabled, { title: schedule.title })} checked={schedule.enabled} onChange={(enabled) => void put({ ...schedule, enabled })} />
    </div>)}
  </Group>
  {!!runs.length && <Group title={l.runHistory}>
    {runs.map(run=><Row key={run.key} title={run.title + " · " + status[run.state]}
      hint={[new Date(run.plannedAt).toLocaleString(language),run.retryOf && l.retryRun,reason(run.error)].filter(Boolean).join(" · ")}>
      {run.session && <button className="bot-button" onClick={()=>openSession({kind:run.engine,sessionId:run.session!,title:run.title,cwd:bot.workspace,projectRoot:bot.workspace})}>{l.openChat}</button>}
      {["failed","skipped"].includes(run.state) && !runs.some(r=>r.retryOf===run.key) && bot.schedules.some(s=>s.id===run.schedule) &&
        <button className="bot-button" disabled={bot.paused} onClick={async()=>{if(await confirmAction(l.retryHint)) await retry(run.key);}}>{l.retryRun}</button>}
    </Row>)}
  </Group>}</>;
}

function ScheduleForm({ draft, change, onSave, onCancel, onDelete }: { draft: ScheduleDraft; change(next: ScheduleDraft): void; onSave(): void; onCancel(): void; onDelete?(): void }) {
  const { language, messages } = useUiLanguage(), l = botAccessLabels(messages.access);
  const { timing } = draft, set = (next: BotTiming) => change({ ...draft, timing: next });
  const local = (at: string) => { const date = new Date(at); return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16); };
  return <form className="bot-memory-form" onSubmit={(event) => { event.preventDefault(); onSave(); }}>
    <input aria-label={l.scheduleName} autoFocus placeholder={l.scheduleName} maxLength={BOT_LIMITS.workTitle} value={draft.title} onChange={(event) => change({ ...draft, title: event.target.value })} />
    <textarea aria-label={l.schedulePrompt} rows={3} placeholder={l.schedulePrompt} value={draft.prompt} onChange={(event) => change({ ...draft, prompt: event.target.value })} />
    <div className="bot-schedule-time">
      <select aria-label={l.scheduleRepeat} value={timing.kind} onChange={(event) => set(TIMINGS[event.target.value as BotTiming["kind"]](timing.timeZone))}><option value="daily">{l.daily}</option><option value="weekly">{l.weekly}</option><option value="interval">{l.interval}</option><option value="once">{l.once}</option></select>
      {timing.kind === "weekly" && <select aria-label={l.weekday} value={timing.weekday} onChange={(event) => set({ ...timing, weekday: Number(event.target.value) })}>{Array.from({ length: 7 }, (_, index) => <option key={index} value={index}>{weekday(language, index)}</option>)}</select>}
      {(timing.kind === "daily" || timing.kind === "weekly") && <input aria-label={l.time} type="time" value={timing.time} onChange={(event) => set({ ...timing, time: event.target.value })} />}
      {timing.kind === "interval" && <input aria-label={l.minutes} type="number" min={5} max={43200} value={timing.minutes || ""} onChange={(event) => set({ ...timing, minutes: Number(event.target.value) })} />}
      {timing.kind === "once" && <input aria-label={l.dateTime} type="datetime-local" value={local(timing.at)} onChange={(event) => { const at = new Date(event.target.value); if (!Number.isNaN(at.getTime())) set({ ...timing, at: at.toISOString() }); }} />}
    </div>
    <footer><small>{timing.timeZone}</small>{onDelete && <button type="button" className="bot-button is-danger" onClick={onDelete}>{l.remove}</button>}<button type="button" className="bot-button" onClick={onCancel}>{l.cancel}</button><button type="submit" className="bot-button is-primary" disabled={!draft.title.trim() || !draft.prompt.trim()}>{l.save}</button></footer>
  </form>;
}

function Notifications({ value, save }: { value: BotNotify; save: Save }) {
  const { botSettings: ui } = useUiLanguage().messages;
  const kinds: { key: keyof BotNotify; title: string; hint: string }[] = [
    { key: "waiting", title: ui.waiting, hint: ui.approval },
    { key: "done", title: ui.done, hint: ui.reported },
  ];
  return <Group note={ui.devices}>{kinds.map(({ key, title, hint }) => <Row key={key} title={title} hint={hint}><Switch label={title} checked={value[key]} onChange={(next) => void save(({ notify }) => ({ notify: { ...notify, [key]: next } }))} /></Row>)}</Group>;
}

function Limits({ value, save }: { value: BotLimits; save: Save }) {
  const { botSettings: ui } = useUiLanguage().messages;
  const rows: { key: keyof BotLimits; title: string; hint: string; max: number }[] = [
    { key: "maxConcurrent", title: ui.parallel, hint: ui.queue, max: BOT_LIMITS.concurrentMax },
    { key: "maxMinutes", title: ui.duration, hint: ui.timeout, max: BOT_LIMITS.minutesMax },
    { key: "reviewMinutes", title: ui.reviewInterval, hint: ui.reviewHint, max: BOT_LIMITS.minutesMax },
    { key: "quietMinutes", title: ui.silence, hint: ui.idleCheck, max: BOT_LIMITS.minutesMax },
    { key: "maxRounds", title: ui.rounds, hint: ui.roundsHint, max: BOT_LIMITS.roundsMax },
  ];
  return <Group>{rows.map(({ key, title, hint, max }) => <Row key={key} title={title} hint={hint}><TextField className="is-number" label={title} value={String(value[key])} required onSave={(text) => { const next = Number(text); return Number.isInteger(next) && next >= 1 && next <= max ? save(({ limits }) => ({ limits: { ...limits, [key]: next } })) : Promise.resolve(false); }} /></Row>)}</Group>;
}

/** A page of its own for a new Bot; everything else is set once it exists. */
export function NewBotPage({ onClose, onCreated, onDirtyChange }: { onClose(): void; onCreated(bot: BotView): void; onDirtyChange(dirty: boolean): void }) {
  const { botSettings: ui } = useUiLanguage().messages;
  const { changeBots } = botsFor(useWorkspaceScope());
  const projects = useProjects(), catalog: AgentCatalog = useAgentCatalog(projects ? projects[0]?.projectRoot ?? null : undefined);
  const [name, setName] = useState(""), [handle, setHandle] = useState<string | null>(null), [role, setRole] = useState(""), [avatar, setAvatar] = useState<Avatar>({ text: "", color: BOT_COLORS[0] });
  const [agent, setAgent] = useState<BotAgent>({ engine: "pi", model: null, effort: "" }), [grants, setGrants] = useState<BotGrant[]>([]);
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const dirty = !!(name || role || grants.length), { note } = useUnsavedCount(onDirtyChange);
  useEffect(() => dirty && !busy ? note() : undefined, [busy, dirty, note]);
  const create = async () => {
    setBusy(true); setError(null);
    try {
      const { id, bots } = await changeBots({ action: "create", bot: { name, handle: handle ?? "", role, avatar, agent, grants, limits: DEFAULT_BOT_LIMITS } });
      const made = bots.find((bot) => bot.id === id);
      if (made) onCreated(made);
    } catch (cause) { setError(cause instanceof Error ? cause.message : ui.saveError); setBusy(false); }
  };
  return <main className="bot-page is-new" aria-label={ui.newBot} data-unsaved={dirty || undefined}><div className="bot-page-scroll"><form className="bot-page-body" onSubmit={(event) => { event.preventDefault(); void create(); }}>
    <button type="button" className="bot-page-back" onClick={async () => { if (!dirty || await confirmAction(ui.discardBot)) onClose(); }}><ArrowLeft size={14} />{ui.back}</button>
    <h1>{ui.newBot}</h1><p className="bot-page-sub">{ui.intro}</p>
    <Group><div className="bot-identity-row">
      <AvatarField value={avatar} name={name} onChange={setAvatar} />
      <div>
        <span className="bot-input is-name"><input aria-label={ui.name} autoFocus placeholder={ui.giveName} maxLength={BOT_LIMITS.name} value={name} onChange={(event) => setName(event.target.value)} /></span>
        <span className="bot-input"><i>@</i><input aria-label={ui.handle} placeholder="bot" maxLength={BOT_LIMITS.handle} value={handle ?? handleFrom(name)} onChange={(event) => setHandle(event.target.value.toLowerCase())} /></span>
      </div>
    </div></Group>
    <Group title={ui.role} action={<span className="bot-examples">{[{ label: ui.lead, name: ui.leadName, role: ui.leadRole }, { label: ui.reviewer, name: ui.reviewerName, role: ui.reviewerRole }, { label: ui.daily, name: ui.dailyName, role: ui.dailyRole }].map((example) => <button key={example.label} type="button" onClick={() => { setRole(example.role); if (!name.trim()) setName(example.name); }}>{example.label}</button>)}</span>}>
      <div className="bot-long"><textarea aria-label={ui.role} rows={8} maxLength={BOT_LIMITS.role} placeholder={ui.roleExample} value={role} onChange={(event) => setRole(event.target.value)} /></div>
    </Group>
    <Group title={ui.agent}><Row title={ui.model} hint={ui.chatAgent}><AgentPicker label={ui.agentOfBot} value={agent} catalog={catalog} inherited={inheritedMain(ui)} onChange={setAgent} /></Row></Group>
    <Group title={ui.projects} note={ui.allowed}>
      {grants.map((grant) => <GrantRow key={grantKey(grant)} grant={grant} change={(patch) => setGrants(grants.map((item) => item === grant ? { ...item, ...patch } : item))} remove={() => setGrants(grants.filter((item) => item !== grant))} />)}
      <ProjectAdd grants={grants} onAdd={(added) => setGrants([...grants, ...added])} />
    </Group>
    <footer className="bot-create">{error && <p role="alert">{error}</p>}<button type="submit" className="bot-button is-primary" disabled={busy || !name.trim()}>{busy ? ui.creating : ui.create}</button></footer>
  </form></div></main>;
}
