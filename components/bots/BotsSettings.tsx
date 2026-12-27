"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Bot as BotIcon, Plus, X } from "lucide-react";
import { botsFor, useBots } from "@/hooks/useBots";
import { useProjectGroups } from "@/hooks/useProjectGroups";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { BOT_ENGINE_LABELS, BOT_ENGINES, BOT_LIMITS, BOT_WORK_ENDED, DEFAULT_BOT_LIMITS, type BotEngine, type BotGrant, type BotLimits, type BotSchedule, type BotServiceConfig, type BotTiming, type BotView } from "@/lib/bot-types";
import { confirmAction } from "@/lib/confirm-action";
import { fetchJsonFor } from "@/lib/fetch-json";
import { useWorkspaceActions } from "../workspace/WorkspaceActions";

interface Project { projectRoot: string; label: string }
interface Model { id: string; name: string; provider: string }
/** `checks` as typed, one command per line. */
type GrantDraft = Omit<BotGrant, "checks" | "services"> & { checks: string; services: BotServiceConfig[] };
type ScheduleDraft = Pick<BotSchedule, "title" | "prompt" | "timing" | "enabled"> & Partial<BotSchedule>;
interface Draft extends BotLimits { name: string; description: string; role: string; grants: GrantDraft[]; model: string; engine: BotEngine; approvals: "ask" | "auto"; schedules: ScheduleDraft[] }

const ROLES = [
  { label: "Coordinate several projects", role: `你负责协调我的几个项目。

- 改动涉及多个项目时，先读代码，定好接口约定，再分给各项目去改。
- 每个项目改完要通过检查；跨项目的改动要联调通过，才算完成。
- 有取舍、有风险，或同一个问题反复修不好时，带着证据来问我。
- 汇报先说结果和验证情况，再说需要我决定的事。` },
  { label: "Review changes", role: `你负责审查各项目的改动，只读不改。

- 重点看逻辑错误、边界情况、并发、安全和缺少的测试。
- 每个问题给出文件和行号、会怎样出错、建议怎么改，按严重程度排序。
- 没有问题就直说，不要凑数。` },
  { label: "Daily check", role: `你负责每天检查各项目的状态。

- 看未提交和未推送的改动、失败的检查、卡住或没做完的会话。
- 只读检查，不修改任何东西。
- 汇报控制在十行以内，只说需要我处理的事；一切正常就说一句正常。` },
];
const ROLE_HINT = "What it looks after, how it splits work, what counts as done, and what to ask you first.";
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const message = (cause: unknown) => cause instanceof Error ? cause.message : "Could not change this Bot";
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

const draftOf = (bot: BotView | null): Draft => ({
  name: bot?.name ?? "", description: bot?.description ?? "", role: bot?.role ?? "",
  grants: (bot?.grants ?? []).map((grant) => ({ ...grant, checks: grant.checks?.join("\n") ?? "", services: grant.services ?? [] })),
  ...(bot?.limits ?? DEFAULT_BOT_LIMITS), engine: bot?.engine ?? "pi", approvals: bot?.approvals ?? "ask", schedules: bot?.schedules ?? [],
  model: bot?.workerModel ? JSON.stringify([bot.workerModel.provider, bot.workerModel.modelId]) : "",
});

