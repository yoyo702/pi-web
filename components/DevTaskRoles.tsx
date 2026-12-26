"use client";

import { useState } from "react";
import type { ModelListEntry } from "@/lib/model-display";
import { DEV_TASK_ROLES, DEV_TASK_ROLE_LABELS, DEV_TASK_THINKING_LEVELS, devTaskRoleHint, devTaskSameModelWarning, type DevTaskRole, type DevTaskRoleModel, type DevTaskRoles as Roles, type DevTaskThinkingLevel } from "@/lib/dev-tasks-types";
import styles from "./DevTaskCard.module.css";

const FOLLOW = "";
const keyOf = (provider: string, model: string) => `${provider}\n${model}`;

interface Props {
  roles: Roles;
  /** Draft roles can be edited; task roles are read-only in phase 1 (no API changes them). */
  editable: boolean;
  models: ModelListEntry[];
  thinkingLevels: Record<string, string[]>;
  /** The chat's current model, or null when unknown (then only explicit roles are compared). */
  mainModel: DevTaskRoleModel | null;
  onSave(roles: Roles): Promise<string | null>;
  onSetDefault(roles: Roles): Promise<string | null>;
}

export function DevTaskRoles({ roles, editable, models, thinkingLevels, mainModel, onSave, onSetDefault }: Props) {
  const [editing, setEditing] = useState<Roles | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const shown = editing ?? roles;
  const warning = devTaskSameModelWarning(shown, mainModel);
  const nameOf = (role: DevTaskRoleModel) => models.find((item) => item.provider === role.provider && item.id === role.model)?.name || role.model;
  const levelsFor = (provider: string, model: string): DevTaskThinkingLevel[] => {
    const supported = thinkingLevels[`${provider}:${model}`];
    const levels = supported ? DEV_TASK_THINKING_LEVELS.filter((level) => supported.includes(level)) : [];
    return levels.length ? levels : [...DEV_TASK_THINKING_LEVELS];
  };

  const run = async (action: (value: Roles) => Promise<string | null>, value: Roles, success: string, close: boolean) => {
    setBusy(true);
    setMessage(null);
    try {
      const error = await action(value);
      setMessage({ text: error ?? success, error: Boolean(error) });
      if (!error && close) setEditing(null);
    } finally { setBusy(false); }
  };
  const change = (role: DevTaskRole, next: DevTaskRoleModel | null) => setEditing((current) => ({ ...(current ?? roles), [role]: next }));

  if (!editing) {
    const chips = DEV_TASK_ROLES.map((role) => {
      const value = roles[role];
      // Older records may lack a role (finalReviewer): it follows the main chat.
      const hint = devTaskRoleHint(role);
      return <span key={role} className={styles.roleChip} data-role={role} title={!value && hint ? `Use main chat settings. ${hint} (never selected automatically)` : undefined}>
        <b>{DEV_TASK_ROLE_LABELS[role]}</b> {value ? `${nameOf(value)} · ${value.thinkingLevel}` : "Use main chat"}
      </span>;
    });
    return <div className={styles.roles}>
      {editable
        ? <button type="button" className={styles.roleSummary} aria-expanded={false} title="Edit role models" onClick={() => { setMessage(null); setEditing({ ...roles }); }}>{chips}</button>
        : <div className={styles.roleSummary} title="Role settings are read-only after confirmation">{chips}</div>}
      {warning && <p className={styles.warning} role="note">{warning}</p>}
      {message && <p className={message.error ? styles.error : styles.saved} role="status">{message.text}</p>}
    </div>;
  }

  return <div className={styles.roles}>
    <div className={styles.roleEditor} role="group" aria-label="Role models">
      {DEV_TASK_ROLES.map((role) => {
        const value = shown[role];
        const known = value && models.some((item) => item.provider === value.provider && item.id === value.model);
        return <div key={role} className={styles.roleRow}>
          <span>{DEV_TASK_ROLE_LABELS[role]}</span>
          <select aria-label={`${DEV_TASK_ROLE_LABELS[role]} model`} value={value ? keyOf(value.provider, value.model) : FOLLOW} disabled={busy} onChange={(event) => {
            if (event.target.value === FOLLOW) return change(role, null);
            const [provider, model] = event.target.value.split("\n");
            const levels = levelsFor(provider, model);
            const thinkingLevel = value && levels.includes(value.thinkingLevel) ? value.thinkingLevel : levels.includes("medium") ? "medium" : levels[levels.length - 1];
            change(role, { provider, model, thinkingLevel });
          }}>
            <option value={FOLLOW}>Use main chat{devTaskRoleHint(role) ? ` (${devTaskRoleHint(role)})` : ""}</option>
            {value && !known && <option value={keyOf(value.provider, value.model)}>{value.provider}/{value.model}</option>}
            {models.map((item) => <option key={keyOf(item.provider, item.id)} value={keyOf(item.provider, item.id)}>{item.name || item.id} · {item.provider}</option>)}
          </select>
          <select aria-label={`${DEV_TASK_ROLE_LABELS[role]} reasoning effort`} value={value?.thinkingLevel ?? ""} disabled={busy || !value} onChange={(event) => value && change(role, { ...value, thinkingLevel: event.target.value as DevTaskThinkingLevel })}>
            {!value && <option value="">—</option>}
            {value && levelsFor(value.provider, value.model).map((level) => <option key={level} value={level}>{level}</option>)}
          </select>
        </div>;
      })}
    </div>
    {warning && <p className={styles.warning} role="note">{warning}</p>}
    {message && <p className={message.error ? styles.error : styles.saved} role="status">{message.text}</p>}
    <div className={styles.roleActions}>
      <button type="button" className={styles.primary} disabled={busy} onClick={() => void run(onSave, editing, "Saved", true)}>Save</button>
      <button type="button" disabled={busy} onClick={() => void run(onSetDefault, editing, "Saved as project defaults", false)}>Set as project defaults</button>
      <button type="button" disabled={busy} onClick={() => { setEditing(null); setMessage(null); }}>Cancel</button>
    </div>
  </div>;
}
