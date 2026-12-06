# 开发任务

开发任务由 Pi 聊天作为主 Agent 驱动：在聊天中逐个问题对齐需求并记录草稿，作者 Agent 写出方案与测试用例，评审 Agent 评审方案和用例，最后由用户在侧栏确认，生成正式任务。Pi 输入框上方的卡片就是任务面板；历史任务和文档在右侧面板的“开发任务”标签中查看。设计见 `docs/superpowers/specs/2026-12-03-pi-task-orchestration-design.md`，本文描述第一期已实现的行为。

## 流程

1. **开始规划**：在“开发任务”标签点击 **在聊天中规划**。应用安装本地 Skill 与工具（见下文），把规划提示放到当前 Pi 输入框开头；已有输入保留，不自动发送，也不创建草稿。
2. **对齐（草稿）**：主 Agent 调用 `dev_task_draft_start` 在 `dev-tasks/drafts/<草稿 ID>/` 建立草稿，每次只问一个问题，能从代码中查到的先自己查，已定决策、待定问题、术语与非目标随时写入 `draft.md`。草稿记录主聊天（Pi 会话 ID）与四个角色的模型，不算任务。对齐阶段不显示卡片。
3. **方案（作者 Agent）**：主 Agent 用 `dev_task_run_role` 派作者 Agent 写 `plan.json`：规模（小型 = 恰好 1 个子 Spec，完整 = 多个）、每个子 Spec 的位置、目标、范围、验收项、步骤、Files、Interfaces、约束、审查重点、门类及理由、依赖、测试用例（前提 / 操作 / 结果、类型、测试文件，覆盖每条验收项），以及共享文件冲突表与需要更新的正式文档。核心层校验格式、依赖环与无依赖的同文件写入。
4. **方案与用例评审（评审 Agent）**：评审 Agent 逐条提出严重 / 重要 / 次要问题，作者回复“已改”或“反驳”，评审判定是否解决，最多 3 轮（`dev_task_plan_review_record`）。仍未解决的严重 / 重要问题作为**分歧**保留，不强行一致。`dev_task_plan_ready` 校验通过后草稿进入“待你确认”，并固定方案与评审记录的版本。
5. **用户确认**：卡片显示“等你处理：方案待你确认”，**查看并确认** 打开确认视图（见下文）。确认后生成正式任务，接续提示放进该任务主聊天的 Pi 输入框，由用户发送。
6. **实施**：主 Agent 在主工作区按子 Spec 依赖顺序实施，先写测试，用 `dev_task_spec_update` 更新步骤、验收与状态；验收只凭实际运行的证据勾选。确认过的验收项属于用户：Agent 只能勾选或取消已有验收项，不能修改文字、增加或删除（403）。所有子 Spec 完成且验收全部通过后，任务进入“待验收”（`review`），Agent 停在这里；只有用户在开发任务标签中点 **确认完成** 才会把任务标为已完成。不提交 `dev-tasks/`，不推送。

角色 Agent 是 Pi 自有子 Agent（`tianforge_subagent_*` 运行时），不启动 Codex CLI 或 Claude Code。方案评审角色只拿到父会话已启用的只读内置工具（read、grep、find、ls），不能修改 `plan.json`；作者沿用父会话的内置工具。作者与评审运行上限为 80 轮、1800 秒；普通 `tianforge_subagent_spawn` 仍是 20 轮。主 Agent 在同一轮内等待角色结果，第一期不会在子 Agent 结束后自动唤醒主聊天。

## 卡片（仅 Pi 主聊天）

卡片只出现在作为主聊天的 Pi 会话输入框上方：显示这个会话最新的未完成任务，没有任务时显示它处于编写方案、方案评审或待确认的草稿。对齐中、已确认、已放弃的草稿和旧版任务不显示卡片；同项目的其他 Pi 聊天以及 Claude / Codex 聊天都没有卡片。右上角不再有“任务”按钮或模态面板。

自上而下：

- 标题行：任务（或草稿）名称，右侧 **历史任务 · 文档** 打开右侧面板的开发任务标签。
- 角色：方案作者、方案评审、实施、代码审查的模型与思考程度；未设置时显示“跟随主聊天”。草稿阶段点击可修改并 **保存**，或 **设为项目默认**（写入 `dev-tasks/config.json`）；正式任务的角色在第一期只读。作者与评审最终使用相同模型和思考程度时提示“评审可能缺少独立视角”，不阻止。
- 阶段条：对齐 → 方案评审 → 确认 → 实施 → 审查 → 合并 → 文档 → 完成，当前阶段高亮（第一期实际使用到实施与完成）。
- 等你处理：方案待确认时显示分歧数量与 **查看并确认**。
- 子 Spec 表格：名称、步骤进度、审查（第一期未启用，显示 —）、门类徽标、状态。