/** Settings → Bots: the list, and the editor of one of them. */
export function BotsSettings({ initialId, onDirtyChange, onOpened }: { initialId?: string; onDirtyChange(dirty: boolean): void; onOpened(): void }) {
  const bots = useBots();
  const { changeBots } = botsFor(useWorkspaceScope());
  const { openBot } = useWorkspaceActions();
  const [editing, setEditing] = useState<string | "new" | null>(initialId ?? null);
  const [error, setError] = useState<string | null>(null);
  const edited = editing && editing !== "new" ? bots.find((bot) => bot.id === editing) : null;

  if (editing === "new" || edited) return <BotEditor key={editing} bot={edited ?? null} onDirtyChange={onDirtyChange} onClose={() => { onDirtyChange(false); setEditing(null); }} />;
  const open = (bot: BotView) => { onOpened(); openBot(bot); };
  return <>
    <div className="settings-title"><h2>Bots</h2><p>A Bot is a standing chat with its own role and memory. It hands work out to sessions in your projects, checks it, and comes back with the results.</p></div>
    {error && <p role="alert" className="bot-error">{error}</p>}
    <section className="settings-section bot-list">
      {bots.map((bot) => {
        const active = bot.works.filter((work) => !BOT_WORK_ENDED.has(work.status)).length;
        return <div key={bot.id} className="bot-row">
          <BotIcon size={16} aria-hidden="true" />
          <span><strong>{bot.name}</strong><small>{bot.description || bot.grants.map((grant) => grant.label).join(", ") || "No projects yet"}{active ? ` · ${active} at work` : ""}{bot.paused ? " · Paused" : ""}</small></span>
          <button type="button" className="is-primary" aria-label={`Open ${bot.name}`} onClick={() => open(bot)}>Open</button>
          <button type="button" aria-label={`Edit ${bot.name}`} onClick={() => setEditing(bot.id)}>Edit</button>
          <button type="button" aria-label={`${bot.paused ? "Resume" : "Pause"} ${bot.name}`} title={bot.paused ? undefined : "Running work finishes; nothing new starts"} onClick={() => { setError(null); changeBots({ action: bot.paused ? "resume" : "pause", id: bot.id }).catch((cause) => setError(message(cause))); }}>{bot.paused ? "Resume" : "Pause"}</button>
        </div>;
      })}
      <button type="button" className="bot-new" onClick={() => setEditing("new")}><Plus size={14} />New Bot</button>
    </section>
  </>;
}

