# Pi 任务编排 第三期 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让流水线自己往前走并且可控：子 Agent 结束或用户在卡片上操作后自动唤醒主聊天；“等你处理”推送到手机；按任务计数模型调用与花费并在超预算时停下；用户可暂停/继续/取消/整体撤回；实施中途可以改需求。另含第二期遗留修复。

**Architecture:** 核心层（`server/dev-tasks/*.cjs`）新增任务控制字段与守卫；pi-web 层新增唤醒调度器（进程级、持久化待唤醒队列、启动后补发）、通知桥和用量计数；扩展在子 Agent 结束时自动记录 `job_ended`。唤醒用 `AgentSessionWrapper.send`（`prompt` 或运行中时 `follow_up`），不用扩展 `sendMessage`（它绕过 `before_agent_start` 与 wrapper 状态）。

**Spec:** `docs/superpowers/specs/2026-12-03-pi-task-orchestration-design.md`（第三节 9、16、18、19、20、21）

## Global Constraints

- 自动推进：每个任务 `autoAdvance` 开关，默认 `true`（项目配置可改默认）。只由两类事件触发：子 Agent 任务结束（完成/失败/取消/超时/中断）、用户在卡片/侧栏的操作（确认方案、通过/驳回、填写检查命令、加预算、继续）。不定时轮询。主聊天有待回答的提问（`getPendingUiRequests()` 非空）时不投递，等提问结束后再投；主聊天正在运行时用 `follow_up`，空闲时用 `prompt`；未加载时 `getOrStartRpcSession` 冷启动（遵守内存压力 503，失败保留待投递）。同一主聊天同一时刻最多一条在途唤醒，多个原因合并为一条提示。暂停、取消、超预算、改需求中（修订草稿未确认）时不投递，事件保留到恢复。
- 唤醒提示文本以 `【自动推进】` 开头，列出原因（子 Spec、事件），要求先调用 `dev_task_status`；这是对“子 Agent 完成不主动发起模型请求”规则的有意例外，仅限 `autoAdvance` 为真的任务。
- 待唤醒持久化在 `~/.pi-web/dev-tasks-wakes.json`（`PI_WEB_DEV_TASKS_WAKES_FILE` 可覆盖；0600；最多 500 条；测试与 e2e 必须设置），服务器 listen 后启动调度器并补发；关闭前停止。Playwright 设 `PI_WEB_DEV_TASKS_WAKES_DISABLED=1`。
- 预算：任务 `budget {maxCalls: number|null, maxCost: number|null}`，默认取项目配置 `budget`（默认 `maxCalls: 300, maxCost: null`）；`usage {calls, cost, byRole: {main, author, reviewer, implementer, codeReviewer}}` 计入主聊天在任务进行期间的助手消息与该任务所有子 Agent 的助手消息（`message.usage.cost.total`，没有就只计次数）。达到上限 → 任务 `paused: {reason:"budget"}`，不再派发、不再唤醒，运行中的子 Agent 跑完；“等你处理”显示“预算已用完”与“加预算”。
- 暂停/继续/取消/整体撤回只由用户经同源 PATCH 执行，记入 decisions（新增 kind `pause|resume|cancel|revert|budget|revise`）。取消：停止该任务所有运行中子 Agent（主聊天运行时存活时调用 `subagents.cancel`；不在则仅记录），任务状态 `cancelled`，保留 worktree 与分支；已取消任务只读。整体撤回：单向门，界面二次确认；按合并逆序对每个子 Spec 的 `merge.commitSha` 执行 `git revert --no-edit`（目标工作区必须干净且在 `targetBranch`），遇冲突 `git revert --abort` 并停止，报告已撤回与未撤回；成功后任务状态 `reverted`。不 push。
- 改需求：用户在侧栏点“改需求” → 新建修订草稿 `revisionOf: taskId`（复制 `requirements.md` 到 `draft.md`，主聊天相同），任务 `paused: {reason:"revision", draftId}`；修订草稿走正常的方案与评审流程；用户确认修订时 `confirmRevision` 更新原任务：按子 Spec id 对比，未变的保持状态；新增或内容变化的重置为 `pending`（清空 testGate/green/reviews/approval，保留 worktree，运行中的作业先取消）；被删除的标记 `dropped`（已合并的列在“等你处理”提示用户决定是否撤回）；然后解除暂停并唤醒。放弃修订草稿则解除暂停。
- 通知：复用 `server/notifications.cjs` `add`，`kind:"pi"`、`targetId: mainSession.id`、`title: 任务标题`、`detail: 原因`；事件映射：待你确认方案/单向门待审/预算用完 → `approval`；受阻/冲突/审查未通过/中断/检查期间文件被改 → `failed`；任务进入 `review`（等你确认完成）→ `completed`。同一 (任务, 子 Spec, 状态) 只发一次。
- 核心层模块只依赖同目录 `./*.cjs` 与 Node 内置；新字段必须加入 `normalizeV2`/`normalizeSpec` 白名单；`devTasksVersion` 4 → 5。
- AGENTS.md：不运行 `next build`；测试只用临时目录、临时 git 仓库、faux provider；GET 不启动运行时。

