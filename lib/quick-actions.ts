import { SETTINGS_SECTIONS, type SettingsSection } from "./settings-sections";

export type QuickActionId = "new-pi" | "new-codex" | "new-claude" | "new-terminal" | "git-review" | "activity" | "toggle-theme" | `settings:${SettingsSection}`;
export interface QuickAction {
  id: QuickActionId;
  label: string;
  description: string;
  keywords: string;
  projectRequired?: boolean;
  kind: "command" | "setting";
}

const ACTIONS: QuickAction[] = [
  { id: "new-pi", label: "New Pi conversation", description: "Start a conversation in this project", keywords: "new chat session 新建 对话 会话", projectRequired: true, kind: "command" },
  { id: "new-codex", label: "New Codex chat", description: "Open an empty Codex chat", keywords: "new conversation 新建 对话 会话", projectRequired: true, kind: "command" },
  { id: "new-claude", label: "New Claude chat", description: "Open an empty Claude chat", keywords: "new conversation 新建 对话 会话", projectRequired: true, kind: "command" },
  { id: "new-terminal", label: "New terminal", description: "Choose terminal launch options", keywords: "shell bash launch 终端 命令行 新建", projectRequired: true, kind: "command" },
  { id: "git-review", label: "Open Git Review", description: "Review this project's changes and history", keywords: "diff changes commit git 审阅 修改 差异 提交", projectRequired: true, kind: "command" },
  { id: "activity", label: "Workspace activity", description: "Running agents and recent results", keywords: "agents tasks notifications 工作区 活动 任务 通知", kind: "command" },
  { id: "toggle-theme", label: "Toggle color theme", description: "Switch between light and dark", keywords: "appearance 主题 外观 明亮 深色", kind: "command" },
  ...SETTINGS_SECTIONS.map((section): QuickAction => ({
    id: `settings:${section.id}`, label: section.label, description: section.description,
    keywords: `settings preferences 设置 ${section.keywords}`,
    projectRequired: "projectRequired" in section && section.projectRequired, kind: "setting",
  })),
];

/** All words must match. Project commands are omitted when no workspace is open. */
export function findQuickActions(query: string, hasProject: boolean): QuickAction[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const defaults: QuickActionId[] = ["new-pi", "new-terminal", "settings:general"];
  return ACTIONS.filter((action) => {
    if (action.projectRequired && !hasProject) return false;
    if (!words.length) return defaults.includes(action.id);
    const text = `${action.label} ${action.description} ${action.keywords}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}