function BotEditor({ bot, onDirtyChange, onClose }: { bot: BotView | null; onDirtyChange(dirty: boolean): void; onClose(): void }) {
  const scope = useWorkspaceScope();
  const { changeBots } = botsFor(scope);
  const { fetchJsonWithTimeout } = fetchJsonFor(scope);
  const groups = useProjectGroups();
  // What the editor opened with: later changes by the Bot's work must not reset the fields.
  const [initial] = useState(() => ({ draft: draftOf(bot), revision: bot?.revision ?? 0 }));
  const [draft, setDraft] = useState(initial.draft);
  const [projects, setProjects] = useState<Project[]>([]);
  const [models, setModels] = useState<Model[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(initial.draft), [draft, initial]);
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  useEffect(() => {
    const controller = new AbortController();
    const load = async <T,>(url: string, take: (body: T) => void) => {
      try {
        const { response, body } = await fetchJsonWithTimeout<T>(url, { signal: controller.signal, cache: "no-store" });
        if (response.ok && !controller.signal.aborted) take(body);
      } catch { /* The rest of the editor works without the list. */ }
    };
    void load<{ projects?: Project[] }>("/api/projects", (body) => setProjects(body.projects ?? []));
    void load<{ modelList?: Model[] }>("/api/models", (body) => setModels(body.modelList ?? []));
    return () => controller.abort();
  }, [fetchJsonWithTimeout]);

  const set = (patch: Partial<Draft>) => setDraft((current) => ({ ...current, ...patch }));
  const labelOf = (root: string) => projects.find((project) => project.projectRoot === root)?.label ?? root.split(/[\\/]/).filter(Boolean).at(-1) ?? root;
  const add = (roots: string[]) => setDraft((current) => ({ ...current, grants: [...current.grants,
    ...roots.filter((root) => !current.grants.some((grant) => grant.projectRoot === root)).map((root) => ({ projectRoot: root, label: labelOf(root), access: "write" as const, worktree: true, checks: "", services: [] }))] }));
  const change = (root: string, patch: Partial<GrantDraft>) => setDraft((current) => ({ ...current, grants: current.grants.map((grant) => grant.projectRoot === root ? { ...grant, ...patch } : grant) }));
  const free = projects.filter((project) => !draft.grants.some((grant) => grant.projectRoot === project.projectRoot));

  async function run(body: Record<string, unknown>, done?: () => void) {
    setBusy(true); setError(null);
    try { await changeBots(body); if (mounted.current) done?.(); }
    catch (cause) { if (mounted.current) setError(message(cause)); }
    finally { if (mounted.current) setBusy(false); }
  }
  const save = () => {
    const [provider, modelId] = draft.model ? JSON.parse(draft.model) as [string, string] : [];
    const input = { name: draft.name, description: draft.description, role: draft.role, engine: draft.engine, approvals: draft.approvals, schedules: draft.schedules,
      grants: draft.grants.map((grant) => ({ ...grant, checks: grant.checks.split("\n").map((line) => line.trim()).filter(Boolean), services: grant.services.filter((service) => service.name.trim() || service.command.trim()) })),
      limits: { maxConcurrent: draft.maxConcurrent, maxRounds: draft.maxRounds, maxMinutes: draft.maxMinutes, quietMinutes: draft.quietMinutes }, workerModel: provider ? { provider, modelId } : null };
    void run(bot ? { action: "update", id: bot.id, revision: initial.revision, bot: input } : { action: "create", bot: input }, onClose);
  };
  const remove = async () => {
    if (!await confirmAction(`Delete “${bot!.name}” with its role, memory, schedules and folder? Work sessions and unmerged worktrees stay in their projects.`)) return;
    await run({ action: "delete", id: bot!.id }, onClose);
  };
  const cancel = async () => { if (!dirty || await confirmAction("You have unsaved changes to this Bot. Discard them?")) onClose(); };
  const number = (key: keyof BotLimits, label: string, max: number) => <label>{label}<input type="number" min={1} max={max} value={draft[key] || ""} onChange={(event) => set({ [key]: Number(event.target.value) })} /></label>;

  return <form className="bot-editor" onSubmit={(event) => { event.preventDefault(); save(); }}>
    <div className="settings-title"><h2>{bot ? `Edit ${bot.name}` : "New Bot"}</h2></div>
    <label>Name<input value={draft.name} maxLength={BOT_LIMITS.name} disabled={busy} autoFocus={!bot} onChange={(event) => set({ name: event.target.value })} /></label>
    <label>Summary<input value={draft.description} maxLength={BOT_LIMITS.description} disabled={busy} placeholder="Optional" onChange={(event) => set({ description: event.target.value })} /></label>
    <label>Role<textarea aria-label="Role" value={draft.role} maxLength={BOT_LIMITS.role} rows={7} disabled={busy} placeholder={ROLE_HINT} onChange={(event) => set({ role: event.target.value })} /></label>
    {!draft.role && <div className="bot-examples"><span>Start from</span>{ROLES.map((example) => <button key={example.label} type="button" disabled={busy} onClick={() => set({ role: example.role })}>{example.label}</button>)}</div>}

    <fieldset disabled={busy}><legend>Projects</legend>
      <p>It can start work only here. For anything else it asks you first.</p>
      {draft.grants.map((grant) => <GrantFields key={grant.projectRoot} grant={grant} change={(patch) => change(grant.projectRoot, patch)} remove={() => set({ grants: draft.grants.filter((item) => item.projectRoot !== grant.projectRoot) })} />)}
      <div className="bot-add">
        <select aria-label="Add project" value="" onChange={(event) => { if (event.target.value) add([event.target.value]); }}>
          <option value="">Add a project…</option>
          {free.map((project) => <option key={project.projectRoot} value={project.projectRoot}>{project.label}</option>)}
        </select>
        {groups.length > 0 && <select aria-label="Add project group" value="" onChange={(event) => { const group = groups.find((item) => item.id === event.target.value); if (group) add(group.projectRoots); }}>
          <option value="">Add a project group…</option>
          {groups.map((group) => <option key={group.id} value={group.id}>{group.name} ({group.projectRoots.length})</option>)}
        </select>}
      </div>
    </fieldset>

    <fieldset disabled={busy}><legend>Work sessions</legend>
      <div className="bot-limits">
        <label>Agent<select aria-label="Agent" value={draft.engine} onChange={(event) => set({ engine: event.target.value as BotEngine })}>{BOT_ENGINES.map((engine) => <option key={engine} value={engine}>{BOT_ENGINE_LABELS[engine]}</option>)}</select></label>
        <label>Pi model<select aria-label="Pi model" value={draft.model} onChange={(event) => set({ model: event.target.value })}>
          <option value="">Same as the Bot’s chat</option>
          {draft.model && !models.some((model) => JSON.stringify([model.provider, model.id]) === draft.model) && <option value={draft.model}>{(JSON.parse(draft.model) as string[]).join("/")}</option>}
          {models.map((model) => <option key={`${model.provider}/${model.id}`} value={JSON.stringify([model.provider, model.id])}>{model.name} · {model.provider}</option>)}
        </select></label>
      </div>
      <label>Commands of Claude and Codex<select aria-label="Commands of Claude and Codex" value={draft.approvals} onChange={(event) => set({ approvals: event.target.value as "ask" | "auto" })}>
        <option value="ask">Ask me when they need approval</option><option value="auto">Run without asking</option>
      </select></label>
      <p>{draft.approvals === "auto" ? "Claude runs every command without asking. Codex stays inside its sandbox and is refused what lies outside." : "They edit files on their own and wait for you before other commands. Pi never asks."}</p>
      <div className="bot-limits">
        {number("maxConcurrent", "Sessions at once", BOT_LIMITS.concurrentMax)}
        {number("maxMinutes", "Stop a run after (minutes)", BOT_LIMITS.minutesMax)}
        {number("quietMinutes", "Report silence after (minutes)", BOT_LIMITS.minutesMax)}
        {number("maxRounds", "Reports before it waits for you", BOT_LIMITS.roundsMax)}
      </div>
    </fieldset>

    <fieldset disabled={busy}><legend>Schedules</legend>
      {draft.schedules.map((schedule, index) => <ScheduleFields key={schedule.id ?? index} schedule={schedule} change={(patch) => set({ schedules: draft.schedules.map((item, at) => at === index ? { ...item, ...patch } : item) })} remove={() => set({ schedules: draft.schedules.filter((_, at) => at !== index) })} />)}
      <button type="button" className="bot-new" onClick={() => set({ schedules: [...draft.schedules, { title: "", prompt: "", enabled: true, timing: { kind: "daily", time: "09:00", timeZone: zone() } }] })}><Plus size={14} />Add schedule</button>
    </fieldset>

    {bot && bot.memories.length > 0 && <fieldset disabled={busy}><legend>Memory</legend>
      {bot.memories.map((memory) => <details key={memory.id} className="bot-memory">
        <summary><span>{memory.title}</span><button type="button" aria-label={`Forget ${memory.title}`} onClick={(event) => { event.preventDefault(); void run({ action: "delete-memory", id: bot.id, memoryId: memory.id }); }}>Forget</button></summary>
        <p>{memory.body || "No details"}</p>
      </details>)}
    </fieldset>}

    {error && <p role="alert" className="bot-error">{error}</p>}
    <footer>{bot && <button type="button" className="is-danger" disabled={busy} onClick={() => void remove()}>Delete Bot</button>}<span />
      <button type="button" disabled={busy} onClick={() => void cancel()}>Cancel</button>
      <button type="submit" className="is-primary" disabled={busy || !draft.name.trim() || (!!bot && !dirty)}>{busy ? "Saving…" : bot ? "Save" : "Create Bot"}</button></footer>
  </form>;
}

