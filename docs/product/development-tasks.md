# 任务

任务由 Pi 聊天作为主 Agent 驱动：在聊天中逐个问题对齐需求并记录草稿，作者 Agent 写出方案与测试用例，评审 Agent 评审方案和用例，最后由用户在侧栏确认，生成正式任务。Pi 输入框上方的卡片就是任务面板；历史任务和文档在右侧面板的“任务”标签中查看。设计见 `docs/superpowers/specs/2026-12-03-pi-task-orchestration-design.md`，本文描述第一期与第二期（实施流水线）已实现的行为。

## 流程

1. **开始规划**：在“任务”标签点击 **在聊天中规划**。应用安装本地 Skill 与工具（见下文），把规划提示放到当前 Pi 输入框开头；已有输入保留，不自动发送，也不创建草稿。
2. **对齐（草稿）**：主 Agent 调用 `dev_task_draft_start` 在 `dev-tasks/drafts/<草稿 ID>/` 建立草稿，每次只问一个问题，能从代码中查到的先自己查，已定决策、待定问题、术语与非目标随时写入 `draft.md`。草稿记录主聊天（Pi 会话 ID）与四个角色的模型，不算任务。对齐阶段不显示卡片。
3. **方案（作者 Agent）**：主 Agent 用 `dev_task_run_role` 派作者 Agent 写 `plan.json`：规模（小型 = 恰好 1 个子 Spec，完整 = 多个）、每个子 Spec 的位置、目标、范围、验收项、步骤、Files、Interfaces、约束、审查重点、门类及理由、依赖、测试用例（前提 / 操作 / 结果、类型、测试文件，覆盖每条验收项），以及共享文件冲突表与需要更新的正式文档。核心层校验格式、依赖环与无依赖的同文件写入。
4. **方案与用例评审（评审 Agent）**：评审 Agent 逐条提出严重 / 重要 / 次要问题，作者回复“已改”或“反驳”，评审判定是否解决，最多 3 轮（`dev_task_plan_review_record`）。仍未解决的严重 / 重要问题作为**分歧**保留，不强行一致。`dev_task_plan_ready` 校验通过后草稿进入“待你确认”，并固定方案与评审记录的版本。
5. **用户确认**：卡片显示“等你处理：方案待你确认”，**查看并确认** 打开确认视图（见下文）。确认后生成正式任务，接续提示放进该任务主聊天的 Pi 输入框，由用户发送。
6. **实施**：确认时锁定了目标分支的任务（主聊天 cwd 在 Git 仓库中）走下文的**实施流水线**。没有目标分支的任务（非 Git 目录、第一期任务）沿用第一期方式：主 Agent 在主工作区按子 Spec 依赖顺序实施，先写测试，用 `dev_task_spec_update` 更新步骤、验收与状态；验收只凭实际运行的证据勾选。确认过的验收项属于用户：Agent 只能勾选或取消已有验收项，不能修改文字、增加或删除（403）。所有子 Spec 完成且验收全部通过后，任务进入“待验收”（`review`），Agent 停在这里；只有用户在任务标签中点 **确认完成** 才会把任务标为已完成。不提交 `dev-tasks/`，不推送。

角色 Agent 是 Pi 自有子 Agent（`tianforge_subagent_*` 运行时），不启动 Codex CLI 或 Claude Code。方案评审角色只拿到父会话已启用的只读内置工具（read、grep、find、ls），不能修改 `plan.json`；作者沿用父会话的内置工具。作者与评审运行上限为 80 轮、1800 秒；普通 `tianforge_subagent_spawn` 仍是 20 轮。主 Agent 在同一轮内等待角色结果，第一期不会在子 Agent 结束后自动唤醒主聊天。

## 卡片（仅 Pi 主聊天）

卡片只出现在作为主聊天的 Pi 会话输入框上方：显示这个会话最新的未完成任务，没有任务时显示它处于编写方案、方案评审或待确认的草稿。对齐中、已确认、已放弃的草稿和旧版任务不显示卡片；同项目的其他 Pi 聊天以及 Claude / Codex 聊天都没有卡片。右上角不再有“任务”按钮或模态面板。

