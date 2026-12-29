"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Gauge, GitFork, Lightbulb, Shield, ShieldAlert } from "lucide-react";
import { Composer, type ComposerHandle, type SendResult } from "@/components/composer/Composer";
import type { ComposerControl } from "@/components/composer/ComposerControls";
import type { ComposerCommand } from "@/lib/composer-commands";
import type { ChatDraftImage } from "@/lib/draft-store";
import type { PermissionOption } from "@/lib/chat-permissions";
import { ConfirmDialog } from "./ConfirmDialog";

export type AgentModelOption = { id: string; label: string; provider?: string; defaultReasoningEffort?: string; reasoningEfforts?: { id: string; description?: string }[]; defaultServiceTier?: string; serviceTiers?: { id: string; label: string; description?: string }[] };
/** A command as typed (`"/model"`), or one described by the agent (name without the slash). */
export type SlashCommand = string | { name: string; description?: string; argumentHint?: string; aliases?: string[] };
type Message = (text: string, images: ChatDraftImage[]) => Promise<boolean>;

export interface AgentComposerProps {
  composer: RefObject<ComposerHandle | null>;
  /** Opens the list of models each time it grows. */
  modelMenuRequest?: number;
  draftKey: string;
  cwd?: string;
  /** Whose commands these are. */
  agent: string;
  maxImageBytes: number;
  running: boolean;
  canSteer: boolean;
  slashCommands: SlashCommand[];
  permissionOptions: PermissionOption[];
  sentHistory: string[];
  modelLabel: string;
  modelValue: string;
  modelOptions: AgentModelOption[];
  /** Adds a field for typing any model ID. */
  customModel?: boolean;
  /** The permission mode can change during a turn. */
  livePermissions?: boolean;
  reasoningEffort: string;
  serviceTier: string;
  approvalPolicy: string;
  approvalLabel: string;
  /** What the running turn is doing; shortened until clicked. */
  activityLabel?: string;
  /** Shown after it, never cut off. */
  activityDetail?: ReactNode;
  noticeLabel?: string;
  contextLabel?: string;
  forkDisabled: boolean;
  onModelChange(model: string): void;
  onReasoningEffortChange(effort: string): void;
  onServiceTierChange(tier: string): void;
  onApprovalPolicyChange(policy: string): void;
  onFork?(): void;
  onSend: Message;
  onSteer(text: string, images: ChatDraftImage[]): Promise<"steered" | "queue" | "failed">;
  onQueue(message: { text: string; images: ChatDraftImage[] }): Promise<boolean>;
  onStop(): Promise<void>;
}