function GrantFields({ grant, change, remove }: { grant: GrantDraft; change(patch: Partial<GrantDraft>): void; remove(): void }) {
  const service = (index: number, patch: Partial<BotServiceConfig>) => change({ services: grant.services.map((item, at) => at === index ? { ...item, ...patch } : item) });
  const checks = grant.checks.split("\n").filter((line) => line.trim()).length;
  return <div className="bot-grant-group">
    <div className="bot-grant">
      <span><strong>{grant.label}</strong><small title={grant.projectRoot}>{grant.projectRoot}</small></span>
      <select aria-label={`Access to ${grant.label}`} value={grant.access === "read" ? "read" : grant.worktree ? "worktree" : "folder"}
        onChange={(event) => change(event.target.value === "read" ? { access: "read" } : { access: "write", worktree: event.target.value === "worktree" })}>
        <option value="read">Read only</option><option value="worktree">Write in a worktree</option><option value="folder">Write in the project folder</option>
      </select>
      <button type="button" aria-label={`Remove ${grant.label}`} onClick={remove}><X size={13} /></button>
    </div>
    <details className="bot-memory">
      <summary><span>Checks and services · {checks || grant.services.length ? `${checks} checks, ${grant.services.length} services` : "none; the Bot can propose them"}</span></summary>
      <label>Checks after each change, one command per line<textarea aria-label={`Checks of ${grant.label}`} rows={3} value={grant.checks} placeholder={"npm run typecheck\nnpm test"} onChange={(event) => change({ checks: event.target.value })} /></label>
      <p>Services it can start to test projects together.</p>
      {grant.services.map((item, index) => <div key={index} className="bot-service">
        <input aria-label="Service name" placeholder="api" value={item.name} onChange={(event) => service(index, { name: event.target.value })} />
        <input aria-label="Service command" placeholder="npm run dev" value={item.command} onChange={(event) => service(index, { command: event.target.value })} />
        <input aria-label="Service address" placeholder="http://127.0.0.1:3000" value={item.url ?? ""} onChange={(event) => service(index, { url: event.target.value })} />
        <button type="button" aria-label={`Remove service ${item.name}`} onClick={() => change({ services: grant.services.filter((_, at) => at !== index) })}><X size={13} /></button>
      </div>)}
      <button type="button" onClick={() => change({ services: [...grant.services, { name: "", command: "", url: "" }] })}>Add service</button>
    </details>
  </div>;
}

