"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Plus, RefreshCw, Search, Trash2, Upload } from "lucide-react";
import { Switch } from "@/components/Switch";
import { botsFor, useBots, useBotMachines } from "@/hooks/useBots";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import type { BotSkillStatus, SkillInfo, SkillSearchResult } from "@/lib/api-types";
import type { botAccessLabels } from "@/lib/bot-access-labels";
import type { BotView } from "@/lib/bot-types";
import { confirmAction } from "@/lib/confirm-action";
import { fetchJsonFor } from "@/lib/fetch-json";
import { Group, Row, useUnsaved } from "./BotSettingRows";

type Labels = ReturnType<typeof botAccessLabels>;
type Mode = "catalog" | "createSkill" | "importSkill";
const selection = (list: string[], name: string, checked: boolean) =>
  checked ? [...new Set([...list, name])] : list.filter(s => s !== name);

export function BotSkills({ bot, save, labels: l }: {
  bot: BotView; save(patch: Record<string, unknown>): Promise<boolean>; labels: Labels;
}) {
  const scope = useWorkspaceScope();
  const { fetchJsonWithTimeout } = fetchJsonFor(scope);
  const { changeBots } = botsFor(scope);
  const targets = useBots().filter(b=>b.id!==bot.id && !b.guest);
  const machines = useBotMachines();
  const [sharedWith, setSharedWith] = useState("");
  const [skills, setSkills] = useState<SkillInfo[]>();
  const [undo, setUndo] = useState<{ before: NonNullable<BotView["skillRefs"]>; after: string }>();
  const [sessions, setSessions] = useState<BotSkillStatus[]>([]);
  const [missing, setMissing] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const engineName = { pi: "Pi", claude: "Claude Code", codex: "Codex" };
  const selectionKey = JSON.stringify([bot.skills, bot.skillRefs, bot.disabledTools, bot.skillLinks]);
  const reload = useCallback(async (signal?: AbortSignal) => {
    const { response, body } = await fetchJsonWithTimeout<{ skills: SkillInfo[]; missing?: string[]; sessions?: BotSkillStatus[] }>(
      "/api/skills?cwd=" + encodeURIComponent(bot.workspace) + "&bot=" + encodeURIComponent(bot.id), { signal, cache: "no-store" }, 30000);
    if (!response.ok) throw new Error(l.loadSkills);
    if (!signal?.aborted) {
      setSkills(body.skills);
      setMissing(body.missing ?? []);
      setSessions(body.sessions ?? []);
    }
  }, [bot.id, bot.workspace, fetchJsonWithTimeout, l.loadSkills]);
  useEffect(() => {
    const controller = new AbortController();
    void reload(controller.signal).catch(() => { if (!controller.signal.aborted) setError(l.loadSkills); });
    return () => controller.abort();
  }, [reload, l.loadSkills, selectionKey]);

  async function run(action: () => Promise<unknown>) {
    setError(""); setBusy(true);
    try { await action(); }
    catch (e) {
      const message = e instanceof Error ? e.message : "";
      setError(message === "Skill already exists" ? l.duplicateSkill : message === "Invalid SKILL.md" ? l.invalidSkill : l.failedSkill);
    } finally { setBusy(false); }
  }
  const refs = bot.skillRefs ?? [];
  const candidates = skills ?? [];
  const duplicates = new Set(candidates.filter((s, i) => candidates.findIndex(other => other.name === s.name) !== i).map(s => s.name));
  const available = (s: SkillInfo) => !s.disableModelInvocation && s.reason !== "unavailable";
  const matches = (s: SkillInfo) => {
    const ref = refs.find(r => r.name === s.name);
    return ref ? ref.id === s.skillId : !duplicates.has(s.name) && s.reason !== "conflict";
  };
  const chosen = (s: SkillInfo) => available(s) && matches(s) && (!bot.skills || bot.skills.includes(s.name));
  const enabled = candidates.filter(chosen);
  const names = enabled.map(s => s.name);
  const own = candidates.filter(s => s.workspaceLocal);
  const shared = candidates.filter(s => !s.workspaceLocal);
  const legacy = enabled.filter(s => bot.skills && s.skillId && !refs.some(ref => ref.name === s.name));
  const bindings = (items: SkillInfo[]) => items.flatMap(s => s.skillId ? [{ name: s.name, id: s.skillId }] : []);
  const choose = async (s: SkillInfo, checked: boolean) => {
    const remaining = refs.filter(ref => ref.name !== s.name);
    return save({ skills: selection(bot.skills ?? names, s.name, checked),
      skillRefs: checked ? [...remaining, ...bindings([s])] : remaining });
  };
  const unresolved = candidates.some(s => s.reason !== "unavailable" && !matches(s) &&
    !candidates.some(other => other.name === s.name && matches(other)));
  const rows = (s: SkillInfo, local: boolean) => {
    const source = s.skillPackage ?? s.install?.package;
    const link = bot.skillLinks?.find(ref=>ref.id===s.skillId);
    const act = (action:string,title:string,targetId?:string,allow?:boolean) => run(async()=>{
      if (action!=="remote-skill" && !await confirmAction(title + " · " + s.name + "?")) return;
      await changeBots({action,id:bot.id,skillId:s.skillId,version:s.version,targetId,allow});
      setSharedWith(action==="share-skill" ? s.skillId+":"+targetId : "");
      await reload();
    });
    const sent = targets.find(t=>sharedWith===s.skillId+":"+t.id);
    const details = s.filePath && <details className="bot-skill-source">
      <summary>{source ?? l.skillDetails}</summary>
      <code>{s.filePath}</code>
      {s.version && <span>{l.version} · <code title={s.version}>{s.version.slice(0, 12)}</code></span>}
      {local && chosen(s) && s.filePath.endsWith("/SKILL.md") && !!targets.length && <div className="bot-actions">
        <select aria-label={l.shareSkill} value="" disabled={busy} onChange={e=>{
          const target=targets.find(t=>t.id===e.target.value);
          if (target) void act("share-skill",l.shareExplain+"\n@"+target.handle,target.id);
        }}><option value="">{l.shareSkill}</option>{targets.map(t=><option value={t.id} key={t.id}>@{t.handle}</option>)}</select>
        {sent && <small role="status">{l.sharedDone} @{sent.handle}</small>}
      </div>}
      {s.linked && <div className="bot-actions">
        <span>{l.linkUsers} · {s.references}</span>
        {link?.previous && <button className="bot-button" disabled={busy} onClick={()=>void act("rollback-skill",l.rollbackSkill)}>{l.rollbackSkill}</button>}
        <button className="bot-button" disabled={busy} onClick={()=>void act("unlink-skill",l.unlinkSkill)}>{l.unlinkSkill}</button>
        {s.references===1 && <button className="bot-button" disabled={busy} onClick={()=>void act("uninstall-skill",l.archiveSkill)}>{l.archiveSkill}</button>}
      </div>}
      {!!machines.length && source && /^[\w.-]+\/[\w.-]+@[a-z0-9-]+$/.test(source) && <>
        <p>{l.remoteUse}</p><small>{l.remoteHint}</small>
        {machines.map(m=><div key={m.id} className="bot-actions"><Switch label={m.name}
          checked={!!bot.remoteSkills?.some(r=>r.machine===m.id && r.id===s.skillId && r.version===s.version)}
          disabled={busy || !chosen(s)} onChange={v=>void act("remote-skill","",m.id,v)} />{m.name} · {m.id.slice(-6)}</div>)}
      </>}
    </details>;
    return <Row key={s.filePath ?? s.name} title={s.name} hint={duplicates.has(s.name) ? s.filePath : s.description} detail={details}>
      <div className="bot-skill-actions">
        {local && s.removal && <button className="bot-icon-button" aria-label={l.removeSkill(s.name)} title={l.removeSkill(s.name)}
          disabled={busy} onClick={() => void run(() => modify(s))}><Trash2 size={14} /></button>}
        {s.reason === "unavailable" ? <small>{l.skillBlocked}</small> : !matches(s)
          ? <button className="bot-button" disabled={busy || !bot.skills || !available(s)}
            title={l.inheritHint} onClick={() => void run(() => choose(s, true))}>{l.useSource}</button>
          : !local && s.disableModelInvocation ? <small>{l.disabledSkill}</small>
          : <Switch label={s.name} disabled={busy || (local ? !s.canToggle : !bot.skills)} checked={chosen(s)}
            onChange={value => void run(() => local ? modify(s, value) : choose(s, value))} />}
      </div>
    </Row>;
  };
  const query = search.trim().toLowerCase();
  const shown = shared.filter(s => !query || [s.name, s.description].some(value => value?.toLowerCase().includes(query)));
  const disabled = bot.disabledTools ?? [];

  async function modify(skill: SkillInfo, enabled?: boolean) {
    const remove = enabled === undefined;
    if (remove && !await confirmAction(l.confirmRemoval(skill.name))) return;
    const { response } = await fetchJsonWithTimeout<Pick<SkillInfo, "removal">>("/api/skills", {
      method: remove ? "DELETE" : "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: bot.workspace, filePath: skill.filePath, workspaceOnly: true,
        ...(remove ? { version: skill.removal?.version, confirm: true } : { disableModelInvocation: !enabled }) }),
    }, 30000);
    if (!response.ok) throw new Error(l.failedSkill);
    if (bot.skills && matches(skill) && bot.skills.includes(skill.name) !== !!enabled) await choose(skill, !!enabled);
    await reload();
  }

  return <>
    {skills && <Group>
      <Row title={l.configured + " · " + names.length} hint={l.configHint}>
        <div className="bot-skill-actions">
          <span className="bot-tally">{engineName[bot.agent.engine]}</span>
          <button className="bot-icon-button" disabled={busy} title={l.refresh} aria-label={l.refresh}
            onClick={() => void run(() => reload())}><RefreshCw size={14} /></button>
        </div>
      </Row>
      {sessions.map(({engine, role, state, count}) =>
        <Row key={[engine, role, state].join("-")} title={engineName[engine] + " · " + l.skillSession[role] + (count > 1 ? " × " + count : "")}
          hint={l.skillSession[state]} />)}
      {missing.filter(name => bot.skills?.includes(name) && !names.includes(name)).map(name =>
        <Row key={name} title={name} hint={l.missingSkill} />)}
      {unresolved && <Row title={l.chooseSource} hint={l.inheritHint} />}
      {!!legacy.length && <Row title={l.legacySkills} hint={legacy.map(s => s.name).join(", ")}>
        <button className="bot-button" disabled={busy} onClick={() => void run(async () => {
          const skillRefs = [...refs, ...bindings(legacy)];
          if (await save({ skills: bot.skills, skillRefs })) setUndo({ before: refs, after: JSON.stringify(skillRefs) });
        })}>{l.bindSkills}</button>
      </Row>}
      {undo && undo.after === JSON.stringify(refs) && <div className="bot-access-field">
        <button className="bot-button" disabled={busy} onClick={() => void run(async () => {
          if (await save({ skills: bot.skills, skillRefs: undo.before })) setUndo(undefined);
        })}>{l.undoBinding}</button>
      </div>}
    </Group>}
    <Group title={l.own} note={l.onlyHere} action={!adding &&
      <button className="bot-button is-primary" disabled={busy || !skills} onClick={() => { setError(""); setAdding(true); }}><Plus size={14} />{l.add}</button>}>
      {adding && <AddSkill labels={l} skills={skills ?? []} busy={busy}
        cancel={() => { setAdding(false); setError(""); }}
        submit={input => run(async () => {
          await changeBots({ action: "add-skill", id: bot.id, ...input });
          setAdding(false);
          await reload();
        })} />}
      {error && <div role="alert" className="bot-access-field bot-error">{error}
        <button className="bot-button" disabled={busy} onClick={() => void run(() => reload())}>{l.refresh}</button></div>}
      {!adding && !own.length && !error && <p className="bot-access-empty">{skills ? l.emptyOwn : l.loading}</p>}
      {own.map(skill => rows(skill, true))}
    </Group>
    <Group>
      <Row title={l.useSkills} hint={l.useSkillsHint}>
        <Switch label={l.useSkills} checked={!disabled.includes("bot_skill")} disabled={busy}
          onChange={checked => void run(() => save({ disabledTools: selection(disabled, "bot_skill", !checked) }))} />
      </Row>
      <Row title={l.inherit} hint={l.inheritHint}>
        <Switch label={l.inherit} disabled={busy || !skills} checked={!bot.skills}
          onChange={inherit => void run(() => save(inherit ? { skills: null } : { skills: names, skillRefs: bindings(enabled) }))} />
      </Row>
    </Group>
    {skills && <Group title={l.installed} action={<span className="bot-tally">{shared.filter(chosen).length} / {shared.length}</span>}>
      {shared.length > 5 && <div className="bot-access-field"><input type="search" placeholder={l.search} aria-label={l.search} value={search} onChange={e => setSearch(e.target.value)} /></div>}
      {!shown.length && <p className="bot-access-empty">{shared.length ? l.noMatches : l.noSkills}</p>}
      {shown.map(skill => rows(skill, false))}
    </Group>}
  </>;
}

