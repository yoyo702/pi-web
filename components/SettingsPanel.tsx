"use client";

import { useEffect, useState } from "react";
import { Box, CircleHelp, FileText, MonitorSmartphone, Moon, Puzzle, Settings, Sparkles, Sun, Volume2, VolumeX, Wifi, X } from "lucide-react";
import { useAudio } from "@/hooks/useAudio";
import { MobileAccessDialog } from "./MobileAccessDialog";
import { ModelsConfig } from "./ModelsConfig";
import { PluginsConfig } from "./PluginsConfig";
import { ProductStatusGuide } from "./ProductStatus";
import { ServerMemoryDiagnostics } from "./ServerMemoryDiagnostics";
import { SignedInDevices } from "./SignedInDevices";
import { SkillsConfig } from "./SkillsConfig";
import { CustomInstructions } from "./CustomInstructions";

type SettingsSection = "general" | "access" | "devices" | "models" | "instructions" | "skills" | "plugins" | "status";

interface Props {
  isDark: boolean;
  cwd: string | null;
  sessionId: string | null;
  onClose: () => void;
  onToggleTheme: () => void;
  onModelsChanged?: () => void;
  onPluginsReloaded?: () => void;
}

const sections: Array<{ id: SettingsSection; label: string; projectRequired?: boolean; icon: typeof Settings }> = [
  { id: "general", label: "Appearance", icon: Settings },
  { id: "access", label: "Remote access", icon: Wifi },
  { id: "devices", label: "Devices", icon: MonitorSmartphone },
  { id: "models", label: "Models", icon: Box },
  { id: "instructions", label: "Custom instructions", icon: FileText },
  { id: "skills", label: "Skills", projectRequired: true, icon: Sparkles },
  { id: "plugins", label: "Plugins", projectRequired: true, icon: Puzzle },
  { id: "status", label: "Status & indicators", icon: CircleHelp },
];

const UNSAVED_MODELS_WARNING = "You have unsaved changes to Models. Discard them?";

export function SettingsPanel({ isDark, cwd, sessionId, onClose, onToggleTheme, onModelsChanged, onPluginsReloaded }: Props) {
  const [section, setSection] = useState<SettingsSection>("general");
  const [modelsDirty, setModelsDirty] = useState(false);
  const [instructionsDirty, setInstructionsDirty] = useState(false);
  const [instructionsSaving, setInstructionsSaving] = useState(false);
  const { soundEnabled, onSoundToggle } = useAudio();

  const confirmDiscardChanges = () => {
    if (instructionsSaving) return false;
    if (section === "models" && modelsDirty) return window.confirm(UNSAVED_MODELS_WARNING);
    if (section === "instructions" && instructionsDirty) return window.confirm("You have unsaved custom instructions. Discard them?");
    return true;
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape" && confirmDiscardChanges()) onClose(); };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onClose, section, modelsDirty, instructionsDirty, instructionsSaving]);

  const closeChild = () => setSection("general");
  const embedded = section === "access" || section === "models" || section === "skills" || section === "plugins";

  const requestClose = () => { if (confirmDiscardChanges()) onClose(); };
  const requestSection = (id: SettingsSection) => { if (id !== section && confirmDiscardChanges()) setSection(id); };

  return <div className="settings-backdrop" role="dialog" aria-modal="true" aria-label="Settings" onMouseDown={(event) => { if (event.target === event.currentTarget && confirmDiscardChanges()) onClose(); }}>
    <section className={`settings-panel${section === "instructions" ? " is-instructions" : ""}`}>
      <header className="settings-header"><Settings size={16} /><strong>Settings</strong><button type="button" aria-label="Close settings" disabled={instructionsSaving} onClick={requestClose}><X size={15} /></button></header>
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Settings sections">
          {sections.map(({ id, label, projectRequired, icon: Icon }) => <button key={id} type="button" className={section === id ? "is-active" : ""} disabled={instructionsSaving || (projectRequired && !cwd)} title={projectRequired && !cwd ? `Open a project to configure ${label.toLowerCase()}` : label} onClick={() => requestSection(id)}><Icon size={14} /><span>{label}</span></button>)}
        </nav>
        <main className={`settings-content${embedded || section === "instructions" ? " is-embedded" : ""}`}>
          {section === "general" && <>
            <div className="settings-title"><h2>Appearance</h2><p>Changes apply immediately across TianForge.</p></div>
            <section className="settings-section"><h3>Theme</h3><button type="button" className="settings-action-row" onClick={onToggleTheme}>{isDark ? <Moon size={16} /> : <Sun size={16} />}<span><strong>Color theme</strong><small>{isDark ? "Dark" : "Light"}</small></span><span className="settings-value">Switch to {isDark ? "light" : "dark"}</span></button></section>
            <section className="settings-section"><h3>Notifications</h3><button type="button" className="settings-action-row" onClick={onSoundToggle}>{soundEnabled ? <Volume2 size={16} /> : <VolumeX size={16} />}<span><strong>Completion sound</strong><small>Play a tone when an agent finishes</small></span><span className="settings-value">{soundEnabled ? "On" : "Off"}</span></button></section>
          </>}
          {section === "access" && <MobileAccessDialog embedded onClose={closeChild} />}
          {section === "devices" && <SignedInDevices />}
          {section === "models" && <ModelsConfig embedded onClose={() => { onModelsChanged?.(); closeChild(); }} onDirtyChange={setModelsDirty} />}
          {section === "instructions" && <CustomInstructions cwd={cwd} sessionId={sessionId} onDirtyChange={setInstructionsDirty} onSavingChange={setInstructionsSaving} />}
          {section === "skills" && cwd && <SkillsConfig embedded cwd={cwd} onClose={closeChild} />}
          {section === "plugins" && cwd && <PluginsConfig embedded cwd={cwd} sessionId={sessionId} onClose={closeChild} onReloaded={onPluginsReloaded} />}
          {section === "status" && <>
            <div className="settings-title"><h2>Status & indicators</h2><p>One shared vocabulary is used across projects, tabs, files, sessions, agents, and connections.</p></div>
            <ProductStatusGuide />
            <ServerMemoryDiagnostics />
            <p className="settings-hint">Color is supplemental: indicators also expose a label or tooltip. A project can show source-control and runtime states at the same time.</p>
          </>}
        </main>
      </div>
    </section>
  </div>;
}
