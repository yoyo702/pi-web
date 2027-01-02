# 产品文档索引

每项功能单独维护文档，先介绍用途和操作入口，再展开实现、限制与验证方法。产品行为变化时同步更新对应文档及本索引。

[Hub 手机与多机计划及验收进度](./hub-roadmap.md)

[Bot 第三轮 TODO 与历次验收](./bots-roadmap.md) · [Kettu 行为复核与保留差异](./bots-kettu-review.md) · [早期对照记录](./bots-audit.md)

| 功能 | 入口 | 文档 |
| --- | --- | --- |
| 日常开发工作台 | 布局、Git 审查、成果版本、终端输出、Hub 工作流和用量 | [工作台](./workbench.md) |
| 任务 | Pi 主聊天对齐草稿、作者/评审 Agent 出方案与用例，用户在侧栏确认；Pi 输入框上方卡片，右侧“任务”标签查看历史与文档 | [任务](./development-tasks.md) |
| Bot：跨项目派活的常驻对话 | 项目栏 Bots、Settings → Bots，Bot 对话输入框上方的卡片 | [Bot](./bots.md) |
| 自定义指令 | Settings → Custom instructions | [自定义指令](./custom-instructions.md) |
| Pi 思考强度切换 | 输入框思考选择器，运行中可修改并用于后续模型请求 | [思考强度切换](./reasoning-controls.md) |
| Pi 自有子 agent | 委派工具、Sub-agents 任务详情/步骤、已关闭卡片恢复 | [子 agent](./subagents.md) |
| 项目列表跨设备同步 | 项目栏、手机项目切换器 | [项目列表跨设备同步](./project-sync.md) |
| Pi 会话分组 | Pi Sessions 分组视图、组内新建、会话行分组按钮 | [会话分组](./session-groups.md) |
| Pi 上下文压缩与恢复 | 统一占用与压缩阈值、模型通道/窗口、触发原因、断点续传及持久诊断 | [上下文恢复](./context-recovery.md) |
| 多项目工作区 | 左侧项目栏 | [多项目工作区](../prd/multi-project-workspaces.md) |
| Agents 工作区 | 左侧 Agents、中央标签 | [Agents 工作区](../prd/agent-workspace.md) |
| 文件管理 | Workspace Explorer | [Workspace Explorer](../prd/workspace-explorer.md) |
| Git Review | 右侧 Git 面板 | [Git Review](../prd/git-review.md) |
| Hub：一个地址管理多台机器 | `pi-web hub`，跨机器底部栏、手机项目面板；机器端 Settings → Remote access | [Hub](./hub.md) |
| 中继：在任何网络打开 Hub，中继读不到内容 | `tianforge relay run`；Hub devices & pairing → Relay | [中继](./relay.md) |
| 安全局域网访问 | HTTPS 服务、登录页 | [安全局域网访问](../prd/secure-lan-access.md) |
| 会话可靠性（含结束状态同步） | Pi / Codex / Terminal 会话 | [Session 可靠性](../prd/session-reliability.md) |
| 手机恢复连接与历史同步 | Pi 会话重连、返回前台、恢复网络 | [会话同步](./session-sync.md) |
| 可阅读与复制的会话提示 | Pi 会话 Notices（5 秒关闭、交互暂停）、Request failed、加载/压缩错误 | [会话提示](./chat-notices.md) |
| 待回复提醒与最新内容恢复 | Pi 确认问题、跨工作区定位、后台结束后恢复最新回复 | [待回复提醒](./reply-reminders.md) |
| 服务端内存与慢连接保护 | 实时事件限流、分级回收与 GC 后准入、常驻内存提示及手动回收（含 Claude/Codex 事件预算） | [服务端内存](./server-memory.md) |
| 响应式布局 | 桌面与移动端工作区 | [响应式布局](../prd/responsive-workspace.md) |

现有主要功能继续使用 `docs/prd/` 的独立文档，不复制维护相同内容。新增功能在本目录维护；其他功能的 PRD 与规划见 [PRD 索引](../prd/index.md)。