自上而下：

- 标题行：任务（或草稿）名称，右侧 **历史任务 · 文档** 打开右侧面板的任务标签。
- 角色：方案作者、方案评审、实施、代码审查的模型与思考程度；未设置时显示“跟随主聊天”。草稿阶段点击可修改并 **保存**，或 **设为项目默认**（写入 `dev-tasks/config.json`）；正式任务的角色在第一期只读。作者与评审最终使用相同模型和思考程度时提示“评审可能缺少独立视角”，不阻止。
- 阶段条：对齐 → 方案评审 → 确认 → 实施 → 审查 → 合并 → 文档 → 完成，当前阶段高亮（第一期实际使用到实施与完成）。
- 等你处理：方案待确认时显示分歧数量与 **查看并确认**；流水线任务中缺少检查命令、单向门待审（**查看并通过**）、受阻、冲突、已中断、审查未通过、已驳回的子 Spec 各占一项，**处理** 打开该子 Spec，**继续** 把针对它的接续提示放进本聊天输入框（不自动发送）。
- 子 Spec 表格：名称、步骤进度、最新一轮代码审查的两轴（如 `Spec✓ 规范✗`，没有审查时显示 —）、门类徽标、状态（含 worktree 目录名与修复轮次）。

卡片限高、内部滚动。手机上默认折叠成一行摘要（名称 · 阶段 · 等你处理数量），展开后仍保持输入框可见。只有当前可见的 Pi 聊天每五秒及恢复焦点 / 网络时读取记录，隐藏的聊天标签不读取。

## 确认视图

确认视图在右侧面板的任务标签中，一次展示方案概要、冲突表、文档变更、每个子 Spec 的内容与测试用例、各轮评审记录和分歧：

- **门类**：可以改。单向门子 Spec 的测试用例必须逐个勾选“通过”；双向门可跳过。把双向门改成单向门后，它的用例也必须全部通过。
- **分歧**：每个分歧都需要填写裁决。
- **确认方案** 按钮下方列出所有尚未满足的条件，与服务器的确认规则一致。确认时服务器再次检查草稿、方案、评审版本与全部条件；门类修改、用例通过和裁决作为“你”的决策写入任务记录，`plan-review.md` 中记录分歧和裁决。
- **打回重新评审** 回到评审阶段；**放弃草稿** 删除草稿目录。
- 草稿在打开期间被其他地方修改时，显示“方案已被更新，重新载入后核对”；**重新载入** 后保留仍然适用的勾选、门类和裁决。方案在提交确认后被改动时需要打回重新评审。草稿在其他地方被确认或放弃时，显示“草稿已不存在”，选择不会提交，可 **返回任务列表**。
- 确认后，接续提示放进**该任务主聊天**的 Pi 输入框：当前选中的就是主聊天时直接插入；否则先把提示写入主聊天的草稿再切换过去，其他聊天的输入不受影响。主聊天已删除时不插入任何聊天并说明原因。

确认只能由用户在网页中完成（同源 `PATCH action:"confirm"`）。Pi 扩展与 CLI 都没有确认入口，旧的 `create --confirmed` 和 POST 创建已删除。

## 历史任务与文档

任务标签列出进行中的草稿和全部任务（新版与旧版），也可以从右侧面板“+”菜单打开。新版任务显示阶段、规模、角色、子 Spec 的步骤 / 验收 / 测试用例、门类（可改，门类由谁设定）和决策记录，未完成时提供 **在 Pi 中继续**；任务处于“待验收”且所有子 Spec、步骤与验收都已完成时显示 **确认完成**（同源 `PATCH action:"complete"`，写入“你”的确认决策；CLI 与 Pi 扩展都没有这个入口）。旧版任务按原来的单一清单展示，可修改状态、步骤与验收；未能迁移的旧 `dev-notes/` 中的任务标为“只读”，不能修改记录或文档。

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
   └─ specs/<子 Spec ID>/
      ├─ spec.md
      ├─ reviews/round-<n>.json   # 每轮代码审查的完整问题；test-review.json 为最近一次测试审查
      ├─ review-<n>.diff / report.md
      └─ checks/<序号>-<类型>.log
