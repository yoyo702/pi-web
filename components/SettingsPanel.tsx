"use client";

import { setUiLanguage, useUiLanguage } from "@/hooks/useUiLanguage";
import { DisplayOptions } from "@/components/ConversationDisplay";

import { HubSounds } from "@/components/hub/HubSounds";
import { PushNotificationsToggle } from "@/components/PushNotificationsToggle";
import { HubNotificationMachines } from "@/hooks/useHubNotifications";
import { useContext, useEffect, useRef, useState } from "react";
import { NetworkDiagnostics } from "./NetworkDiagnostics";
import { Activity, Languages, Bell, Bot, Box, CircleHelp, FileText, MonitorSmartphone, Moon, Puzzle, Settings, Sparkles, Sun, Volume2, VolumeX, Wifi, X } from "lucide-react";
import { useAudio } from "@/hooks/useAudio";
import { MobileAccessDialog } from "./MobileAccessDialog";
import { ModelsConfig } from "./ModelsConfig";
import { PluginsConfig } from "./PluginsConfig";
import { ProductStatusGuide } from "./ProductStatus";
import { ServerMemoryDiagnostics } from "./ServerMemoryDiagnostics";
import { SignedInDevices } from "./SignedInDevices";
import { SkillsConfig } from "./SkillsConfig";
import { BotSettings } from "./bots/BotSettings";
import { CustomInstructions } from "./CustomInstructions";
import { SETTINGS_SECTIONS, type SettingsSection } from "@/lib/settings-sections";
import { confirmAction } from "@/lib/confirm-action";

interface Props {
  initialSection?: SettingsSection;
  isDark: boolean;
  cwd: string | null;
  sessionId: string | null;
  onClose: () => void;
  onToggleTheme: () => void;
  onModelsChanged?: () => void;
  onPluginsReloaded?: () => void;
}

const sectionIcons = { general: Settings, notifications: Bell, access: Wifi, network: Activity, devices: MonitorSmartphone, models: Box, bots: Bot, instructions: FileText, skills: Sparkles, plugins: Puzzle, status: CircleHelp };
const sections = SETTINGS_SECTIONS.map((section) => ({ ...section, projectRequired: "projectRequired" in section && section.projectRequired, icon: sectionIcons[section.id] }));

function BotLanguageSetting() {
  const { preference, language, languages, messages: { chat: labels } } = useUiLanguage();
  return <label className="settings-action-row" lang={language}>
    <Languages size={16} /><span><strong>{labels.language}</strong></span>
    <select value={preference} onChange={event => setUiLanguage(event.target.value)} style={{ maxWidth: "44vw", background: "var(--bg)", color: "var(--text)", border: "1px solid var(--border)", padding: 6, borderRadius: 6 }}>
      <option value="auto">{labels.auto}</option>
      <option value="browser">{labels.browser}</option>
      {languages.map(([value, name]) => <option key={value} value={value}>{name}</option>)}
    </select>
  </label>;
}

const UNSAVED_MODELS_WARNING = "You have unsaved changes to Models. Discard them?";

export function SettingsPanel({ initialSection = "general", isDark, cwd, sessionId, onClose, onToggleTheme, onModelsChanged, onPluginsReloaded }: Props) {
  const machines = useContext(HubNotificationMachines);
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const [modelsDirty, setModelsDirty] = useState(false);
  const [instructionsDirty, setInstructionsDirty] = useState(false);
  const [instructionsSaving, setInstructionsSaving] = useState(false);
  const { soundEnabled, onSoundToggle } = useAudio();

  const instructionsSavingRef = useRef(instructionsSaving);
  instructionsSavingRef.current = instructionsSaving;
  // Runs `proceed` unless the user keeps unsaved changes. Synchronous when there is nothing to
  // discard: only a real dialog may defer it (phone overlays react to the exact tick of a tap).
  const whenDiscardable = (proceed: () => void) => {
    if (instructionsSaving) return;
    const warning = section === "models" && modelsDirty ? UNSAVED_MODELS_WARNING
      : section === "instructions" && instructionsDirty ? "You have unsaved custom instructions. Discard them?" : null;
    if (warning === null) { proceed(); return; }
    void confirmAction(warning).then((ok) => { if (ok && !instructionsSavingRef.current) proceed(); });
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") whenDiscardable(onClose); };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onClose, section, modelsDirty, instructionsDirty, instructionsSaving]);

  const closeChild = () => setSection("general");
  const embedded = section === "access" || section === "models" || section === "skills" || section === "plugins";

  const requestClose = () => whenDiscardable(onClose);
  const requestSection = (id: SettingsSection) => { if (id !== section) whenDiscardable(() => setSection(id)); };

  return <div className="settings-backdrop" role="dialog" aria-modal="true" aria-label="Settings" data-unsaved={modelsDirty || undefined} onMouseDown={(event) => { if (event.target === event.currentTarget) whenDiscardable(onClose); }}>
    <section className={`settings-panel${section === "instructions" ? " is-instructions" : ""}`}>
      <header className="settings-header"><Settings size={16} /><strong>Settings</strong><button type="button" aria-label="Close settings" disabled={instructionsSaving} onClick={requestClose}><X size={15} /></button></header>
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Settings sections">
          {sections.map(({ id, label, projectRequired, icon: Icon }) => <button key={id} type="button" className={section === id ? "is-active" : ""} disabled={instructionsSaving || (projectRequired && !cwd)} title={projectRequired && !cwd ? `Open a project to configure ${label.toLowerCase()}` : label} onClick={() => requestSection(id)}><Icon size={14} /><span>{label}</span></button>)}
        </nav>
        <main className={`settings-content${embedded || section === "instructions" ? " is-embedded" : ""}`}>
          {section === "general" && <>
            <div className="settings-title"><h2>Appearance</h2><p>Changes apply immediately across TianForge.</p></div>
            <section className="settings-section"><h3>Conversation display</h3><DisplayOptions /><BotLanguageSetting /></section>
            <section className="settings-section"><h3>Theme</h3><button type="button" className="settings-action-row" onClick={onToggleTheme}>{isDark ? <Moon size={16} /> : <Sun size={16} />}<span><strong>Color theme</strong><small>{isDark ? "Dark" : "Light"}</small></span><span className="settings-value">Switch to {isDark ? "light" : "dark"}</span></button></section>
          </>}
          {section === "notifications" && <>
            <div className="settings-title"><h2>Notifications</h2><p>{machines ? "For this browser across all Hub machines." : "For this browser on this server."}</p></div>
            <PushNotificationsToggle hub={!!machines} machines={machines ?? []} />
            {machines ? <HubSounds /> : <section className="settings-section"><h3>In-page sound</h3><button type="button" className="settings-action-row" onClick={onSoundToggle}>{soundEnabled ? <Volume2 size={16} /> : <VolumeX size={16} />}<span><strong>Completion sound</strong><small>Play a tone when an agent finishes</small></span><span className="settings-value">{soundEnabled ? "On" : "Off"}</span></button></section>}
          </>}
          {section === "access" && <MobileAccessDialog embedded onClose={closeChild} />}
          {section === "network" && <NetworkDiagnostics sessionId={sessionId} />}
          {section === "devices" && <SignedInDevices />}
          {section === "models" && <ModelsConfig embedded onClose={() => { onModelsChanged?.(); closeChild(); }} onDirtyChange={setModelsDirty} />}
          {section === "bots" && <BotSettings onLeave={onClose} />}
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
