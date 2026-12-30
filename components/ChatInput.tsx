"use client";

import { forwardRef, memo, useCallback, useImperativeHandle, useMemo, useRef } from "react";
import { GitFork, Lightbulb, Minimize2, Undo2, Wrench } from "lucide-react";
import type { AttachedImage, BuiltinSlashCommandResult, CompactResultInfo, QueuedMessages, SlashCommandInfo } from "@/hooks/useAgentSession";
import { Composer, type ComposerHandle, type ComposerModel, type SendResult } from "@/components/composer/Composer";
import type { ComposerControl } from "@/components/composer/ComposerControls";
import type { ComposerCommand } from "@/lib/composer-commands";
import type { ChatDraftImage } from "@/lib/draft-store";
import { MAX_ATTACHED_IMAGE_BYTES, MAX_ATTACHED_IMAGES } from "@/lib/image-attachments";
import { formatContextWindow, modelAccessLabel, modelConnectionLabel, type ModelListEntry } from "@/lib/model-display";
import { useUiLanguage } from "@/hooks/useUiLanguage";
import { SkillPicker } from "./SkillPicker";

type ToolPreset = "none" | "default" | "full";
type ThinkingLevel = "auto" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

interface Props {
  onSend: (message: string, images?: AttachedImage[]) => Promise<boolean | undefined>;
  onAbort: () => void;
  onForkCurrent?: () => void;
  isForking?: boolean;
  onSteer?: (message: string, images?: AttachedImage[]) => Promise<string | null>;
  onFollowUp?: (message: string, images?: AttachedImage[]) => Promise<string | null>;
  onPromptWithStreamingBehavior?: (message: string, behavior: "steer" | "followUp", images?: AttachedImage[]) => Promise<string | null>;
  isStreaming: boolean;
  model?: { provider: string; modelId: string } | null;
  isAutoModelSelection?: boolean;
  modelNames?: Record<string, string>;
  modelList?: ModelListEntry[];
  modelError?: string | null;
  onModelChange?: (provider: string, modelId: string) => void;
  onCompact?: () => void;
  onAbortCompaction?: () => void;
  isCompacting?: boolean;
  compactResult?: CompactResultInfo | null;
  toolPreset?: ToolPreset;
  onToolPresetChange?: (preset: ToolPreset) => void;
  thinkingLevel?: ThinkingLevel;
  onThinkingLevelChange?: (level: ThinkingLevel) => void;
  availableThinkingLevels?: string[] | null;
  thinkingLevelMap?: Record<string, string | null> | null;
  retryInfo?: { attempt: number; maxAttempts: number; errorMessage?: string } | null;
  queuedMessages?: QueuedMessages | null;
  inputHistory?: string[];
  onRecallQueue?: () => void;
  slashCommands?: SlashCommandInfo[];
  slashCommandsLoading?: boolean;
  onLoadSlashCommands?: () => Promise<SlashCommandInfo[]> | SlashCommandInfo[];
  onBuiltinCommand?: (message: string) => Promise<BuiltinSlashCommandResult>;
  onAudioUnlock?: () => void;
  draftKey?: string;
  cwd?: string | null;
}

export interface ChatInputHandle {
  insertText: (text: string) => void;
  insertIfEmpty: (text: string) => void;
  prependText: (text: string) => void;
  addImages: (files: File[]) => void;
}

const TOOLS: { value: ToolPreset; label: string; detail: string }[] = [
  { value: "none", label: "off", detail: "No tools, read-only" }, { value: "default", label: "default", detail: "4 built-in tools" }, { value: "full", label: "full", detail: "All built-in tools" },
];
const THINKING: Record<ThinkingLevel, string> = {
  auto: "Use pi default", off: "Reasoning off", minimal: "Minimal reasoning", low: "Low reasoning", medium: "Medium reasoning", high: "High reasoning", xhigh: "Extra-high reasoning", max: "Max reasoning",
};
const BUILTIN: ComposerCommand[] = [
  { name: "compact", description: "Compress context, optionally with instructions" },
  { name: "reload", description: "Reload extensions, skills, prompts, and tools" },
  { name: "name", description: "Set the session display name" },
  { name: "session", description: "Show session message, token, and cost stats" },
  { name: "copy", description: "Copy the last assistant message" },
].map((command) => ({ ...command, group: "Built-in" }));
const SOURCES = { extension: "Extensions", prompt: "Prompts", skill: "Skills" } as const;
const IMAGES = { max: MAX_ATTACHED_IMAGES, bytes: MAX_ATTACHED_IMAGE_BYTES, whileRunning: false };

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const tokens = (count: number) => count >= 1_000_000 ? `${(count / 1_000_000).toFixed(1)}M` : count >= 1_000 ? `${Math.round(count / 1_000)}k` : count.toLocaleString();
const attached = (images: ChatDraftImage[]): AttachedImage[] | undefined => images.length ? images.map((image) => ({ ...image, previewUrl: `data:${image.mimeType};base64,${image.data}` })) : undefined;
/** `!command` runs in the shell; `!!` keeps its output from the model. */
const shellNote = (value: string, images: number) => {
  const text = value.trimStart();
  return images || !text.startsWith("!") ? null : text.startsWith("!!") ? { text: "Shell · output stays local", quiet: true } : { text: "Shell · output sent to model" };
};

