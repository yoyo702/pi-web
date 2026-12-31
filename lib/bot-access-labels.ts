import { formatMessage, type UiMessages } from "@/lib/ui-messages";

export function noteConfirmation(title: string, confirmLabel: string, name: string, scope?: string, destructive = false) {
  const body = scope ? [name, scope].join(" · ") : name;
  return { title, body, message: title + "\n" + body, confirmLabel, destructive };
}

// A translation can change a tool's name and hint but never its id or grouping.
const toolGroups = {
  tasks: ["bot_delegate", "bot_start_work", "bot_work", "bot_send_work", "bot_stop_work", "bot_deliver_work"],
  projects: ["bot_sessions", "bot_setup_project", "bot_services"],
  automation: ["bot_schedule", "bot_memory", "bot_notes"],
} as const;

export function botAccessLabels(l: UiMessages["access"]) {
  return {
    ...l,
    groups: (Object.keys(toolGroups) as (keyof typeof toolGroups)[]).map(group => ({
      title: l.toolGroups[group],
      tools: toolGroups[group].map(id => [id, l.tools[id].label, l.tools[id].hint] as const),
    })),
    confirmStopWork: (title: string) => formatMessage(l.confirmStopWork, { title }),
    retryWork: (title: string) => formatMessage(l.retryWork, { title }),
    authFailure: (engine: string, machine: string) => formatMessage(l.authFailure, { engine, machine }),
    mergeInto: (task: string, target: string) => formatMessage(l.mergeInto, { task, target }),
    removeSkill: (name: string) => formatMessage(l.removeSkill, { name }),
    confirmRemoval: (name: string) => formatMessage(l.confirmRemoval, { name }),
    hubHint: (handle: string) => formatMessage(l.hubHint, { handle }),
    share: (id: string) => formatMessage(l.share, { id }),
  };
}
