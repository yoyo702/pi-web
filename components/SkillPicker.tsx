"use client";

import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Sparkles, X } from "lucide-react";
import type { SkillInfo } from "@/lib/api-types";
import { isComposingKeyEvent } from "@/lib/keyboard";

// Keep these styles with the component so a previously loaded global stylesheet
// cannot leave a newly hot-reloaded picker unstyled. Selectors stay namespaced.
const PICKER_STYLES = `
.skill-picker-trigger { flex-shrink:0; display:flex; align-items:center; justify-content:center; width:32px; height:32px; padding:0; border:0; border-radius:9px; background:none; color:var(--text-muted); cursor:pointer }
.skill-picker-trigger:hover, .skill-picker-trigger[data-active="true"] { background:var(--bg-hover); color:var(--accent) }
.skill-picker-panel { position:fixed; z-index:100; display:flex; flex-direction:column; width:min(420px, calc(100vw - 16px)); box-sizing:border-box; padding:12px; border:1px solid var(--border); border-radius:12px; background:var(--bg-panel); color:var(--text); box-shadow:0 8px 32px #0003; font-size:12px }
.skill-picker-heading { display:flex; align-items:center; justify-content:space-between; font-size:14px }
.skill-picker-heading button { display:flex; padding:4px; border:0; border-radius:4px; background:none; color:var(--text-muted); cursor:pointer }
.skill-picker-cwd { margin-top:4px; color:var(--text-dim); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex-shrink:0 }
.skill-picker-hint { margin:8px 0; color:var(--text-muted) }
.skill-picker-tabs { display:flex; gap:3px; flex-shrink:0; padding:3px; margin-bottom:8px; border:1px solid var(--border); border-radius:8px; background:var(--bg) }
.skill-picker-tabs button { display:flex; flex:1; align-items:center; justify-content:center; gap:6px; min-width:0; padding:7px 6px; border:0; border-radius:5px; background:none; color:var(--text-muted); font:inherit; cursor:pointer }
.skill-picker-tabs button:hover { background:var(--bg-hover) }
.skill-picker-tabs button[aria-selected="true"] { background:var(--bg-selected); color:var(--accent); font-weight:600 }
.skill-picker-tabs button > span:last-child { font-size:10px; opacity:.75 }
.skill-picker-search { width:100%; box-sizing:border-box; padding:8px 10px; border:1px solid var(--border); border-radius:7px; background:var(--bg); color:var(--text); font:inherit; flex-shrink:0 }
.skill-picker-list { overflow-y:auto; min-height:0; margin-top:8px; overscroll-behavior:contain }
.skill-picker-status { margin:0; padding:10px 4px; color:var(--text-muted); overflow-wrap:anywhere }
.skill-picker-status button { margin-left:6px; color:var(--accent); background:none; border:0; cursor:pointer }
.skill-picker-skill { display:flex; flex-direction:column; gap:4px; width:100%; text-align:left; padding:10px 8px; border:0; border-radius:7px; background:none; color:var(--text); font:inherit; cursor:pointer; overflow-wrap:anywhere }
.skill-picker-skill:hover, .skill-picker-skill:focus-visible, .skill-picker-skill[aria-pressed="true"] { background:var(--bg-hover) }
.skill-picker-trigger:focus-visible, .skill-picker-skill:focus-visible, .skill-picker-search:focus-visible, .skill-picker-heading button:focus-visible, .skill-picker-tabs button:focus-visible { outline:2px solid var(--accent); outline-offset:1px }
.skill-picker-name { display:flex; align-items:center; flex-wrap:wrap; gap:8px; font-weight:600 }
.skill-picker-name > span { color:var(--accent); font-size:10px; font-weight:400 }
.skill-picker-name > .skill-picker-scope { color:var(--text-muted); padding:1px 5px; border:1px solid var(--border); border-radius:4px }
.skill-picker-description { color:var(--text-muted); line-height:1.45 }
.skill-picker-path { max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--text-dim); font-size:10px }
.skill-picker-manual { color:var(--text-dim); font-size:10px }
`;

const SCOPE_TABS = [
  { scope: "all", label: "All" },
  { scope: "project", label: "Project" },
  { scope: "global", label: "Global" },
] as const;
type ScopeTab = typeof SCOPE_TABS[number]["scope"];

function skillScope(skill: SkillInfo): "project" | "global" | "path" {
  const { scope, source } = skill.sourceInfo ?? {};
  if (scope === "project" || source === "project") return "project";
  if (scope === "user" || source === "user") return "global";
  return "path";
}