export function ModelErrorBanner({ error }: { error?: string | null }) {
  return error ? <div className="composer-banner is-error" role="alert"><strong>Model error</strong><span>{error}</span></div> : null;
}

/** The message box of a Pi chat: the shared one with Pi's models, reasoning, tools and commands. */
export const ChatInput = memo(forwardRef<ChatInputHandle, Props>(function ChatInput({
  onSend, onAbort, onSteer, onFollowUp, onPromptWithStreamingBehavior, isStreaming, model, isAutoModelSelection, modelNames, modelList, modelError, onModelChange,
  onForkCurrent, isForking, onCompact, onAbortCompaction, isCompacting, compactResult, toolPreset = "default", onToolPresetChange,
  thinkingLevel = "auto", onThinkingLevelChange, availableThinkingLevels, thinkingLevelMap, retryInfo, queuedMessages, inputHistory = [], onRecallQueue,
  slashCommands, slashCommandsLoading, onLoadSlashCommands, onBuiltinCommand, onAudioUnlock, draftKey, cwd,
}, ref) {
  const { chat } = useUiLanguage().messages;
  const composer = useRef<ComposerHandle>(null);
  useImperativeHandle(ref, () => ({
    insertText: (text) => composer.current?.insertText(text),
    insertIfEmpty: (text) => composer.current?.insertIfEmpty(text),
    prependText: (text) => composer.current?.prependText(text),
    addImages: (files) => composer.current?.addFiles(files),
  }));

  const send = useCallback(async (text: string, images: ChatDraftImage[]): Promise<SendResult> => await onSend(text, attached(images)) !== false, [onSend]);
  const during = (behavior: "steer" | "followUp", plain?: (message: string) => Promise<string | null>) => plain && (async (text: string): Promise<SendResult> =>
    await (text.startsWith("/") && onPromptWithStreamingBehavior ? onPromptWithStreamingBehavior(text, behavior) : plain(text)) ?? true);
  const command = useCallback(async (text: string) => {
    const result = await onBuiltinCommand!(text);
    return !result.handled ? false : result.error ? "failed" : "done";
  }, [onBuiltinCommand]);
  const commands = useMemo(() => [...(isStreaming ? [] : BUILTIN), ...(slashCommands ?? []).map(({ name, description, source }) => ({ name, description, group: SOURCES[source] }))], [isStreaming, slashCommands]);
  const applySkill = (name: string) => composer.current?.setText((current) => `/skill:${name} ${current.replace(/^\s*\/skill:[^\s]+[ \t]*/, "")}`, true);

  const options = (modelList?.length ? [...modelList] : Object.entries(modelNames ?? {}).map(([id, name]): ModelListEntry => ({ id, name, provider: model?.provider ?? "unknown" })))
    .sort((a, b) => byName.compare(a.name || a.id, b.name || b.id) || byName.compare(a.provider, b.provider));
  // Providers in the order of their first model, each with all of its own.
  const providers = [...new Set(options.map((option) => option.provider))], sorted = providers.flatMap((provider) => options.filter((option) => option.provider === provider));
  const chosen = sorted.find((option) => option.provider === model?.provider && option.id === model?.modelId), listed = !!modelList?.length;
  const shownModel: ComposerModel | null = onModelChange && (sorted.length || model || modelError) ? {
    label: chosen?.name ?? model?.modelId ?? (sorted.length ? "Select model" : "No models"),
    ...(chosen && listed && { detail: `${modelAccessLabel(chosen.access)} · ${formatContextWindow(chosen.contextWindow)}`, shortDetail: `${chosen.access === "account" ? "Account" : modelAccessLabel(chosen.access)} · ${formatContextWindow(chosen.contextWindow)}` }),
    title: chosen ? modelConnectionLabel(chosen) : sorted.length ? "Change model" : "No available models",
    value: model ? `${model.provider}\n${model.modelId}` : null,
    models: sorted.map((option) => ({ key: `${option.provider}\n${option.id}`, label: option.name, detail: modelConnectionLabel(option), group: option.provider })),
    note: sorted.length ? undefined : "No available models",
    disabled: isStreaming,
    onPick(key) {
      const [provider, modelId] = key.split("\n");
      if (provider !== model?.provider || modelId !== model.modelId || isAutoModelSelection) onModelChange(provider, modelId);
    },
  } : null;

  // A provider can name its levels differently.
  const levelName = (level: ThinkingLevel) => level === "auto" ? level : thinkingLevelMap?.[level] ?? level;
  const controls: ComposerControl[] = [
    ...(onThinkingLevelChange ? [{ kind: "choice" as const, id: "reasoning", icon: <Lightbulb size={13} aria-hidden="true" />, name: "Change reasoning level", short: "Reasoning", label: levelName(thinkingLevel), title: `Change reasoning level: ${levelName(thinkingLevel)}${isStreaming ? " (next model request)" : ""}`,
      value: thinkingLevel, note: isStreaming ? "Changes apply to the next model request. The current request continues with its existing setting." : undefined,
      options: (Object.keys(THINKING) as ThinkingLevel[]).filter((level) => level === "auto" || !availableThinkingLevels || availableThinkingLevels.includes(level)).map((level) => ({ key: level, label: levelName(level), detail: `${THINKING[level]}${levelName(level) === level ? "" : ` (${level})`}` })),
      onPick: (level: string) => onThinkingLevelChange(level as ThinkingLevel) }] : []),
    ...(onToolPresetChange ? [{ kind: "choice" as const, id: "tools", icon: <Wrench size={13} aria-hidden="true" />, name: "Change tool preset", short: "Tools", label: TOOLS.find((item) => item.value === toolPreset)?.label ?? toolPreset, title: `Change tool preset: ${TOOLS.find((item) => item.value === toolPreset)?.label ?? toolPreset}`,
      value: toolPreset, disabled: isStreaming, options: TOOLS.map(({ value, label, detail }) => ({ key: value, label, detail })), onPick: (preset: string) => onToolPresetChange(preset as ToolPreset) }] : []),
    ...(onForkCurrent ? [{ kind: "action" as const, id: "fork", icon: <GitFork size={13} aria-hidden="true" />, name: "Fork from current conversation", label: isForking ? "Forking…" : "Fork", title: "Create a new branch including the latest reply", disabled: isStreaming || isCompacting || isForking, onClick: onForkCurrent }] : []),
    ...(onCompact ? [{ kind: "action" as const, id: "compact", icon: <Minimize2 size={13} aria-hidden="true" />, name: "Compact context", label: "Compact", disabled: isStreaming || isCompacting, onClick: onCompact }] : []),
  ];

  const steering = queuedMessages?.steering ?? [], followUp = queuedMessages?.followUp ?? [], queued = steering.length + followUp.length;
  const saved = compactResult ? Math.max(0, compactResult.tokensBefore - compactResult.estimatedTokensAfter) : 0;
  return <div className="composer-frame is-pi">
    <Composer ref={composer} draftKey={draftKey} cwd={cwd} running={isStreaming} history={inputHistory} images={IMAGES}
      commands={commands} commandsLoading={slashCommandsLoading} loadCommands={onLoadSlashCommands} onCommand={onBuiltinCommand && command}
      model={shownModel} controls={controls} noteFor={shellNote}
      onSend={send} onSteer={during("steer", onSteer)} onQueue={during("followUp", onFollowUp)} onStop={onAbort} onGesture={onAudioUnlock}
      stopOther={isCompacting && onAbortCompaction ? { label: chat.stopCompaction, onStop: onAbortCompaction } : undefined}
      tools={cwd ? (value, close) => <SkillPicker key={cwd} cwd={cwd} selectedSkill={value.trimStart().match(/^\/skill:([^\s]+)/)?.[1]} onSelect={applySkill} onOpen={() => { close(); onAudioUnlock?.(); }} /> : undefined}
      above={<>
        <ModelErrorBanner error={modelError} />
        {queued > 0 && <div className="composer-queue">
          <header><span>Queued · {queued}</span>{onRecallQueue && <button type="button" onClick={onRecallQueue} title="Remove all queued messages and put them back into the input box for editing"><Undo2 size={13} aria-hidden="true" />Recall to input</button>}</header>
          {steering.length > 0 && <p>Steer waits for the current tool call to finish. Use Stop to interrupt a stuck tool.</p>}
          {[...steering.map((text) => ["steer", text]), ...followUp.map((text) => ["follow-up", text])].map(([kind, text], index) => <div key={index} title={text}><small data-kind={kind}>{kind}</small><span>{text}</span></div>)}
        </div>}
        {retryInfo && <div className="composer-banner is-warning"><span>Retrying ({retryInfo.attempt}/{retryInfo.maxAttempts})…{retryInfo.errorMessage && ` — ${retryInfo.errorMessage}`}</span></div>}
        {compactResult && <div className="composer-banner is-good"><span>{compactResult.reason && compactResult.reason !== "manual" ? `${compactResult.reason[0].toUpperCase()}${compactResult.reason.slice(1)} compacted` : "Compacted"} {tokens(compactResult.tokensBefore)} {"->"} {tokens(compactResult.estimatedTokensAfter)} tokens ({tokens(saved)} saved)</span></div>}
      </>} />
  </div>;
}));