卡片限高、内部滚动。手机上默认折叠成一行摘要（名称 · 阶段 · 等你处理数量），展开后仍保持输入框可见。只有当前可见的 Pi 聊天每五秒及恢复焦点 / 网络时读取记录，隐藏的聊天标签不读取。

## 确认视图

确认视图在右侧面板的开发任务标签中，一次展示方案概要、冲突表、文档变更、每个子 Spec 的内容与测试用例、各轮评审记录和分歧：

- **门类**：可以改。单向门子 Spec 的测试用例必须逐个勾选“通过”；双向门可跳过。把双向门改成单向门后，它的用例也必须全部通过。
- **分歧**：每个分歧都需要填写裁决。
- **确认方案** 按钮下方列出所有尚未满足的条件，与服务器的确认规则一致。确认时服务器再次检查草稿、方案、评审版本与全部条件；门类修改、用例通过和裁决作为“你”的决策写入任务记录，`plan-review.md` 中记录分歧和裁决。
- **打回重新评审** 回到评审阶段；**放弃草稿** 删除草稿目录。
- 草稿在打开期间被其他地方修改时，显示“方案已被更新，重新载入后核对”；**重新载入** 后保留仍然适用的勾选、门类和裁决。方案在提交确认后被改动时需要打回重新评审。草稿在其他地方被确认或放弃时，显示“草稿已不存在”，选择不会提交，可 **返回任务列表**。
- 确认后，接续提示放进**该任务主聊天**的 Pi 输入框：当前选中的就是主聊天时直接插入；否则先把提示写入主聊天的草稿再切换过去，其他聊天的输入不受影响。主聊天已删除时不插入任何聊天并说明原因。

确认只能由用户在网页中完成（同源 `PATCH action:"confirm"`）。Pi 扩展与 CLI 都没有确认入口，旧的 `create --confirmed` 和 POST 创建已删除。

## 历史任务与文档

开发任务标签列出进行中的草稿和全部任务（新版与旧版），也可以从右侧面板“+”菜单打开。新版任务显示阶段、规模、角色、子 Spec 的步骤 / 验收 / 测试用例、门类（可改，门类由谁设定）和决策记录，未完成时提供 **在 Pi 中继续**；任务处于“待验收”且所有子 Spec、步骤与验收都已完成时显示 **确认完成**（同源 `PATCH action:"complete"`，写入“你”的确认决策；CLI 与 Pi 扩展都没有这个入口）。旧版任务按原来的单一清单展示，可修改状态、步骤与验收；未能迁移的旧 `dev-notes/` 中的任务标为“只读”，不能修改记录或文档。

文档：需求与验收（`requirements.md`，由草稿生成）、方案评审（`plan-review.md`，仅新版任务）、调查与方案、进度与验证、完结总结。可直接编辑，冲突时保留草稿，可 **读取最新版本（保留草稿）** 核对后再保存；有未保存内容时切换或关闭会提示。

## 门类规则

- AI（Pi 扩展与 CLI）只能把双向门升级为单向门（`dev_task_spec_door`）；单向门降为双向门只接受用户经 API 修改。
- 门类修改都记录在任务的决策列表中。

## 存储与迁移

```text
<主仓库>/dev-tasks/
├─ SKILL.md                     # 应用管理的 Skill 副本
├─ task.cjs                     # CLI 入口，转到 tool/cli.cjs
├─ tool/*.cjs                   # 核心层副本（无第三方依赖）
├─ config.json                  # 项目默认角色
├─ drafts/<草稿 ID>/
│  ├─ draft.json / draft.md
│  ├─ plan.json                 # 作者写入
│  └─ review.json               # 评审轮次
└─ <任务 ID>/
   ├─ task.json                 # schemaVersion 2：阶段、主会话、规模、角色、子 Spec、决策
   ├─ requirements.md / plan-review.md
   ├─ research.md / progress.md / summary.md
   └─ specs/<子 Spec ID>/spec.md
```

