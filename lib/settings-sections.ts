/** Shared destinations for Settings navigation and the quick switcher. */
export const SETTINGS_SECTIONS = [
  { id: "general", label: "Appearance", description: "Theme and conversation display", keywords: "theme light dark display 外观 主题" },
  { id: "notifications", label: "Notifications", description: "System notifications and completion sound", keywords: "push alerts mute quiet sound 通知 推送 声音 免打扰 静音" },
  { id: "access", label: "Remote access", description: "LAN, Tailscale and mobile access", keywords: "network wifi qr phone 远程 网络 手机 二维码" },
  { id: "network", label: "Network diagnostics", description: "Network speed, session timings and slow requests", keywords: "network performance diagnostics speed latency 测速 网络 性能 诊断" },
  { id: "devices", label: "Devices", description: "Manage signed-in browsers", keywords: "login sign out browser 设备 登录 浏览器" },
  { id: "models", label: "Models", description: "Providers, API keys and model configuration", keywords: "provider api key oauth 模型 服务商 密钥" },
  { id: "bots", label: "Bots", description: "Standing assistants that hand work out to your projects", keywords: "bot assistant agent memory projects 机器人 管家 派活 记忆" },
  { id: "instructions", label: "Custom instructions", description: "Global and project instructions", keywords: "agents claude codex prompt rules 指令 规则 提示词" },
  { id: "skills", label: "Skills", description: "Browse and configure project skills", keywords: "skill 技能", projectRequired: true },
  { id: "plugins", label: "Plugins", description: "Manage project packages and extensions", keywords: "plugin extension package 插件 扩展", projectRequired: true },
  { id: "status", label: "Status & indicators", description: "Status guide and server memory diagnostics", keywords: "memory diagnostics health 状态 内存 诊断" },
] as const;

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number]["id"];