## Review Focus

1. 主聊天有待回答的提问时来了子 Agent 结束事件：不投递；用户回答后投递一次。→ Task 4。
2. 服务器重启时有待投递唤醒：启动后补发一次，不重复。→ Task 4。
3. 超预算时正在运行的子 Agent：跑完，不再派发新的，结束事件不唤醒；加预算后唤醒一次。→ Task 2、4。
4. 整体撤回遇到第二个提交冲突：第一个已撤回保留，第二个 abort，工作区干净，报告清楚。→ Task 6。
5. 修订确认后，未改动且已合并的子 Spec 保持 merged，变化的回到 pending。→ Task 7。

---

### Task 1: 第二期遗留修复

**Files:** `server/dev-tasks/gitops.cjs`、`lib/dev-tasks-pipeline-tools.ts`、`server/dev-tasks/pipeline.cjs`（如需）; Tests `lib/dev-tasks-gitops.test.mjs`、`lib/dev-tasks-pipeline-tools.test.mjs`
- 压缩提交失败（如用户钩子拒绝）时：不存在合并提交，`blockedReason` 说明“合并未完成，子 Spec 的改动留在目标工作区的暂存区/工作区中”，绝不建议 `git revert`；小任务同理（HEAD 已回到 baseSha）。测试：commit-msg 钩子拒绝。
- `squashMerge` 冲突/空合并时不再 `reset --hard`：用 `git merge --abort`（squash 无 MERGE_HEAD 时用 `git reset --merge`），失败则阻塞并报告；测试冲突后用户已有未跟踪文件保持不变。
- `squashMerge` 接收 `expectedSha`（pipeline 工具传入观察到的 headSha），实际合并该 sha，并校验 `refs/heads/<branch>` 仍等于它，否则 409。
- `canMerge` 因“评审后有新提交”拒绝时，下一步提示写明“由用户在卡片中驳回 → 修复 → 转绿 → 重新审查”。
- Commit `fix: make squash failures and conflicts safe for the user's checkout`

### Task 2: 任务控制字段与守卫（核心层）

**Files:** `server/dev-tasks/tasks.cjs`、`pipeline.cjs`、`config.cjs`、`index.cjs`、`lib/dev-tasks-types.ts`; Test `lib/dev-tasks-control.test.mjs`
- TaskV2 新增：`autoAdvance: boolean`、`paused: {reason:"user"|"budget"|"revision", draftId?, at} | null`、`budget {maxCalls, maxCost}`、`usage {calls, cost, byRole}`、`revert {commits:[{specId, sha, revertSha?}], at, partial: boolean} | null`、任务状态增加 `cancelled`、`reverted`；spec 状态增加 `dropped`、`cancelled`。decisions kind 增加 `pause|resume|cancel|revert|budget|revise`。项目配置 `config.json` 增加 `autoAdvance`（默认 true）与 `budget`（默认 `{maxCalls:300, maxCost:null}`），确认时复制到任务。
- 函数：`canProceed(task) → string[]`（暂停/取消/已撤回/超预算的原因列表）；`pipeline.transition` 的 `dispatched`、`prepare_started`、`merge_started` 在 `canProceed` 非空时 409；`addUsage(cwd, taskId, {calls, cost, role})`（锁内累加，超限自动置 `paused:{reason:"budget"}`）；用户函数 `pauseTask`、`resumeTask`（预算超限时拒绝，需先加预算）、`setBudget`、`setAutoAdvance`、`cancelTask`、`recordRevert`。
- Commit `feat: add task control, budget and usage fields`

### Task 3: 用量计数

**Files:** `lib/pi-subagent-runtime.ts`（子 Agent `message_end` 助手消息 → `onUsage(job, usage)` 选项）、`lib/dev-tasks-extension.ts`（主聊天 `message_end` → 当前主聊天名下进行中的 v2 任务累加 role `main`）、`lib/dev-tasks-pipeline-tools.ts`（作业 → 任务/角色映射）; Test `lib/dev-tasks-usage.test.mjs`（faux provider，带 usage.cost）
- 内存累加、每 5 秒或作业结束时批量写入；进程退出不保证最后一批（文档说明）。
- Commit `feat: count model calls and cost per task`