type Attachment = { path: string; data: string };

async function readDirectory(files: File[]) {
  const entries = files.map(file => ({ file, path: file.webkitRelativePath.split("/").slice(1).join("/") }))
    .filter(({ path }) => !path.split("/").some(part => part.startsWith(".")));
  const main = entries.find(e => e.path === "SKILL.md");
  if (!main || main.file.size > 128000 || entries.length > 257 ||
    entries.some(e => e !== main && e.path.toLowerCase().endsWith("/skill.md")) ||
    entries.reduce((sum, e) => sum + (e === main ? 0 : e.file.size), 0) > 4 * 1024 * 1024) throw new Error();
  const resources = await Promise.all(entries.filter(e => e !== main).map(async ({ file, path }) => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let raw = "";
    for (let offset = 0; offset < bytes.length; offset += 8192) raw += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    return { path, data: btoa(raw) };
  }));
  return { markdown: await main.file.text(), resources };
}

function AddSkill({ labels: l, skills, busy, cancel, submit }: {
  labels: Labels; skills: SkillInfo[]; busy: boolean; cancel(): void;
  submit(input: { text: string; resources?: Attachment[] } | { package: string }): Promise<void>;
}) {
  const { fetchJsonWithTimeout } = fetchJsonFor(useWorkspaceScope());
  const [mode, setMode] = useState<Mode>("catalog");
  const [query, setQuery] = useState(""), [results, setResults] = useState<SkillSearchResult[]>();
  const [loading, setLoading] = useState(false), [error, setError] = useState("");
  const [name, setName] = useState(""), [description, setDescription] = useState(""), [body, setBody] = useState("");
  const [markdown, setMarkdown] = useState("");
  const file = useRef<HTMLInputElement>(null), folder = useRef<HTMLInputElement>(null);
  const [resources, setResources] = useState<Attachment[]>([]);
  useUnsaved(!!(name || description || body || markdown));
  async function search() {
    if (!query.trim() || loading) return;
    setLoading(true); setResults(undefined); setError("");
    try {
      const { response, body } = await fetchJsonWithTimeout<{ results: SkillSearchResult[] }>("/api/skills/search", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: query.trim(), limit: 12 }),
      }, 30000);
      if (!response.ok) throw new Error();
      setResults(body.results);
    } catch { setError(l.loadSkills); }
    finally { setLoading(false); }
  }
  return <div className="bot-skill-add">
    <div className="bot-actions">{(["catalog", "createSkill", "importSkill"] as const).map(key =>
      <button key={key} type="button" aria-pressed={mode === key} disabled={busy || loading}
        onClick={() => { setMode(key); setError(""); }}>{l[key]}</button>)}</div>
    {mode === "catalog" && <>
      <form className="bot-skill-search" onSubmit={e => { e.preventDefault(); void search(); }}>
        <input type="search" aria-label={l.searchCatalog} placeholder={l.searchCatalog} value={query}
          onChange={e => { setQuery(e.target.value); setResults(undefined); }} disabled={busy || loading} />
        <button className="bot-button" disabled={busy || loading || !query.trim()}><Search size={14} />{l.find}</button>
      </form>
      {loading && <span role="status">{l.loading}</span>}
      {results && !results.length && <span>{l.noMatches}</span>}
      {!!results?.length && <div className="bot-skill-results">{results.map(item => {
        const [source, title] = item.package.split("@");
        const installed = skills.some(skill => skill.name === title);
        return <Row key={item.package} title={title} hint={source}>
          <button className="bot-button" disabled={busy || installed} onClick={() => void submit({ package: item.package })}>{installed ? l.added : l.install}</button>
        </Row>;
      })}</div>}
    </>}
    {mode === "createSkill" && <>
      <label>{l.skillName}<input placeholder="release-notes" value={name} maxLength={64} disabled={busy} onChange={e => setName(e.target.value)} /></label>
      <label>{l.description}<input value={description} disabled={busy} onChange={e => setDescription(e.target.value)} /></label>
      <label>{l.instructions}<textarea rows={5} value={body} disabled={busy} onChange={e => setBody(e.target.value)} /></label>
    </>}
    {mode === "importSkill" && <>
      <div className="bot-actions">
        <input type="file" multiple hidden ref={folder} {...{ webkitdirectory: "" }} onChange={async e => {
          const files = Array.from(e.target.files ?? []); e.target.value = "";
          if (!files.length) return;
          setError(""); setMarkdown(""); setResources([]); setLoading(true);
          try {
            const selected = await readDirectory(files);
            setMarkdown(selected.markdown); setResources(selected.resources);
          } catch { setError(l.folderError); } finally { setLoading(false); }
        }} />
        <input type="file" hidden accept=".md" ref={file} onChange={async e => {
          const input = e.target.files?.[0]; e.target.value = "";
          if (!input) return;
          setError(""); setMarkdown(""); setResources([]); setLoading(true);
          try {
            if (input.size > 128000) throw new Error();
            setMarkdown(await input.text());
          } catch { setError(l.invalidSkill); } finally { setLoading(false); }
        }} />
        <button className="bot-button" disabled={busy || loading} onClick={() => file.current?.click()}><Upload size={14} />{l.choose}</button>
        <button className="bot-button" disabled={busy || loading} onClick={() => folder.current?.click()}>{l.chooseFolder}</button>
      </div>
      <small>{l.importHintSkill}</small>
      {!!resources.length && <details className="bot-skill-source" open>
        <summary>{l.attachments} · {resources.length}</summary>
        {resources.map(item => <code key={item.path}>{item.path}</code>)}
      </details>}
      <textarea rows={7} aria-label="SKILL.md" className="is-code" placeholder="SKILL.md" disabled={busy || loading} value={markdown} onChange={e => setMarkdown(e.target.value)} />
    </>}
    {error && <div className="bot-error" role="alert">{error}</div>}
    <div className="bot-actions">
      <button className="bot-button" disabled={busy} onClick={cancel}>{l.cancel}</button>
      {mode !== "catalog" && <button className="bot-button is-primary"
        disabled={busy || loading || (mode === "importSkill" ? !markdown.trim() : !name.trim() || !description.trim() || !body.trim())}
        onClick={() => void submit({ ...(mode === "importSkill" && resources.length ? { resources } : {}), text: mode === "importSkill" ? markdown :
          ["---", "name: " + JSON.stringify(name.trim()), "description: " + JSON.stringify(description.trim()), "---", body.trim(), ""].join("\n") })}>{l.add}</button>}
      {busy && <span role="status">{l.saving}</span>}
    </div>
  </div>;
}
