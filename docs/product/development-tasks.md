# 开发任务

开发任务采用聊天优先的流程：在聊天中用 Skill 讨论需求，AI 整理目标、范围、任务和验收标准，用户明确确认后才生成本地任务。确认后生成的卡片直接显示在聊天输入框上方，展示状态、开发步骤进度、当前步骤、下一步和验收计数。右上角 **任务** 是全部记录与文档的总览，不提供独立的新建表单。

## 使用

1. 首次使用时，在任务面板点击 **在聊天中规划**，启用当前项目的 `development-tasks` Skill，并把规划提示放入当前聊天输入框。已有输入被保留，不自动发送，也不创建任务卡片。
2. 在聊天中描述需求。AI 查阅相关代码，整理方案，在聊天里和用户讨论。此时不生成任务目录、需求文档或实施计划。
3. 用户明确确认，例如“按这个生成任务”后，AI 用本地工具保存确认的目标与验收条件，生成任务卡片。不要求用户填写目标、范围或验收表单。任务创建本身不额外授予实施、提交或发布权限。
4. 在聊天输入框上方直接看任务进度，展开步骤与验收明细；点 **查看记录** 打开对应任务的文档和编辑面板。右上角 **任务** 可查看全部历史记录。
5. 点击 **继续处理** 或 **整理总结**，优先向当前聊天放入接续提示。只有选择其他工具时才打开新会话，均由用户发送。当前会话可以关联任务；新会话获得真实 ID 后关联。
6. 完结总结默认保存在本地，需要长期维护的结论再整理到正式项目文档，不自动将过程记录加入 Git 或执行提交。

## Skill 与项目内存储

启用流程只写入本地 Skill、便携工具和 Git 忽略规则，不建立任务；打开面板或 GET 接口不会初始化任何文件。

```text
<当前工作目录>/
├─ .agents/skills/development-tasks/SKILL.md   # Pi / Codex 项目 Skill
├─ .claude/skills/development-tasks/SKILL.md   # Claude 项目 Skill
├─ dev-notes/
│  ├─ SKILL.md                              # 当前聊天可显式读取
│  ├─ task.cjs                              # 无第三方依赖的 Node 工具
│  └─ <日期-名称-短ID>/                      # 用户确认后才生成
│     ├─ task.json
│     ├─ requirements.md
│     ├─ research.md
│     ├─ progress.md
│     └─ summary.md
└─ .gitignore
```

以上三个本地工作流目录加入当前目录的 `.gitignore`；现有忽略内容、换行风格和文件权限保留。已经被 Git 跟踪的记录或同名 Skill 不会被静默改成不跟踪，初始化会拒绝并说明原因。不执行 `git rm`、stage 或 commit。既有自定义 Skill/工具不被覆盖；没有被用户修改的应用生成文件可以更新到当前版本。

Pi 会在空闲时重新发现项目 Skill，可通过 `/skill:development-tasks` 使用。其他工具也可以发现对应原生目录；已经打开的聊天可以先通过“在聊天中规划”的提示显式读取 `dev-notes/SKILL.md`，不需要中断当前运行时。应用不修改全局指令或模型权限。

文件属于当前打开的 cwd，不同项目及不同 worktree 保存各自记录。普通 JSON / Markdown 可以在应用之外直接查看。复制整个工作目录会带上记录，通过 Git clone 不会。

## 确认后生成任务

AI 根据聊天中确认的方案准备一份临时 JSON 文件，包含 `title`、`goal`（目标、范围及任务拆分）、`acceptance` 数组及 `steps` 开发步骤字符串数组，可附带实际已知的 `sessions`。然后执行：

```bash
node dev-notes/task.cjs create --file dev-notes/.confirmed-plan.json --confirmed
```

没有 `--confirmed`、目标或有效验收项时不会创建任务。该标记表达调用者已取得确认的意图，用户确认仍由 Skill 的聊天流程负责。工具返回真实 ID 和文件版本；面板从项目文件中读取，不从助手声称“已创建”来推测。

