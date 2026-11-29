import type { TaskTemplate } from "@/components/agents/TaskTemplateDialog";

export type ScheduleTiming = { kind: "once"; at: string; timeZone: string } | { kind: "interval"; minutes: number; timeZone: string } | { kind: "daily" | "weekly"; time: string; timeZone: string; weekday?: number };
export interface TaskSchedule {
  id: string;
  version: number;
  name: string;
  templateId: string;
  cwd: string;
  task: Pick<TaskTemplate, "name" | "provider" | "permissionMode" | "model" | "initialPrompt" | "webSearch">;
  timing: ScheduleTiming;
  enabled: boolean;
  nextRunAt: string | null;
  file: string | null;
  timeoutMinutes: number;
  createdAt: string;
  updatedAt: string;
  manualRun?: { id: string; at: string };
}
export interface ScheduledRun {
  id: string;
  jobId: string;
  status: "starting" | "running" | "completed" | "failed" | "skipped" | "interrupted" | "timed_out" | "stopped" | "cancelled";
  scheduledAt: string;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  error?: string;
  terminalId?: string;
  terminalAvailable?: boolean;
  exitCode?: number;
}
export interface TaskSchedulesSnapshot { jobs: TaskSchedule[]; runs: ScheduledRun[]; revision: number; scheduler: { running: boolean; available: boolean; disabled: boolean } }
export function scheduleTime(at: string, timeZone: string) {
  try { return new Date(at).toLocaleString(undefined, { timeZone, year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" }); } catch { return at; }
}
export function scheduleLabel(timing: ScheduleTiming) {
  if (timing.kind === "once") return "One time";
  if (timing.kind === "interval") return `Every ${timing.minutes} minutes`;
  return `${timing.kind === "weekly" ? ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][timing.weekday ?? 0] : "Daily"} at ${timing.time} · ${timing.timeZone}`;
}