export function SkillPicker({ cwd, selectedSkill, onSelect, onOpen }: {
  cwd: string;
  selectedSkill?: string;
  onSelect: (name: string) => void;
  onOpen: () => void;
}) {
  const nodeScope = useWorkspaceScope();
  const { fetch } = nodeScope;

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<ScopeTab>("all");
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [position, setPosition] = useState({ left: 8, bottom: 48, maxHeight: 400 });
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const id = useId();

  function close(restoreFocus = false) {
    setOpen(false);
    if (restoreFocus) trigger.current?.focus();
  }

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    let current = true;
    setLoading(true);
    setError(null);
    setSkills([]);
    void (async () => {
      try {
        const response = await fetch(`/api/skills?cwd=${encodeURIComponent(cwd)}`, {
          signal: controller.signal, cache: "no-store",
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Could not load skills");
        if (current) setSkills(data.skills ?? []);
      } catch (err) {
        if (current) setError(controller.signal.aborted ? "Loading skills timed out" : err instanceof Error ? err.message : "Could not load skills");
      } finally {
        clearTimeout(timeout);
        if (current) setLoading(false);
      }
    })();
    return () => { current = false; clearTimeout(timeout); controller.abort(); };
  }, [open, cwd, attempt, fetch]);

  useEffect(() => {
    if (!open) return;
    function reposition() {
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.min(420, window.innerWidth - 16);
      setPosition({ left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
        bottom: window.innerHeight - rect.top + 8, maxHeight: Math.max(120, Math.min(480, rect.top - 16)) });
    }
    function outside(event: PointerEvent) {
      if (!panel.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) setOpen(false);
    }
    reposition();
    search.current?.focus();
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [open]);

  const needle = query.trim().toLowerCase();
  const scopedSkills = skills.filter((skill) => scope === "all" || skillScope(skill) === scope);
  const matches = scopedSkills.filter((skill) => [skill.name, skill.description, skill.filePath].some((text) => text?.toLowerCase().includes(needle)));

  return <>
    <style>{PICKER_STYLES}</style>
    <button ref={trigger} type="button" className="skill-picker-trigger" aria-label="Choose skill"
      title={selectedSkill ? `Skills · ${selectedSkill}` : "Choose skill"} aria-haspopup="dialog" aria-expanded={open}
      aria-controls={open ? id : undefined} data-active={open || !!selectedSkill}
      onClick={() => { if (!open) { setQuery(""); onOpen(); } setOpen(!open); }}>
      <Sparkles size={16} strokeWidth={1.8} aria-hidden="true" />
    </button>
    {open && createPortal(<div ref={panel} id={id} role="dialog" aria-label="Skills" className="skill-picker-panel"
      style={position} onKeyDown={(event) => {
        if (isComposingKeyEvent(event)) return;
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(true); }
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          const items = [...(panel.current?.querySelectorAll<HTMLButtonElement>("button[data-skill]") ?? [])];
          if (!items.length) return;
          event.preventDefault();
          const index = items.indexOf(document.activeElement as HTMLButtonElement);
          const next = index < 0 ? (event.key === "ArrowDown" ? 0 : items.length - 1) : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
          items[next].focus();
        }
      }}>
      <div className="skill-picker-heading"><strong>Skills</strong><button type="button" aria-label="Close skills" onClick={() => close(true)}><X size={15} /></button></div>
      <div className="skill-picker-cwd" title={cwd}>{cwd}</div>
      <p className="skill-picker-hint">Choose a skill for your next message.</p>
      <div role="tablist" aria-label="Skill scope" className="skill-picker-tabs" onKeyDown={(event) => {
        if (isComposingKeyEvent(event)) return;
        const index = SCOPE_TABS.findIndex((tab) => tab.scope === scope);
        const next = event.key === "ArrowRight" ? (index + 1) % SCOPE_TABS.length
          : event.key === "ArrowLeft" ? (index + SCOPE_TABS.length - 1) % SCOPE_TABS.length
          : event.key === "Home" ? 0 : event.key === "End" ? SCOPE_TABS.length - 1 : -1;
        if (next < 0) return;
        event.preventDefault();
        event.stopPropagation();
        setScope(SCOPE_TABS[next].scope);
        panel.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
      }}>
        {SCOPE_TABS.map((tab) => <button type="button" role="tab" key={tab.scope}
          id={`${id}-${tab.scope}`} aria-selected={scope === tab.scope} aria-controls={`${id}-list`}
          tabIndex={scope === tab.scope ? 0 : -1} onClick={() => setScope(tab.scope)}>
          <span>{tab.label}</span><span aria-hidden="true">{skills.filter((skill) => tab.scope === "all" || skillScope(skill) === tab.scope).length}</span>
        </button>)}
      </div>
      <input ref={search} aria-label="Search skills" placeholder="Search skills…" value={query} onChange={(event) => setQuery(event.target.value)} className="skill-picker-search" />
      <div className="skill-picker-list" id={`${id}-list`} role="tabpanel" aria-labelledby={`${id}-${scope}`} tabIndex={0} aria-busy={loading}>
        {loading ? <p className="skill-picker-status" role="status">Loading skills…</p> : error ? <div className="skill-picker-status" role="alert">{error} <button type="button" onClick={() => setAttempt((n) => n + 1)}>Retry</button></div> : <>
          {!matches.length && <p className="skill-picker-status">{needle ? "No matching skills." : scope === "project" ? "No project skills found in this workspace." : scope === "global" ? "No global skills found." : "No skills found in this workspace."}</p>}
          {matches.map((skill) => <button type="button" key={skill.filePath} data-skill={skill.name} className="skill-picker-skill"
                aria-pressed={selectedSkill === skill.name} onClick={() => { close(); onSelect(skill.name); }}>
                <span className="skill-picker-name">{skill.name}
                  {scope === "all" && <span className="skill-picker-scope">{skillScope(skill) === "project" ? "Project" : skillScope(skill) === "global" ? "Global" : "Additional path"}</span>}
                  {selectedSkill === skill.name && <span>Selected</span>}
                </span>
                <span className="skill-picker-description">{skill.description}</span>
                <span className="skill-picker-path" title={skill.filePath}>{skill.filePath}</span>
                {skill.disableModelInvocation && <span className="skill-picker-manual">Manual invocation only</span>}
              </button>)}
        </>}
      </div>
    </div>, document.body)}
  </>;
}
