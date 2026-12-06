// Which dev_task_* tools a chat sees. The flow's 21 tools cost about 15 KB of definitions per request,
// so a chat that never uses development tasks only gets the three entry tools; the rest become active
// once the chat owns an open draft or task (dev-tasks-extension.ts syncs them, rpc-manager keeps them
// out of the default extension tool set).
export const DEV_TASK_ENTRY_TOOLS = ["dev_task_draft_start", "dev_task_status", "dev_task_guide"] as const;

/** A dev_task_* tool that is only active while the chat owns an open draft or task. */
export const isGatedDevTaskTool = (name: string) => name.startsWith("dev_task_") && !(DEV_TASK_ENTRY_TOOLS as readonly string[]).includes(name);

/**
 * The active tool names for a chat: gated tools in or out. Returns `active` unchanged when the chat's
 * extension tools are off (its tool preset is "none": the entry tools are not active either).
 */
export function syncedDevTaskTools(active: string[], allNames: string[], open: boolean): string[] {
  if (!active.includes("dev_task_status")) return active;
  const base = active.filter((name) => !isGatedDevTaskTool(name));
  return open ? [...base, ...allNames.filter(isGatedDevTaskTool)] : base;
}