/** The message box of a Claude or Codex chat: the shared one with their models, permissions and settings. */
export function AgentComposer({ composer, modelMenuRequest = 0, draftKey, cwd, agent, maxImageBytes, running, canSteer, slashCommands, permissionOptions, sentHistory, modelLabel, modelValue, modelOptions, customModel, livePermissions, reasoningEffort, serviceTier, approvalPolicy, approvalLabel, activityLabel, activityDetail, noticeLabel, contextLabel, forkDisabled, onModelChange, onReasoningEffortChange, onServiceTierChange, onApprovalPolicyChange, onFork, onSend, onSteer, onQueue, onStop }: AgentComposerProps) {
  useEffect(() => { if (modelMenuRequest > 0) composer.current?.openModels(); }, [composer, modelMenuRequest]);
  const [activityOpen, setActivityOpen] = useState(false);
  // A dangerous permission waits here until it is confirmed.
  const [pending, setPending] = useState<PermissionOption | null>(null);
  // "Quote" and "Edit" of a message in the conversation.
  useEffect(() => {
    const receive = (event: Event) => {
      const detail = (event as CustomEvent<{ key: string; text: string; replace?: boolean }>).detail;
      if (detail?.key !== draftKey) return;
      const quote = `> ${detail.text.replaceAll("\n", "\n> ")}\n`;
      composer.current?.setText((current) => detail.replace ? detail.text : current ? `${current}\n\n${quote}` : quote);
    };
    window.addEventListener("codex-draft-insert", receive);
    return () => window.removeEventListener("codex-draft-insert", receive);
  }, [composer, draftKey]);

  const commands = useMemo(() => slashCommands.map((command): ComposerCommand => typeof command === "string" ? { name: command.slice(1), group: agent }
    : { name: command.name, description: command.description || undefined, hint: command.argumentHint || undefined, aliases: command.aliases, group: agent }), [agent, slashCommands]);
  const queue = useCallback((text: string, images: ChatDraftImage[]): Promise<SendResult> => onQueue({ text, images }), [onQueue]);
  // A turn that can take no more leaves the message for the next one.
  const steer = useCallback(async (text: string, images: ChatDraftImage[]): Promise<SendResult> => { const result = await onSteer(text, images); return result === "queue" ? queue(text, images) : result !== "failed"; }, [onSteer, queue]);
  const images = useMemo(() => ({ max: 5, bytes: maxImageBytes, whileRunning: true }), [maxImageBytes]);

  const chosen = modelOptions.find((option) => option.id === modelValue), permission = permissionOptions.find((option) => option.value === approvalPolicy);
  const controls: ComposerControl[] = [
    ...(chosen?.reasoningEfforts?.length ? [{ kind: "choice" as const, id: "reasoning", icon: <Lightbulb size={13} aria-hidden="true" />, name: "Change reasoning level", short: "Reasoning", label: reasoningEffort || "default", title: `Change reasoning level: ${reasoningEffort || "default"}`, value: reasoningEffort, disabled: running,
      options: chosen.reasoningEfforts.map((option) => ({ key: option.id, label: option.id, detail: option.description })), onPick: onReasoningEffortChange }] : []),
    ...(chosen?.serviceTiers?.length ? [{ kind: "choice" as const, id: "tier", icon: <Gauge size={13} aria-hidden="true" />, name: "Service tier", short: "Service tier", label: chosen.serviceTiers.find((option) => option.id === serviceTier)?.label ?? "Standard", value: serviceTier, disabled: running,
      options: [{ key: "", label: "Standard" }, ...chosen.serviceTiers.map((option) => ({ key: option.id, label: option.label, detail: option.description }))], onPick: onServiceTierChange }] : []),
    { kind: "choice", id: "permissions", icon: permission?.danger ? <ShieldAlert size={13} aria-hidden="true" /> : <Shield size={13} aria-hidden="true" />, name: "Permissions", short: "Permissions", label: approvalLabel, title: `Permissions: ${approvalLabel}`, alert: !!permission?.danger, value: approvalPolicy, disabled: running && !livePermissions,
      note: livePermissions ? undefined : "Applies to the next message.", options: permissionOptions.map((option) => ({ key: option.value, label: option.label, detail: option.detail })),
      onPick: (value) => { const option = permissionOptions.find((item) => item.value === value); if (option?.danger) setPending(option); else onApprovalPolicyChange(value); } },
    ...(onFork ? [{ kind: "action" as const, id: "fork", icon: <GitFork size={13} aria-hidden="true" />, name: "Fork from current conversation", label: "Fork", title: "Continue a copy of this conversation in a new tab", disabled: forkDisabled, onClick: onFork }] : []),
  ];

  return <div className="composer-frame">
    <Composer ref={composer} draftKey={draftKey} cwd={cwd} running={running} history={sentHistory} commands={commands} images={images} queueCommands controls={controls} status={contextLabel}
      model={{ label: modelLabel, value: modelValue, models: modelOptions.map((option) => ({ key: option.id, label: option.label, group: option.provider })), none: "Continue with current/default", onPick: onModelChange,
        custom: customModel ? { value: modelOptions.some((option) => option.id === modelValue && option.label !== option.id) ? "" : modelValue, placeholder: "Model ID, e.g. claude-opus-5", pattern: "[A-Za-z0-9._:\\/\\-]+(\\[[A-Za-z0-9]+\\])?" } : undefined }}
      onSend={onSend} onSteer={canSteer ? steer : undefined} onQueue={queue} onStop={() => void onStop()}
      above={<>
        {activityLabel && <button type="button" className="codex-aui-activity" aria-expanded={activityOpen} title={activityOpen ? "Collapse" : activityLabel} onClick={() => { if (!window.getSelection()?.toString()) setActivityOpen((open) => !open); }}><span className="codex-aui-activity-pulse" /><span className="codex-aui-activity-text">{activityLabel}</span>{activityDetail && <span className="codex-aui-activity-detail">· {activityDetail}</span>}</button>}
        {noticeLabel && <div className="composer-banner" role="status"><span>{noticeLabel}</span></div>}
      </>} />
    {pending && createPortal(<ConfirmDialog title={`Switch to ${pending.label}?`} description={pending.danger ?? ""} confirmLabel="Switch anyway" destructive onCancel={() => setPending(null)} onConfirm={() => { onApprovalPolicyChange(pending.value); setPending(null); }} />, document.body)}
  </div>;
}
