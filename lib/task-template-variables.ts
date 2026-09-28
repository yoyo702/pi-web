import { projectLabel } from "./project-workspaces";
import type { RecentFile } from "./recent-files";

/** Variables a task template's name and first message can use, filled in when it runs. */
export const TASK_TEMPLATE_VARIABLES = {
  project: "Project folder name",
  cwd: "Project folder path",
  branch: "Current Git branch",
  file: "Most recently opened file in the project, relative to it",
  date: "Today's date (YYYY-MM-DD)",
} as const;
export type TaskTemplateVariable = keyof typeof TASK_TEMPLATE_VARIABLES;
export type TaskTemplateValues = Partial<Record<TaskTemplateVariable, string | null>>;

const PATTERN = /\{\{\s*([a-z]+)\s*\}\}/g;
const isVariable = (name: string): name is TaskTemplateVariable => Object.hasOwn(TASK_TEMPLATE_VARIABLES, name);

/** The known variables used in `texts`, once each. Unknown `{{names}}` stay as written. */
export function usedTemplateVariables(...texts: (string | null | undefined)[]): TaskTemplateVariable[] {
  const used = new Set<TaskTemplateVariable>();
  for (const text of texts) for (const [, name] of (text ?? "").matchAll(PATTERN)) if (isVariable(name)) used.add(name);
  return [...used];
}

/** Replaces known variables; `missing` lists those used without a value, in which case the text is not usable. */
export function expandTemplateVariables(text: string, values: TaskTemplateValues): { text: string; missing: TaskTemplateVariable[] } {
  const missing = new Set<TaskTemplateVariable>();
  const expanded = text.replace(PATTERN, (match, name: string) => {
    if (!isVariable(name)) return match;
    const value = values[name];
    if (value == null || value === "") { missing.add(name); return match; }
    return value;
  });
  return { text: expanded, missing: [...missing] };
}

/** The newest file opened under `cwd`, relative to it. */
export function recentFileIn(files: RecentFile[], cwd: string): string | null {
  const root = cwd.replace(/\/+$/, "");
  const file = files.find((candidate) => candidate.path.startsWith(`${root}/`));
  return file ? file.path.slice(root.length + 1) : null;
}

/** Local date as YYYY-MM-DD. */
export function localDate(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/** Values that need no request; `branch` comes from the Git overview. */
export function localTemplateValues(cwd: string, recentFiles: RecentFile[], now = new Date()): TaskTemplateValues {
  return { project: projectLabel(cwd), cwd, file: recentFileIn(recentFiles, cwd), date: localDate(now) };
}

/** Why a template cannot run in a project, or null. */
export function missingValuesMessage(missing: TaskTemplateVariable[], cwd: string): string | null {
  if (!missing.length) return null;
  const reasons: Record<TaskTemplateVariable, string> = {
    project: "no project name", cwd: "no project folder", branch: "not on a Git branch",
    file: "no file opened in this project yet", date: "no date",
  };
  return `Cannot fill ${missing.map((name) => `{{${name}}}`).join(", ")} in ${projectLabel(cwd)}: ${missing.map((name) => reasons[name]).join("; ")}`;
}