function ScheduleFields({ schedule, change, remove }: { schedule: ScheduleDraft; change(patch: Partial<ScheduleDraft>): void; remove(): void }) {
  const { timing } = schedule, timeZone = timing.timeZone;
  const local = (at: string) => { const date = new Date(at); return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16); };
  const kinds: Record<BotTiming["kind"], () => BotTiming> = {
    daily: () => ({ kind: "daily", time: "09:00", timeZone }), weekly: () => ({ kind: "weekly", time: "09:00", weekday: 1, timeZone }),
    interval: () => ({ kind: "interval", minutes: 60, timeZone }), once: () => ({ kind: "once", at: new Date(Date.now() + 3_600_000).toISOString(), timeZone }),
  };
  return <div className="bot-schedule">
    <div className="bot-grant">
      <input aria-label="Schedule title" placeholder="Morning check" value={schedule.title} onChange={(event) => change({ title: event.target.value })} />
      <label className="bot-toggle"><input type="checkbox" checked={schedule.enabled} onChange={(event) => change({ enabled: event.target.checked })} />On</label>
      <button type="button" aria-label={`Remove schedule ${schedule.title}`} onClick={remove}><X size={13} /></button>
    </div>
    <div className="bot-limits">
      <select aria-label="Repeat" value={timing.kind} onChange={(event) => change({ timing: kinds[event.target.value as BotTiming["kind"]]() })}><option value="daily">Every day</option><option value="weekly">Every week</option><option value="interval">Every few minutes</option><option value="once">Once</option></select>
      {timing.kind === "weekly" && <select aria-label="Weekday" value={timing.weekday} onChange={(event) => change({ timing: { ...timing, weekday: Number(event.target.value) } })}>{DAYS.map((day, index) => <option key={day} value={index}>{day}</option>)}</select>}
      {(timing.kind === "daily" || timing.kind === "weekly") && <input aria-label="Time" type="time" value={timing.time} onChange={(event) => change({ timing: { ...timing, time: event.target.value } })} />}
      {timing.kind === "interval" && <input aria-label="Minutes" type="number" min={5} max={43200} value={timing.minutes || ""} onChange={(event) => change({ timing: { ...timing, minutes: Number(event.target.value) } })} />}
      {timing.kind === "once" && <input aria-label="Date and time" type="datetime-local" value={local(timing.at)} onChange={(event) => { const at = new Date(event.target.value); if (!Number.isNaN(at.getTime())) change({ timing: { ...timing, at: at.toISOString() } }); }} />}
    </div>
    <textarea aria-label="Schedule message" rows={2} placeholder="What to do each time" value={schedule.prompt} onChange={(event) => change({ prompt: event.target.value })} />
    <p>{[timing.timeZone, schedule.enabled && schedule.nextAt && `next ${new Date(schedule.nextAt).toLocaleString()}`, schedule.lastAt && `last ${new Date(schedule.lastAt).toLocaleString()}`, schedule.lastError].filter(Boolean).join(" · ")}</p>
  </div>;
}