```

- Git 仓库中记录统一存放在主仓库根目录（worktree 经 `git rev-parse --git-common-dir` 定位），所有 worktree 看到同一份；非 Git 目录按 cwd 存储。从 worktree 打开时需要主仓库也已授权。
- 点“在聊天中规划”时，`/dev-tasks/`、`.agents/skills/development-tasks/`、`.claude/skills/development-tasks/` 写入 `.gitignore`。读取时的迁移、草稿等其他途径产生 `dev-tasks/` 时，只把 `/dev-tasks/` 写入主仓库的 `.git/info/exclude`（不存在则创建，保留已有内容，只写一次），不改动受版本控制的文件；非 Git 目录不处理。不 stage、不 commit、不 `git rm`。已被 Git 跟踪的记录会拒绝安装并说明原因。用户修改过的 Skill / 工具不覆盖，未修改的应用生成文件会更新。
- 迁移：首次读取时，若旧 `<cwd>/dev-notes/` 只含应用生成的内容（任务目录与未修改的 `SKILL.md` / `task.cjs`；`.DS_Store`、`.write-*` 临时文件、`.confirmed-plan*.json` 和写锁不算用户文件），整体改名为 `dev-tasks/`，刷新 `SKILL.md`、`task.cjs` 与 `tool/*.cjs`，并更新已存在且未被修改的原生 Skill 副本（`.agents/`、`.claude/skills/development-tasks/SKILL.md`；不存在时不创建）。含其他文件、`dev-tasks/` 已存在、位于其他 worktree 或主仓库子目录时不动，列表显示警告，其中的旧版任务以只读方式列出。
- 限制沿用：单文件 128 KiB、每项目 200 个任务、200 个草稿，ID 匹配 `^[a-z0-9][a-z0-9_-]{0,89}$`，API 请求体 256 KiB，网页与 CLI 共用写锁和内容版本（sha256），冲突返回 409。
- task.json 只保存审查摘要：每轮 `{round, jobId, reviewedSha, specAxis, standardsAxis, counts, issuesFile, at}`，完整问题写入 `specs/<子 Spec ID>/reviews/`（原子写入，同样的路径安全规则），任务标签点击时经 `?review=<n>` / `?review=tests` 读取；旧记录中内联的问题照常读取。task.json 按“结构缩进、每条记录一行”写入，新写入时每个子 Spec 保留最近 8 个子 Agent 记录（各阶段最新的一个始终保留）和 20 次检查记录，旧记录最多 50 条仍可读取；20 个子 Spec 各 6 轮审查、每轮 20 个 300 字问题仍低于 128 KiB。

## 实施流水线

确认时服务器把主聊天 cwd 的当前分支、真实路径和它在仓库中的相对路径锁定为任务的 `targetBranch` / `targetPath` / `targetRelative`（分离的 HEAD 拒绝确认；只有非 Git 目录或还没有提交的仓库不锁定，流水线步骤以“需要 Git 仓库”拒绝；其他 Git 失败如找不到 git、超时、锁文件返回 503 和 Git 的原因，不会悄悄去掉关卡）。子 Spec 状态只由流水线工具推进，`dev_task_spec_update` 对这类任务只能更新步骤和勾选验收。主 Agent 在任务主聊天中按下列顺序调用扩展工具；每个工具返回任务摘要和下一步 `next`，`dev_task_status` 也给出每个子 Spec 的 `next`：

1. `dev_task_spec_prepare`：依赖的子 Spec 必须已合并。从目标分支当前 HEAD 建分支 `dev-tasks/<任务 ID 前缀>-<任务 ID 末尾 8 位 uuid>/<子 Spec ID>`（保留 uuid 片段，标题相近的任务不会撞名）和 worktree `<仓库>-worktrees/<分支名，/ 换成 ->`；`package-lock.json` 相同时链接主仓库 `node_modules`，否则运行 `checks.install`，再运行基线检查。使用 Next.js 的项目（`package.json` 的 dependencies / devDependencies 含 `next`，Turbopack 拒绝指向项目外的 node_modules 链接）和 `checks.linkDependencies: false` 从不链接，改为运行 `checks.install`；没有 install 且缺少 node_modules 时受阻：“需要安装依赖：请在检查命令中填写 install（例如 npm ci）”。主仓库在子目录中时（`targetRelative`），实施 Agent 与检查都在 worktree 的同一子目录中运行，写入范围仍是整个 worktree。失败时删除新建的 worktree，子 Spec 受阻并给出日志路径。
2. `dev_task_spec_dispatch phase=tests`：实施 Agent 只写测试并提交，提交带 `Dev-Task: <任务 ID>/<子 Spec ID>` 尾注；主 Agent 用 `tianforge_subagent_result` 等待，再调用 `dev_task_spec_job_ended`。
3. `dev_task_spec_red_check`：服务器在 worktree 中运行 `checks.test`，测试必须失败（非零退出码）才记录红灯提交；直接通过则回到写测试。
4. `dev_task_spec_review kind=tests` → `dev_task_spec_review_record`：只读审查 Agent 审查测试，并读取红灯日志的结尾判断测试是否因为正确的原因失败（依赖缺失、命令写错、语法错误等环境原因必须判为不通过）；未通过回到写测试，问题自动带给实施 Agent。
5. `dev_task_spec_dispatch phase=implement`：实现并提交，不得削弱测试。
6. `dev_task_spec_green_check`：实施 / 修复 / 合入目标分支的子 Agent 结束后，服务器在已提交的 HEAD 上运行 `checks.test`，退出码 0 才记录绿灯提交（`green.sha`）。代码审查只能审查绿灯提交；新的实施、修复或合入会清除绿灯，每轮修复后都要重新运行。
7. `dev_task_spec_review kind=code` → `dev_task_spec_review_record`：服务器先生成改动包 `specs/<子 Spec ID>/review-<n>.diff`（以目标分支与 HEAD 的 merge-base 为基准，合入目标分支后不会混入目标分支自己的提交；提交、统计与 diff，最多 4 MiB），记录被审查的提交 `reviewedSha`，审查 Agent 按 Spec 轴与规范轴给出结论。未通过进入修复（`phase=fix`），最多 5 轮，第 4–5 轮思考程度提高一档；5 轮后仍未通过为“审查未通过”。
8. 单向门两轴都通过后进入“等你审”，用户在任务标签 **通过** 或填写理由 **驳回**（同源 PATCH `spec-approve` / `spec-reject`，Agent 与 CLI 没有这两个入口）；通过决策记录所批准的 `reviewedSha`，驳回后的修复会把驳回理由自动带给实施 Agent。双向门直接“待合并”。
9. `dev_task_spec_merge`：`git merge --squash` 到目标分支，每个子 Spec 一个提交（`<type>: <子 Spec 标题>`，正文为子 Spec 摘要与尾注），压缩前把子分支末端存为 `refs/dev-tasks/<任务 ID>/<子 Spec ID>`；随后在目标工作区运行 `checks.postMerge`。成功后删除 worktree 与子分支。永不 push。冲突时立即回退，子 Spec 为“冲突”，经用户同意后可派 `phase=merge_target` 在 worktree 内合入目标分支，再绿灯验证并重新代码审查。用户确认完成任务后，服务器删除它的 `refs/dev-tasks/<任务 ID>/*`。

合并后检查失败时的回退：只有目标分支 HEAD 仍是这次的合并提交、且已跟踪文件与它没有差异（`git diff --quiet <合并提交>` 与 `--cached`）时，才 `git reset --keep <合并前 HEAD>` 回退，worktree 保留，子 Spec 受阻。HEAD 移动（用户在检查期间提交）、有已跟踪的改动或 `--keep` 拒绝时不回退：子 Spec 受阻，原因写明合并提交仍在分支上，由用户决定撤销（git revert）还是保留。任何情况下都不删除未跟踪的文件，只在原因中列出检查留下的新文件。

实施 Agent 不派子 Agent、不自审，运行上限 200 轮、3600 秒，报告写到 worktree 内的 `dev-tasks/<任务 ID>/specs/<子 Spec ID>/report.md`，结束后复制到主仓库的任务记录中。审查 Agent 只有只读工具（read、grep、find、ls）。全部子 Spec 合并后任务进入“待验收”，仍由用户 **确认完成**。

任务标签中每个子 Spec 的 **流水线详情** 显示状态时间线（各子 Agent 的阶段、角色与结果）、测试关卡与绿灯提交、各轮审查（两轴、被审查的提交与按严重程度的问题数）、检查日志（含恢复或未恢复的已跟踪文件）、diff 包与合并结果；日志、diff 和审查问题只在点击时读取，不随轮询下发。

## 关卡

关卡由服务器代码强制，不依赖提示词。合并前任一条件不满足即拒绝（409，逐项说明缺什么）：

- 测试关卡：有红灯验证，且红灯之后完成的测试审查通过；
- 代码审查只能在绿灯提交上派发（派发时的 HEAD 必须等于 `green.sha`）；
- 最新一轮代码审查 Spec 轴与规范轴都为“通过”，且该审查来自最近一次实施 / 修复之后完成的审查任务；
- 要合并的提交（子分支末端；小任务为目标工作区 HEAD）等于最新一轮通过审查的 `reviewedSha`，否则“评审后分支有新提交，需要重新审查”；
- 单向门有用户在最新一轮审查之后、针对同一 `reviewedSha` 的 `approve` 决策（新一轮审查需要重新通过）；
- 依赖的子 Spec 已合并；
- 目标工作区干净（含没有进行中的 merge / rebase），当前分支等于任务锁定的 `targetBranch`。

审查结论只从审查子 Agent 自己最后输出的 JSON 解析（只取最外层对象），主 Agent 传入的结论不参与；输出被截断或没有结论时拒绝记录，需要重新审查。同一目标工作区的合并（含合并后检查与回退）串行执行。门类规则不变：AI 只能升级为单向门，通过 / 驳回只能由用户经网页完成。

## 检查命令与隔离

方案可带 `checks`：`{ install?, baseline: [], test, postMerge: [], timeoutSeconds?, linkDependencies? }`，`test` 中的 `{files}` 替换为该子 Spec 测试用例的文件（shell 转义、空格分隔）。Skill 要求方案作者按 `package.json` 脚本与现有 CI 填写。确认视图展示这些命令与依赖方式，确认时复制进任务。没有 `checks` 的任务（第一期或旧方案）在准备时返回 409“缺少检查命令”，卡片提示用户在任务标签中填写（同源 PATCH `checks`）。命令不在代码中写死，由用户确认的方案决定。

- 每次运行注入 `DEV_TASKS_PORT`（从 30200 起分配，跳过占用中的端口）、固定的 `DEV_TASKS_DIST=.next-dev-tasks`（每个工作目录一个，不带序号）、`DEV_TASKS_TMP=<系统临时目录>/dev-tasks-<任务 ID>-<子 Spec ID>`，并把 `PI_WEB_E2E_PORT` / `PI_WEB_E2E_DIST` 设成同样的端口与目录（本仓库的 `playwright.config.ts` 读取它们，默认 30142 与 `.next-e2e`），并行的 worktree 不会争用端口或构建目录。子进程环境去掉 `NODE_ENV` 以及 `__NEXT_`、`NEXT_`、`PI_WEB_RUNTIME_`、`PI_WEB_INTERNAL_` 开头的变量（保留 `PI_WEB_E2E_*`）。
- 准备 worktree 时以及在目标工作区运行检查前，确保仓库公共 git 目录的 `info/exclude` 含 `/.next-dev-tasks/`、`/node_modules`（不带斜杠，也覆盖符号链接）与 `/dev-tasks/`（子目录项目另加 `/<子目录>/…` 三条），只追加缺少的行。本仓库的 `.gitignore` 与 `tsconfig.json` 也预先包含 `.next-dev-tasks`，Next 不会改写它们。
- 检查前后对比 `git status --porcelain=v1 -z` 的已跟踪部分：检查前未改动、检查后被改动的已跟踪文件用 `git restore --staged` + `git checkout --` 恢复，并记在检查记录的 `restored` 中；检查前已有改动的文件不碰。这种恢复只用于子 Spec 的 worktree（Agent 所有）。在用户自己的工作区（目标路径及其子目录：小任务的基线 / 红灯 / 绿灯检查与合并后检查）从不恢复：被改动的已跟踪文件只记为 `modified`，这次检查不作为关卡依据，工具返回 409 式的受阻结果“检查运行期间这些已跟踪文件被改动：… 请确认后重新运行”，子 Spec 受阻（不回退、不恢复）。红灯 / 绿灯检查受阻时记录 `blockedFrom`，用户确认后可直接重新运行同一检查；合并后检查受阻时合并提交保留在分支上，由用户决定。
- 命令中含 `e2e` 或 `playwright` 的检查在进程内全局串行。
- 超时默认 15 分钟（`timeoutSeconds` 60–3600），超时终止整个进程组。
- 输出写入 `dev-tasks/<任务 ID>/specs/<子 Spec ID>/checks/<序号>-<类型>.log`（最多 8 MiB），工具只返回最后 64 KiB；输出不进入 SSE，任务记录只保存类型、日志路径与退出码。

## 小任务

`size: small`（恰好一个子 Spec）不建 worktree，在目标工作区内实施，准备时记录起始提交 `baseSha` 并在目标工作区运行基线检查；测试关卡、绿灯、代码审查与门类关卡和完整任务相同。准备和每次派发实施 Agent 前，目标工作区必须没有未提交的改动，否则 409 列出最多 20 个路径（“目标工作区有未提交的改动…先提交或暂存”），避免把用户的改动带进 Agent 的提交。合并时把 `baseSha..HEAD` 的提交压成一个（`git reset --soft baseSha` 再提交），前提是 `baseSha` 仍是祖先且新提交都带本子 Spec 的尾注；否则保留原提交并在合并结果中说明原因。

## 中断与重新派发

读取任务列表时（以及扩展同步状态时），子 Spec 记录中仍为“运行中”的子 Agent 若不在任务主聊天的运行时中（运行时已释放时只认私有记录里已结束的任务），该子 Spec 标为“已中断”，记录中断于哪个状态，worktree 保留。读取不会为此启动运行时。卡片与标签的 **继续** 把接续提示放进主聊天输入框；主 Agent 先 `dev_task_status`，再按 `next` 重新执行中断的步骤，重新派发是一次新的 spawn。中断的准备 / 合并按同样的关卡重新开始。

## 第二期边界

- 不自动推进：子 Agent 结束后由主 Agent 在同一轮用 `tianforge_subagent_result` 等待；卡片和标签的 **继续**（包括通过单向门后的“由主聊天合并”）只把接续提示放进主聊天输入框，由用户发送。自动推进与通知留到第三期。
- 不包含文档子 Spec 与整体审查（第四期）、成本上限、暂停 / 取消 / 整体撤回、中途改需求流程。
- bash 无法限制写入范围，只靠提示词约束；edit / write 的范围检查是防误写的护栏，不是隔离边界。
- Claude / Codex 聊天不作为主 Agent，也没有任务卡片。

## 实现与验证

- `server/dev-tasks/*.cjs`：核心层（存储根与迁移、草稿、方案校验、评审、确认、任务与子 Spec、角色配置、CLI），不依赖 pi-web；`pipeline.cjs` 是子 Spec 状态机与合并关卡，`gitops.cjs` 负责 worktree、diff 包与压缩合并，`run.cjs` 运行隔离的检查命令；`server/development-tasks.cjs` 只是兼容入口。
- `lib/dev-tasks-extension.ts`：隐藏的 Pi 内联扩展 `tianforge-dev-tasks`，提供 `dev_task_*` 工具，没有确认工具；流水线工具在 `lib/dev-tasks-pipeline-tools.ts`；`lib/write-scope.ts` 把实施子 Agent 的 edit / write（含扩展提供的写工具与硬链接）限制在 worktree 内；`lib/rpc-manager.ts` 用 `devTasksVersion`（当前 4）让空闲的旧运行时重新加载。
- `lib/dev-tasks-types.ts`、`lib/dev-tasks-confirm.ts`：类型、阶段、卡片选择、提示文本与确认规则。
- `app/api/development-tasks/route.ts`：已授权项目的读取、确认、门类、确认完成、角色、打回、放弃与文档写入；第二期增加子 Spec 通过 / 驳回、补充检查命令、检查日志、diff 包与审查问题文件的只读读取、列表读取时的中断标记，以及确认完成后删除隐藏引用。每个请求只定位一次主仓库（`locateBase` 按真实路径缓存 5 秒并传给核心层），5 秒轮询不会反复启动 git。核心层在 Next 打包环境中从项目的 `server/dev-tasks/` 读取要复制的工具文件（打包后的 `__dirname` 不存在）。
- `components/DevTaskCard.tsx`、`DevTaskRoles.tsx`：Pi 输入框上方的卡片与角色编辑；`components/DevTasksTab.tsx`：右侧任务标签。
- `public/skills/development-tasks/SKILL.md`：对齐、方案、评审、交给用户确认、实施与接续流程。

```bash
node --require ./server/test-env.cjs --test lib/dev-tasks-*.test.mjs lib/development-tasks*.test.mjs lib/pi-subagent-runtime.test.mjs lib/write-scope.test.mjs lib/workspace/panel-state.test.mjs lib/resource-config-fingerprint.test.mjs
PI_CODING_AGENT_DIR=/tmp/pi-web-devtasks-e2e-pi CODEX_HOME=/tmp/pi-web-devtasks-e2e-codex CLAUDE_CONFIG_DIR=/tmp/pi-web-devtasks-e2e-claude node_modules/.bin/playwright test e2e/development-tasks.spec.ts --project=chromium --project=mobile-chromium
node_modules/.bin/tsc --noEmit
npm run lint
```

测试只使用临时项目、临时配置目录、模拟的 Pi 会话接口和 faux provider，不调用真实模型，不读写真实的 `~/.pi`、`~/.claude`、`~/.codex`。浏览器用例用核心层直接准备草稿、方案、评审和任务，覆盖：卡片只在所属 Pi 聊天且从方案评审开始出现、确认条件与接续提示、在其他聊天选中时插入主聊天、过期确认与重新载入、草稿被放弃、角色与同模型提示、历史与文档编辑、旧 `dev-notes/` 读取迁移（含工具副本）与无法迁移时的只读列表、“在聊天中规划”经 API 安装可运行的本地 CLI、待验收任务的 **确认完成**、确认后不闪现“任务已被移动或删除”、手机折叠卡片与 320px 确认栏。第二期用例在临时 Git 仓库中经核心层状态机、真实 worktree 与真实检查命令准备流水线状态，覆盖：卡片的审查两轴、worktree 与单向门待审项，从标签通过单向门并记录用户决策，受阻子 Spec 查看基线日志，标签显示绿灯与被审查的提交并在点击时读取审查问题文件，以及中断子 Spec 的 **继续** 只把提示插入主聊天。