## 状态与协作

Pi、Claude、Codex 聊天均显示内嵌卡片。会话引用的引擎和实际 ID 匹配时标记“当前聊天”；没有会话关联的进行中任务标记“项目任务”，不冒充当前聊天的任务。其他聊天关联的任务留在总览。新聊天接续时保留实际任务 ID。当前视图看到的无关联任务完成后仍保留，便于查看结果。

开发步骤有待进行、进行中、已完成三种状态，单独显示完成数量与进度条。旧记录没有开发步骤时显示现有状态、下一步与验收计数，不凭空推算开发百分比。新增或更名步骤回到待进行；所有步骤与验收都完成后才能标记整个任务完成。

任务状态为待开始、开发中、受阻、待验收、已完成。验收进度统计有证据的已通过项，不按耗时、代码步骤、助手措辞或进程退出推测。所有验收项通过前不能标记完成；新建或修改验收项文字会取消该项旧勾选，已完成任务重新出现未通过项时返回待验收。

Agent 运行状态来自现有工作区 SSE，与任务验收独立。尚未关联或未拿到状态时明确展示。运行结束后仍需要验证和总结。

网页与 `task.cjs` 共用内容版本、项目写锁和原子替换。CLI 支持 `create`、`show`、`update`、`check`、`read`、`write`。元数据和每份文档有独立版本；冲突要求重新读取并合并，不覆盖新结果。读文件处理短读取，写入保留现有权限，记录和目录拒绝符号链接。

当前可见聊天的卡片每五秒、恢复焦点/网络时校准文件。隐藏聊天不读取任务；打开总览时卡片暂停读取，由总览更新。页面隐藏时不发起新的读取。列表和文档读取各自保持一个在途请求，五秒刷新不会取消尚未完成的慢请求；读取仍有十秒截止。关闭或切换任务会取消相关读取。

编辑冲突保留草稿和错误。文档支持 **读取最新版本（保留草稿）** 及磁盘版本核对；下一步冲突可核对最新内容后重试。未保存内容在关闭或切换时提示，保存期间禁止关闭和切换。

每项目最多 200 个任务，每任务最多 100 个验收项、30 个会话引用，每文件最多 128 KiB。损坏任务显示警告并保留原文件。写锁恢复有独立排他保护，防止两个进程同时回收废弃锁；如果进程恰在锁恢复期间崩溃并留下 `.write-reclaim.lock`，应确认其记录的 PID 已退出后移除该恢复锁，再重试。

## 实现与验证

- `components/DevelopmentTaskCards.tsx` / `.module.css`：输入框上方的任务卡片、步骤进度、下一步和明细。
- `components/DevelopmentTasks.tsx` / `.module.css`：面板、当前聊天规划入口、任务卡片和文档。
- `components/AppShell.tsx`：保留当前草稿的插入、其他工具接续及实际会话关联。
- `lib/development-tasks.ts`：类型、进度、规划与接续提示。
- `app/api/development-tasks/route.ts`：已授权项目的读取、启用 Skill、确认后创建及版本化写入。
- `server/development-tasks.cjs`：项目存储、Skill 安装、便携 CLI、忽略规则及共享锁。
- `public/skills/development-tasks/SKILL.md`：聊天讨论、明确确认、生成任务、接续与总结流程。

```bash
node --require ./server/test-env.cjs --test lib/development-tasks.test.mjs lib/development-tasks-api.test.mjs lib/resource-config-fingerprint.test.mjs
node_modules/.bin/playwright test e2e/development-tasks.spec.ts --project=chromium --project=mobile-chromium
node_modules/.bin/tsc --noEmit
npm run lint
```

测试使用临时项目、配置目录与模拟聊天接口，不调用真实模型。覆盖确认前不建卡、CLI 确认后落盘、原生 Skill 文件、当前草稿保留、跨工具接续、慢网读取、并发恢复锁、版本冲突、文件边界及桌面/手机布局。
