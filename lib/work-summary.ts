import type { CodexConversationItem } from "@/lib/agents/codex-conversation";

export type Step = { name: string; paths?: string[]; durationMs?: number };
export function step(name: string, input?: Record<string, unknown>): Step {
  const path = input?.path ?? input?.file_path ?? input?.filePath;
  return { name, paths: typeof path === "string" ? [path] : [] };
}

export function finishedStep(item: CodexConversationItem): Step | null {
  if (item.kind === "reasoning") return { name: "thinking" };
  if (!("done" in item) || !item.done) return null;
  if (item.kind === "command" && item.exitCode === 0 && (!item.status || item.status === "completed")) return { name: "bash", ...(item.durationMs != null && item.durationMs > 0 && { durationMs: item.durationMs }) };
  if (item.kind === "fileChange" && !item.isError) return { name: "edit", paths: item.files };
  if (item.kind === "toolCall" && !item.isError && !/^(agent|task|askuserquestion)$/i.test(item.toolName)) return step(item.toolName, item.input);
  return null;
}

export function workSummary(steps: Step[]) {
  const reads = new Set<string>(), edits = new Set<string>();
  let searches = 0, commands = 0, other = 0;
  for (const { name, paths } of steps) {
    if (paths?.length && /^(read|read_file)$/i.test(name)) paths.forEach(path => reads.add(path));
    else if (paths?.length && /^(edit|write|multiedit|notebookedit|apply_patch)$/i.test(name)) paths.forEach(path => edits.add(path));
    else if (/^(grep|glob|find|search|websearch)$/i.test(name)) searches++;
    else if (/^(bash|shell|exec_command)$/i.test(name)) commands++;
    else if (name !== "thinking") other++;
  }
  const count = (n: number, unit: string) => n + " " + unit + (n === 1 ? "" : "s");
  return [reads.size && "Read " + count(reads.size, "file"), searches && searches + (searches === 1 ? " search" : " searches"),
    edits.size && "Edited " + count(edits.size, "file"), commands && count(commands, "command"), other && count(other, "tool call")]
    .filter(Boolean).join(" · ") || "Reasoning";
}
