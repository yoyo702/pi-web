"use client";

import { useState } from "react";
import type { ModelListEntry } from "@/lib/model-display";
import {
  DEV_TASK_ROLES, DEV_TASK_ROLE_LABELS, DEV_TASK_THINKING_LEVELS, devTaskFlowNodes, devTaskRoleChipText, devTaskRoleHint, devTaskSameModelWarning,
  type DevTaskRole, type DevTaskRoleModel, type DevTaskRoles as Roles, type DevTaskThinkingLevel, type DraftRecord, type TaskV2Record,
} from "@/lib/dev-tasks-types";
import styles from "./DevTaskCard.module.css";

const FOLLOW = "";
const keyOf = (provider: string, model: string) => `${provider}\n${model}`;

interface Props {
  record: DraftRecord | TaskV2Record;
  models: ModelListEntry[];
  thinkingLevels: Record<string, string[]>;
  /** The chat's current model, or null when unknown. */
  mainModel: DevTaskRoleModel | null;
  onSave(roles: Roles): Promise<string | null>;
  onSetDefault(roles: Roles): Promise<string | null>;
}

/** The task's flow: every stage in order, where it is now, and the model that does each stage (editable in place). */
export function DevTaskFlow({ record, models, thinkingLevels, mainModel, onSave, onSetDefault }: Props) {
  const [editing, setEditing] = useState<DevTaskRole | null>(null);
  const [value, setValue] = useState<DevTaskRoleModel | null>(null);
  const [modelsOpen, setModelsOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const nodes = devTaskFlowNodes(record);
  const roles = record.roles;
  const nameOf = (role: DevTaskRoleModel) => models.find((item) => item.provider === role.provider && item.id === role.model)?.name || role.model;
  const mainName = mainModel ? nameOf(mainModel) : null;
  const customized = DEV_TASK_ROLES.filter((role) => roles[role]).length;
  const warning = devTaskSameModelWarning(editing ? { ...roles, [editing]: value } : roles, mainModel);
  const levelsFor = (provider: string, model: string): DevTaskThinkingLevel[] => {
    const supported = thinkingLevels[`${provider}:${model}`];
    const levels = supported ? DEV_TASK_THINKING_LEVELS.filter((level) => supported.includes(level)) : [];
    return levels.length ? levels : [...DEV_TASK_THINKING_LEVELS];
  };
  const run = async (action: (roles: Roles) => Promise<string | null>, success: string, close: boolean) => {
    if (!editing) return;
    setBusy(true);
    setMessage(null);
    try {
      const error = await action({ ...roles, [editing]: value });
      setMessage({ text: error ?? success, error: Boolean(error) });
      if (!error && close) setEditing(null);
    } finally { setBusy(false); }
  };
  const known = value && models.some((item) => item.provider === value.provider && item.id === value.model);

  return <div className={styles.flow}>
    <div className={styles.flowHead}>
      <ol className={styles.flowStrip} aria-label="Workflow">
        {nodes.map((node) => <li key={node.id} data-state={node.state} data-node={node.id} aria-current={node.state === "now" ? "step" : undefined}>{node.label}</li>)}
      </ol>
      <span className={styles.flowModels}>
        <button type="button" className={styles.link} aria-expanded={modelsOpen} onClick={() => setModelsOpen((open) => !open)}>Models by stage</button>
        <span className={styles.dim} data-testid="flow-models-summary">{customized ? `${customized} ${customized === 1 ? "stage" : "stages"} customized` : mainName ? `All stages use the main chat model (${mainName})` : "All stages use the main chat model"}</span>
      </span>
    </div>
    {modelsOpen && <ul className={styles.flowList} aria-label="Models by stage">
      {nodes.filter((node) => node.role).map((node) => {
        const role = node.role;
        const current = role ? roles[role] ?? null : null;
        const hint = role ? devTaskRoleHint(role) : null;
        return <li key={node.id} data-state={node.state} data-node={node.id} aria-current={node.state === "now" ? "step" : undefined}>
          <span className={styles.flowLabel}>{node.label}</span>
          <button type="button" className={styles.flowModel} data-role={role} aria-expanded={editing === role}
            title={!current && hint ? `Use main chat settings. ${hint} (never selected automatically)` : `Click to edit ${DEV_TASK_ROLE_LABELS[role!]} model`}
            onClick={() => { setMessage(null); if (editing === role) return setEditing(null); setEditing(role); setValue(current); }}>
            {devTaskRoleChipText(current, mainName, nameOf)}
          </button>
        </li>;
      })}
    </ul>}
    {editing && <div className={styles.roleEditor} role="group" aria-label="Role models">
      <div className={styles.roleRow}>
        <span>{DEV_TASK_ROLE_LABELS[editing]}</span>
        <select aria-label={`${DEV_TASK_ROLE_LABELS[editing]} model`} value={value ? keyOf(value.provider, value.model) : FOLLOW} disabled={busy} onChange={(event) => {
          if (event.target.value === FOLLOW) return setValue(null);
          const [provider, model] = event.target.value.split("\n");
          const levels = levelsFor(provider, model);
          const thinkingLevel = value && levels.includes(value.thinkingLevel) ? value.thinkingLevel : levels.includes("medium") ? "medium" : levels[levels.length - 1];
          setValue({ provider, model, thinkingLevel });
        }}>
          <option value={FOLLOW}>Use main chat{devTaskRoleHint(editing) ? ` (${devTaskRoleHint(editing)})` : ""}</option>
          {value && !known && <option value={keyOf(value.provider, value.model)}>{value.provider}/{value.model}</option>}
          {models.map((item) => <option key={keyOf(item.provider, item.id)} value={keyOf(item.provider, item.id)}>{item.name || item.id} · {item.provider}</option>)}
        </select>
        <select aria-label={`${DEV_TASK_ROLE_LABELS[editing]} reasoning effort`} value={value?.thinkingLevel ?? ""} disabled={busy || !value} onChange={(event) => value && setValue({ ...value, thinkingLevel: event.target.value as DevTaskThinkingLevel })}>
          {!value && <option value="">—</option>}
          {value && levelsFor(value.provider, value.model).map((level) => <option key={level} value={level}>{level}</option>)}
        </select>
      </div>
      <div className={styles.roleActions}>
        <button type="button" className={styles.primary} disabled={busy} onClick={() => void run(onSave, "Saved", true)}>Save</button>
        <button type="button" disabled={busy} onClick={() => void run(onSetDefault, "Saved as project defaults", false)}>Set as project defaults</button>
        <button type="button" disabled={busy} onClick={() => { setEditing(null); setMessage(null); }}>Cancel</button>
      </div>
    </div>}
    {warning && <p className={styles.warning} role="note">{warning}</p>}
    {message && <p className={message.error ? styles.error : styles.saved} role="status">{message.text}</p>}
  </div>;
}
