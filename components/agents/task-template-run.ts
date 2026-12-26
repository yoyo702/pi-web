"use client";

import { workspaceService, standalone } from "@/lib/workspace-scope";
import type { TerminalSession } from "@/lib/agents/terminal";
import type { GitOverviewEntry } from "@/lib/git-overview-summary";
import { parseRecentFiles, RECENT_FILES_STORAGE_KEY, type RecentFile } from "@/lib/recent-files";
import { expandTemplateVariables, localTemplateValues, missingValuesMessage, usedTemplateVariables } from "@/lib/task-template-variables";
import type { TaskTemplate } from "./TaskTemplateDialog";

export type TemplateRunResult = { cwd: string; terminal: TerminalSession; title: string } | { cwd: string; error: string };

export const taskTemplateRunFor = workspaceService(scope => {
  const { fetch, workspaceStorage } = scope;
  /** Each folder's branch (null when detached or not a repository); null when Git status could not be read. */
  async function branches(cwds: string[]): Promise<Map<string, string | null> | null> {
    try {
      const response = await fetch("/api/git/overview", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cwds }) });
      if (!response.ok) return null;
      const data = await response.json() as { repositories?: GitOverviewEntry[] };
      return new Map((data.repositories ?? []).map((entry) => [entry.cwd, entry.branch]));
    } catch {
      return null;
    }
  }

  /**
   * Starts `template` in each folder, one after another, with its variables
   * filled in per folder. A folder missing a value is skipped with an error.
   */
  async function runTaskTemplate(template: TaskTemplate, cwds: string[]): Promise<TemplateRunResult[]> {
    const used = usedTemplateVariables(template.name, template.initialPrompt);
    let recentFiles: RecentFile[] = [];
    if (used.includes("file")) {
      try { recentFiles = parseRecentFiles(workspaceStorage.getItem(RECENT_FILES_STORAGE_KEY)); } catch { /* storage can be unavailable */ }
    }
    const branchOf = used.includes("branch") ? await branches(cwds) : new Map<string, string | null>();
    if (!branchOf) return cwds.map((cwd) => ({ cwd, error: "Could not read the Git branch for {{branch}}" }));
    const results: TemplateRunResult[] = [];
    for (const cwd of cwds) {
      const values = { ...localTemplateValues(cwd, recentFiles), branch: branchOf.get(cwd) ?? null };
      const title = expandTemplateVariables(template.name, values);
      const prompt = template.initialPrompt ? expandTemplateVariables(template.initialPrompt, values) : null;
      const missing = missingValuesMessage([...new Set([...title.missing, ...(prompt?.missing ?? [])])], cwd);
      if (missing) { results.push({ cwd, error: missing }); continue; }
      try {
        const response = await fetch("/api/terminals", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ provider: template.provider, cwd, permissionMode: template.permissionMode, launchMode: "new", noAltScreen: template.provider === "codex", model: template.model ?? undefined, initialPrompt: prompt?.text || undefined, webSearch: template.webSearch, title: title.text }),
        });
        const data = await response.json() as { terminal?: TerminalSession; error?: string };
        if (!response.ok || !data.terminal) throw new Error(data.error || "Unable to start template");
        results.push({ cwd, terminal: data.terminal, title: title.text });
      } catch (cause) {
        results.push({ cwd, error: cause instanceof Error ? cause.message : "Unable to start template" });
      }
    }
    return results;
  }

  return { runTaskTemplate };
});

export const { runTaskTemplate } = taskTemplateRunFor(standalone);