- Git 仓库中记录统一存放在主仓库根目录（worktree 经 `git rev-parse --git-common-dir` 定位），所有 worktree 看到同一份；非 Git 目录按 cwd 存储。从 worktree 打开时需要主仓库也已授权。
- 点“在聊天中规划”时，`/dev-tasks/`、`.agents/skills/development-tasks/`、`.claude/skills/development-tasks/` 写入 `.gitignore`。读取时的迁移、草稿等其他途径产生 `dev-tasks/` 时，只把 `/dev-tasks/` 写入主仓库的 `.git/info/exclude`（不存在则创建，保留已有内容，只写一次），不改动受版本控制的文件；非 Git 目录不处理。不 stage、不 commit、不 `git rm`。已被 Git 跟踪的记录会拒绝安装并说明原因。用户修改过的 Skill / 工具不覆盖，未修改的应用生成文件会更新。
- 迁移：首次读取时，若旧 `<cwd>/dev-notes/` 只含应用生成的内容（任务目录与未修改的 `SKILL.md` / `task.cjs`；`.DS_Store`、`.write-*` 临时文件、`.confirmed-plan*.json` 和写锁不算用户文件），整体改名为 `dev-tasks/`，刷新 `SKILL.md`、`task.cjs` 与 `tool/*.cjs`，并更新已存在且未被修改的原生 Skill 副本（`.agents/`、`.claude/skills/development-tasks/SKILL.md`；不存在时不创建）。含其他文件、`dev-tasks/` 已存在、位于其他 worktree 或主仓库子目录时不动，列表显示警告，其中的旧版任务以只读方式列出。
- 限制沿用：单文件 128 KiB、每项目 200 个任务、200 个草稿，ID 匹配 `^[a-z0-9][a-z0-9_-]{0,89}$`，API 请求体 256 KiB，网页与 CLI 共用写锁和内容版本（sha256），冲突返回 409。

## 第一期边界

第一期不包含：worktree 并行派发、测试先行关卡、两轴代码审查、压缩合并、自动推进与通知、成本上限、暂停 / 取消 / 整体撤回、中途改需求流程、文档子 Spec。小任务与完整任务都在主工作区实施。Claude / Codex 聊天不作为主 Agent，也没有任务卡片。

## 实现与验证

- `server/dev-tasks/*.cjs`：核心层（存储根与迁移、草稿、方案校验、评审、确认、任务与子 Spec、角色配置、CLI），不依赖 pi-web；`server/development-tasks.cjs` 只是兼容入口。
- `lib/dev-tasks-extension.ts`：隐藏的 Pi 内联扩展 `tianforge-dev-tasks`，提供 `dev_task_*` 工具，没有确认工具；`lib/rpc-manager.ts` 用 `devTasksVersion` 让空闲的旧运行时重新加载。
- `lib/dev-tasks-types.ts`、`lib/dev-tasks-confirm.ts`：类型、阶段、卡片选择、提示文本与确认规则。
- `app/api/development-tasks/route.ts`：已授权项目的读取、确认、门类、确认完成、角色、打回、放弃与文档写入。每个请求只定位一次主仓库（`locateBase` 按真实路径缓存 5 秒并传给核心层），5 秒轮询不会反复启动 git。核心层在 Next 打包环境中从项目的 `server/dev-tasks/` 读取要复制的工具文件（打包后的 `__dirname` 不存在）。
- `components/DevTaskCard.tsx`、`DevTaskRoles.tsx`：Pi 输入框上方的卡片与角色编辑；`components/DevTasksTab.tsx`：右侧开发任务标签。
- `public/skills/development-tasks/SKILL.md`：对齐、方案、评审、交给用户确认、实施与接续流程。

```bash
node --require ./server/test-env.cjs --test lib/dev-tasks-*.test.mjs lib/development-tasks*.test.mjs lib/pi-subagent-runtime.test.mjs lib/resource-config-fingerprint.test.mjs lib/workspace/panel-state.test.mjs
PI_CODING_AGENT_DIR=/tmp/pi-web-devtasks-e2e-pi CODEX_HOME=/tmp/pi-web-devtasks-e2e-codex CLAUDE_CONFIG_DIR=/tmp/pi-web-devtasks-e2e-claude node_modules/.bin/playwright test e2e/development-tasks.spec.ts --project=chromium --project=mobile-chromium
node_modules/.bin/tsc --noEmit
npm run lint
```

测试只使用临时项目、临时配置目录、模拟的 Pi 会话接口和 faux provider，不调用真实模型，不读写真实的 `~/.pi`、`~/.claude`、`~/.codex`。浏览器用例用核心层直接准备草稿、方案、评审和任务，覆盖：卡片只在所属 Pi 聊天且从方案评审开始出现、确认条件与接续提示、在其他聊天选中时插入主聊天、过期确认与重新载入、草稿被放弃、角色与同模型提示、历史与文档编辑、旧 `dev-notes/` 读取迁移（含工具副本）与无法迁移时的只读列表、“在聊天中规划”经 API 安装可运行的本地 CLI、待验收任务的 **确认完成**、确认后不闪现“任务已被移动或删除”、手机折叠卡片与 320px 确认栏。