### Task 4: 自动推进（唤醒调度器）

**Files:** Create `lib/dev-tasks-wake.ts`、`server/dev-tasks-wakes-store.cjs`（持久化）; Modify `lib/pi-subagent-extension.ts`（`settled` 回调转发）、`lib/dev-tasks-pipeline-tools.ts`（子 Agent 结束时服务器直接 `transition job_ended` 并 `enqueueWake`）、`server/pi-web-server.js`（listen 后 `startDevTaskWakes()`，关闭前停止）、`app/api/development-tasks/route.ts`（用户操作后 `enqueueWake`）、`lib/rpc-manager.ts`（`devTasksVersion` 5）; Test `lib/dev-tasks-wake.test.mjs`
- `enqueueWake({cwd, taskId, sessionId, reason})`；`deliver(sessionId)` 规则见全局约束；监听 `subscribeRpcSessionEvents` 的提问结束与 `agent_settled` 以重试；启动补发。
- 测试：待回答提问时不投递、回答后投递一次；运行中用 follow_up；未加载冷启动（用假的 `getOrStartRpcSession`）；暂停/超预算时保留；重启补发一次；多个原因合并。
- Commit `feat: auto-advance the main chat when sub-agents finish or the user acts`

### Task 5: 通知

**Files:** Create `lib/dev-tasks-notify.ts`; Modify pipeline tools、wake、route 在状态变化后调用 `notifyTaskChange(before, after)`; Test `lib/dev-tasks-notify.test.mjs`（`PI_WEB_NOTIFICATIONS_FILE`、`PI_WEB_PUSH_FILE` 临时）
- 映射与去重见全局约束；不发送真实推送（测试用临时文件，web-push 无订阅时不发）。
- Commit `feat: notify devices when a task needs the user`

### Task 6: 暂停、取消、整体撤回

**Files:** `app/api/development-tasks/route.ts`（PATCH `pause|resume|cancel|budget|auto-advance|revert`）、`server/dev-tasks/gitops.cjs`（`revertCommits({targetPath, expectedBranch, shas}) → {reverted:[{sha, revertSha}], stopped?:{sha, files}}`）、`lib/dev-tasks-control.ts`（取消时找主聊天存活运行时取消作业）; Tests API + gitops
- 撤回前置：任务全部合并的子 Spec 有 commitSha；目标干净且在 targetBranch；逐个 revert，冲突 `git revert --abort` 停止；记录 `revert` 与决策；成功全部 → `reverted`。
- Commit `feat: let users pause, cancel and revert a task`

### Task 7: 中途改需求

**Files:** `server/dev-tasks/drafts.cjs`（`startRevision(cwd, taskId, version)`、`confirmRevision`）、`tasks.cjs`（应用修订）、route（PATCH `revise`；确认修订沿用 `confirm` 动作，根据草稿 `revisionOf` 分支）、`lib/dev-tasks-extension.ts`（`dev_task_status` 返回修订草稿）、Skill; Tests
- 规则见全局约束；修订期间任务 `paused.reason = "revision"`；放弃修订解除暂停。
- Commit `feat: revise a running task's requirements`

### Task 8: 界面

**Files:** `components/DevTaskCard.tsx`、`components/DevTasksTab.tsx`、`lib/dev-tasks-types.ts`
- 卡片标题行：自动推进开关、暂停/继续、取消（二次确认）、更多菜单里“整体撤回”（二次确认，说明单向门）；预算行 `已用 n 次 / 上限 m，花费 $x`；“等你处理”新增：预算用完（加预算输入）、修订中（打开修订草稿）、已删除但已合并的子 Spec（提示可撤回）。
- 侧栏：任务控制区、改需求按钮、撤回结果。
- Commit `feat: show task controls, budget and revision state`

### Task 9: Skill、文档、端到端

**Files:** `public/skills/development-tasks/SKILL.md`（自动推进提示的处理方式、暂停/预算时停下、修订流程）、`docs/product/development-tasks.md`、`AGENTS.md`、`e2e/development-tasks.spec.ts`、`playwright.config.ts`（`PI_WEB_DEV_TASKS_WAKES_DISABLED=1`、`PI_WEB_DEV_TASKS_WAKES_FILE`）
- e2e：暂停/继续/取消、加预算、撤回二次确认与结果、改需求进入修订草稿、卡片控件在手机上可用。
- Commit `test: cover task controls and document phase 3`
