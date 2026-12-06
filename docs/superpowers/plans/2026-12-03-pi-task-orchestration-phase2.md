# Pi 任务编排 第二期 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 确认后的任务按子 Spec 进入流水线：建 worktree 并跑基线检查 → 实施 Agent 测试先行（红灯验证 + 测试审查）→ 实现 → 双轴代码审查（最多 5 轮修复）→ 门类关卡（单向门等用户通过）→ 压缩合并到目标分支并复检 → 清理；小任务在主工作区走同样关卡；中断可重新派发；并行检查互不冲突。

**Architecture:** 关卡由服务器代码强制（核心层状态机 + 服务器执行的 git/检查命令），主 Agent 通过扩展工具驱动；子 Agent 只能在自己的 worktree 内改文件。检查命令来自用户确认过的方案（`plan.checks`），不在代码里写死本仓库命令。

**Tech Stack:** Node CJS 核心层、Pi SDK inline extension、Next route、React、Playwright。

**Spec:** `docs/superpowers/specs/2026-12-03-pi-task-orchestration-design.md`（第四节 5–7、第三节 8/10/13/15/17、实现形态）

**第二期边界（AI 定，已告知用户）：**
- 不做自动推进（第三期）：子 Agent 结束后主 Agent 在同一轮用 `tianforge_subagent_result` 等待；“重新派发”“通过后合并”等卡片按钮把接续提示放进主聊天输入框，由用户发送。
- 文档子 Spec 与整体审查归第四期；第二期合并完全部子 Spec 后任务进入 `review`，由用户“确认完成”（沿用第一期）。

## Global Constraints

- 关卡由服务器强制：合并工具在以下任一不满足时拒绝（409，消息说明缺哪项）：测试关卡通过；最新一轮代码审查 Spec 轴“通过”且规范轴“通过”；单向门有用户 `approve` 决策；依赖子 Spec 已合并；目标工作区干净；目标工作区当前分支等于任务锁定的 `targetBranch`。
- 门类规则沿用：AI 只能升级为单向门；用户通过/驳回只能经同源 PATCH。
- 合并：`git merge --squash` 到目标分支，每个子 Spec 一个提交，提交信息 `<type>: <子 Spec 标题>`，正文含子 Spec 摘要与 `Dev-Task: <taskId>/<specId>`；压缩前把子分支末端存为 `refs/dev-tasks/<taskId>/<specId>`；合并后在目标工作区运行 `checks.postMerge`，失败则 `git reset --hard <合并前 HEAD>`（仅在合并前工作区干净时允许合并，所以回退安全）并保留 worktree；成功后删除 worktree 与子分支。永不 push。
- 冲突：squash 冲突时立即 `git merge --abort`/`reset --hard <合并前 HEAD>`，子 Spec 状态 `conflict`，进入“等你处理”；主 Agent 可派实施 Agent 在子 worktree 内合入目标分支解决冲突，之后重新代码审查。
- worktree 路径沿用 `lib/worktree.ts` 规则 `<repoRoot>-worktrees/<sanitized-branch>`；分支名 `dev-tasks/<taskId 前 40 字符>/<specId>`；从目标分支当前 HEAD 创建并记录 `baseSha`。
- 依赖：若子 worktree 与主仓库 `package-lock.json` 内容相同且主仓库有 `node_modules`，用符号链接复用；否则运行 `checks.install`（若方案提供），都没有则不处理。
- 检查命令：方案 `plan.checks = { install?: string, baseline: string[], test: string, postMerge: string[] }`，`test` 可含 `{files}` 占位符（替换为该子 Spec 的测试文件，空格分隔、shell 转义）；在确认视图展示；确认时复制进任务。v1/第一期已确认、没有 checks 的任务：准备步骤返回 409“缺少检查命令”，进入“等你处理”，用户可在侧栏填写（PATCH `checks`）。
- 检查隔离：每次运行注入 `DEV_TASKS_PORT`（30200 起按 worktree 分配，不复用占用中的端口）、`DEV_TASKS_DIST=.next-dev-tasks-<n>`、`DEV_TASKS_TMP=<os.tmpdir()>/dev-tasks-<taskId>-<specId>`；名称含 `e2e`/`playwright` 的命令全局串行（进程级队列）。本仓库 `playwright.config.ts` 改为读取 `PI_WEB_E2E_PORT`（默认 30142）与 `PI_WEB_E2E_DIST`（默认 `.next-e2e`）；仓库 `package.json` 不新增依赖。
- 命令运行：超时默认 15 分钟（`checks` 可带 `timeoutSeconds`，上限 3600），输出只保留最后 64 KiB，结果写入 `dev-tasks/<taskId>/specs/<specId>/checks/<序号>-<kind>.log`；不把输出放进 SSE。
- 子 Agent：`cwd` = 子 worktree；edit/write 工具的目标路径必须在 worktree 内（违者工具报错，不执行）；bash 无法限制，靠提示词说明；实施子 Agent 不得派子 Agent、不得自审；子 Spec 运行上限 200 轮、3600 秒；审查 Agent 只读工具（read/grep/find/ls）。
- 修复轮次：代码审查最多 5 轮修复；第 1–3 轮派原角色（新会话，带报告文件路径），第 4–5 轮思考程度提高一档（`low→medium→high→xhigh`，到顶不变）。5 轮后仍不通过 → `review_failed`，进入“等你处理”。
- 小任务（`size: small`）：不建 worktree，`cwd` = 目标工作区；测试关卡与代码审查相同；最后把 `baseSha..HEAD` 的提交压成一个（`git reset --soft baseSha` + commit），前提是期间目标分支没有其他人提交（`baseSha` 仍是祖先且所有新提交都带本子 Spec 的 `Dev-Task` 尾注），否则保留原提交并记录原因。
- 中断：服务器启动或读取任务时，子 Spec 记录的进行中 jobId 在运行时中不存在 → 状态 `interrupted`（保留 worktree）；重新派发是新的 spawn。
- AGENTS.md：不运行 `next build`；测试只用临时目录、临时 git 仓库与 faux provider；新扩展行为需要 bump `devTasksVersion`（当前 2 → 3）。

## Review Focus

1. 目标工作区有未提交改动时调用合并：拒绝，且不改变任何文件。→ Task 3。
2. 两个并行子 Spec 先后合并、第二个与第一个冲突：第二个变为 `conflict`，目标分支保持第一个合并后的状态，没有半合并残留（无 `MERGE_HEAD`、工作区干净）。→ Task 3。
3. 子 Agent 试图用 write/edit 写 worktree 之外的路径（包括 `../` 与符号链接逃逸）：工具报错，文件不存在。→ Task 4。
4. 服务器重启后，原来“运行中”的子 Spec 在卡片上显示“已中断”，可重新派发，worktree 内已有提交不丢。→ Task 5。
5. 两个子 Spec 同时跑含 `playwright` 的检查：第二个排队等第一个结束，端口与构建目录不同。→ Task 2。

---

## File Structure

```text
server/dev-tasks/
  pipeline.cjs   子 Spec 流水线状态、服务器拥有的字段与转换、关卡判定（canMerge 等）、阶段推导
  run.cjs        命令运行器（超时、输出尾部、日志文件）、端口/目录分配、e2e 串行队列
  gitops.cjs     建 worktree、依赖复用、diff 包、squash 合并/回退/隐藏引用/清理、小任务压缩
lib/pi-subagent-runtime.ts / lib/pi-subagent-extension.ts   cwd 覆盖、写入路径限制、子 Spec 运行上限
lib/dev-tasks-extension.ts      新工具
app/api/development-tasks/route.ts  spec-approve / spec-reject / checks / spec-redispatch-prompt
components/DevTaskCard.tsx、DevTasksTab.tsx     审查列、等你处理项、子 Spec 详情
playwright.config.ts            端口/构建目录读环境变量
```

---

### Task 1: 流水线状态与方案检查命令

**Files:** Create `server/dev-tasks/pipeline.cjs`; Modify `server/dev-tasks/tasks.cjs`（normalizeSpec/normalizeV2 增加字段与状态、stage 推导）、`server/dev-tasks/drafts.cjs`（`plan.checks` 校验、确认时复制）、`server/dev-tasks/index.cjs`、`lib/dev-tasks-types.ts`（镜像）、`components/DevTasksTab.tsx`（确认视图展示 checks，只读）; Test `lib/dev-tasks-pipeline.test.mjs`、`lib/dev-tasks-plan.test.mjs`

**Interfaces:**
- Produces:
  - `SPEC_STATUSES` 扩展为 `pending | preparing | ready | writing_tests | test_review | implementing | reviewing | fixing | ready_to_merge | awaiting_approval | merging | merged | conflict | blocked | interrupted | review_failed | rejected | in_progress | completed`（后两者保留给第一期旧任务）。
  - TaskSpec 新增（均可选、由服务器写）：`worktree {path, branch, baseSha} | null`、`jobs: {role:"implementer"|"codeReviewer", phase:"tests"|"implement"|"fix"|"test_review"|"code_review", jobId, status, startedAt, endedAt?}[]`（上限 50）、`testGate {redSha, redExit, redLog, reviewPassed: boolean} | null`、`reviews: {round, jobId, specAxis:"pass"|"fail"|"unknown", standardsAxis:"pass"|"fail", issues:{id, severity, text, file?, line?}[], at}[]`（上限 6）、`fixRounds: number`、`merge {commitSha, hiddenRef, mergedAt} | null`、`blockedReason?: string`、`checksLog: {kind, file, exit, at}[]`（上限 50）。
  - TaskV2 新增：`targetBranch: string`（确认时取主聊天 cwd 当前分支）、`targetPath: string`（主聊天 cwd 的 realpath）、`checks`（见全局约束）；`stage` 由 `deriveStage(task)` 计算：任一子 Spec 未到 `reviewing` 之后 → `implementation`；全部至少 `reviewing` 且有未合并 → `review`/`merge`（有 awaiting_approval/merging 时 `merge`）；全部 merged/completed → `review`（等用户确认完成）；`completed` → `done`。
  - `pipeline.cjs`：`transition(cwd, taskId, version, specId, event, data) → TaskV2Record`，`event ∈ prepare_started | prepared | prepare_failed | dispatched | job_ended | red_verified | red_failed | test_review_recorded | code_review_recorded | approved | rejected | merge_started | merged | merge_conflict | merge_failed | interrupted`；非法转换 400。`canMerge(task, specId, {targetClean, currentBranch}) → string[]`（缺失项列表，空表示可合并）。`approveSpec(cwd, taskId, version, specId)` / `rejectSpec(..., reason)`：只供 API（by:user，写 decision `kind:"approve"|"reject"`）。
  - `drafts.cjs`：`validatePlan` 接受可选 `checks`（`baseline` 0–10 条、`test` ≤2000 字符、`postMerge` 0–10 条、`install` ≤2000、`timeoutSeconds` 60–3600）；`confirmDraft` 复制 `checks`、记录 `targetBranch`/`targetPath`（由调用方传入：API 用 `git -C <主聊天 cwd> rev-parse --abbrev-ref HEAD`）。
- [ ] Step 1 失败测试：`illegal transitions are 400`、`canMerge lists every missing gate`（逐项：无红灯、审查不通过、单向门无 approve、依赖未合并、目标不干净、分支不对）、`approve/reject only via user functions record decisions`、`deriveStage follows spec statuses`、`plan checks are validated and copied on confirm`、`phase-1 tasks without new fields still load`。
- [ ] Step 2 运行确认失败；Step 3 实现；Step 4 `node --require ./server/test-env.cjs --test lib/dev-tasks-*.test.mjs lib/development-tasks*.test.mjs` 通过；Step 5 Commit `feat: add the spec pipeline state machine and plan checks`

---

### Task 2: 命令运行器与检查隔离

**Files:** Create `server/dev-tasks/run.cjs`; Modify `playwright.config.ts`; Test `lib/dev-tasks-run.test.mjs`

**Interfaces:**
- Produces: `runCheck({cwd, command, kind:"install"|"baseline"|"test"|"postMerge"|"red", taskId, specId, logDir, timeoutSeconds}) → Promise<{exit:number|null, signal:string|null, timedOut:boolean, tail:string, logFile:string, env:{DEV_TASKS_PORT, DEV_TASKS_DIST, DEV_TASKS_TMP}}>`：`spawn("/bin/sh", ["-c", command])`（Windows 用 `cmd /c`），进程组结束，输出尾部 64 KiB，日志文件完整写（单文件上限 8 MiB，超出截断并注明）；`allocatePort(key)`/`releasePort(key)` 进程内表 + `net` 探测可用；命令匹配 `/\b(e2e|playwright)\b/i` 时进入 `globalThis.__devTasksE2EQueue` 串行。
- `playwright.config.ts`：端口取 `process.env.PI_WEB_E2E_PORT ?? 30142`，构建目录 `process.env.PI_WEB_E2E_DIST ?? ".next-e2e"`（同时用于 `PI_WEB_NEXT_DIST_DIR` 与 baseURL/url）。
- [ ] Step 1 失败测试：`captures exit code and tail`、`times out and kills the process group`、`two keys get different ports and dist dirs`、`playwright commands run one at a time`（两个 `sleep 0.3 && echo playwright` 命令总耗时 ≥ 0.6 s，第二个开始时间 ≥ 第一个结束）、`log file written under logDir`。
- [ ] Step 2–4；Step 5 Commit `feat: add an isolated check runner for dev tasks`

---

### Task 3: Git 操作（worktree、diff 包、压缩合并）

**Files:** Create `server/dev-tasks/gitops.cjs`; Test `lib/dev-tasks-gitops.test.mjs`（临时仓库）

**Interfaces:**
- Produces（全部 `execFile git`，`LC_ALL=C`，超时 merge/worktree 5 分钟、其余 10 秒）：
  - `createSpecWorktree({repoRoot, targetBranch, taskId, specId}) → {path, branch, baseSha}`：从 `targetBranch` 当前提交建分支与 worktree；目录已存在 → 409。
  - `linkDependencies({repoRoot, worktree}) → "linked"|"skipped"`（见全局约束）。
  - `diffPackage({cwd, baseSha, head:"HEAD", outFile}) → {file, bytes, commits}`：`git log --oneline` + `--stat` + `diff -U10`，写入文件（上限 4 MiB，截断注明）。
  - `isClean(cwd) → boolean`（`status --porcelain` 为空且无 `MERGE_HEAD`/rebase 标记）、`currentBranch(cwd)`。
  - `squashMerge({targetPath, specBranch, message, hiddenRef}) → {commitSha} | {conflict:true, files:string[]}`：前置 `isClean`；`update-ref hiddenRef <specBranch>`；`merge --squash`；冲突 → `reset --hard <preHead>` 后返回冲突文件；成功 → `commit -m`。
  - `rollbackTo(targetPath, sha)`：`reset --hard sha`（仅供合并后检查失败）。
  - `removeSpecWorktree({repoRoot, path, branch})`：`worktree remove`（不 `--force`）+ `branch -D`；失败抛出带原因。
  - `squashInPlace({cwd, baseSha, trailer, message}) → {commitSha} | {kept:true, reason}`（小任务）。
- [ ] Step 1 失败测试（临时仓库）：`worktree branches from the target branch head`、`dirty target refuses merge and changes nothing`、`squash produces one commit with the trailer and keeps the hidden ref`、`second conflicting spec reports conflict and leaves target clean`（无 MERGE_HEAD）、`rollback restores the pre-merge head`、`remove deletes worktree and branch`、`squashInPlace keeps commits when foreign commits interleave`、`linkDependencies links only with identical lockfiles`。
- [ ] Step 2–4；Step 5 Commit `feat: add git operations for spec worktrees and squash merges`

---

### Task 4: 子 Agent 工作目录与写入限制

**Files:** Modify `lib/pi-subagent-runtime.ts`、`lib/pi-subagent-types.ts`、`lib/pi-subagent-extension.ts`、`lib/tracked-write.ts`（或新建 `lib/write-scope.ts`）; Test `lib/pi-subagent-runtime.test.mjs`、`lib/write-scope.test.mjs`

**Interfaces:**
- Produces: `PiSubagentRequest` 内部字段 `cwd?: string`、`writeRoot?: string`（均不进公开 spawn schema；公开 spawn 改为显式挑选公开字段再调用 `runtime.spawn`）；`timeoutSeconds` 内部上限提高到 3600（公开 schema 仍 1800）；job 记录 `cwd`。`createPiSubagentChild` 用 `options.cwd ?? ctx.cwd` 创建 services/SessionManager/trackedWrite。`installWriteScope(session, root)`：包装内置 edit/write 的执行，`realpath` 解析目标（不存在则解析最近存在的父目录）后必须位于 `realpath(root)` 内，否则返回工具错误 `"只能修改 <root> 内的文件"` 且不执行；SDK 重载后重新安装（沿用 trackedWrite 的重装时机）。
- [ ] Step 1 失败测试：`child runs in the requested cwd`（faux 子 Agent 调 `ls`/`read` 看到 worktree 文件）、`write outside the root is refused`（绝对路径、`../`、指向外部的符号链接三种）、`write inside the root works and is tracked`、`public spawn cannot pass cwd or writeRoot`、`internal timeout up to 3600`。
- [ ] Step 2–4（含既有 `lib/pi-subagent-runtime.test.mjs`）；Step 5 Commit `feat: let managed sub-agents run in a scoped worktree`

---

### Task 5: 扩展工具与流水线编排

**Files:** Modify `lib/dev-tasks-extension.ts`、`lib/rpc-manager.ts`（`devTasksVersion` → 3）、`server/dev-tasks/index.cjs`; Create `lib/dev-tasks-pipeline-tools.ts`（若扩展文件超过 ~400 行则拆分）; Test `lib/dev-tasks-pipeline-tools.test.mjs`（faux provider + 临时仓库）

**Interfaces:**
- Consumes: Task 1–4。
- Produces 工具（均返回最新任务记录摘要与“下一步”提示文字；所有关卡由核心判断）：
  - `dev_task_spec_prepare {taskId, specId}`：依赖未合并 → 409；小任务 → `ready`（不建 worktree，`baseSha` = 目标 HEAD）；否则建 worktree、`linkDependencies`、`checks.install`（如有）、全部 `checks.baseline`；任一失败 → `blocked` + `blockedReason`（含日志路径）。
  - `dev_task_spec_dispatch {taskId, specId, phase:"tests"|"implement"|"fix"|"merge_target", note?(≤4000)}`：按阶段派实施角色（`roles.implementer`，`cwd`/`writeRoot` = worktree 或小任务目标路径，`maxTurns` 200，`timeoutSeconds` 3600，fix 轮次 4–5 提升思考一档），任务文字指向 `dev-tasks/<task>/specs/<spec>/spec.md`、报告文件 `report.md`、本阶段要求（tests：只写测试并单独提交，不写实现；implement：让测试通过并提交；fix：按 `reviews` 最新问题修复；merge_target：在 worktree 内 `git merge <targetBranch>` 解决冲突并提交）；记录 job；返回 `{job}`。
  - `dev_task_spec_job_ended {taskId, specId, jobId}`：主 Agent 等到子 Agent 结束后调用；读取运行时 job 状态写入记录（completed/failed/cancelled/timed_out）。
  - `dev_task_spec_red_check {taskId, specId}`：在 worktree 运行 `checks.test`（`{files}` = 该子 Spec testCases 的 file 去重），要求退出码非 0 → `red_verified`（记录 `redSha` = HEAD）；退出 0 → `red_failed`（提示测试没有先失败）。
  - `dev_task_spec_review {taskId, specId, kind:"tests"|"code"}`：生成 diff 包（tests：`baseSha..redSha`；code：`baseSha..HEAD`）到 `specs/<id>/review-<n>.diff`，派 `roles.codeReviewer`（只读，`cwd` = worktree），任务文字给出 diff 文件、spec.md、AGENTS.md/项目规范路径和输出 JSON 格式（`{specAxis, standardsAxis, issues:[{id,severity,text,file?,line?}]}` 或 tests 审查 `{pass, issues}`）；返回 `{job}`。
  - `dev_task_spec_review_record {taskId, version, specId, kind, result}`：校验并写入 `testGate.reviewPassed` 或 `reviews[]`；代码审查不通过且 `fixRounds < 5` → `fixing`；`=5` → `review_failed`；通过 → 双向门 `ready_to_merge`，单向门 `awaiting_approval`（用户通过后变为 `ready_to_merge`）。
  - `dev_task_spec_merge {taskId, specId}`：核心 `canMerge` 为空才执行；小任务走 `squashInPlace`；否则 `squashMerge` → `checks.postMerge` → 失败 `rollbackTo` + `merge_failed`；冲突 → `conflict`；成功 → `merged` + 删除 worktree/分支。
  - 中断检测：`dev_task_status` 与卡片读取时，对 `jobs` 中 `status:"running"` 但运行时已无此 job 的条目标记 `interrupted`（核心函数 `markInterrupted(cwd, taskId, activeJobIds)`，由扩展传入 `runtime.list()` 中运行中的 id；API 读路径用 `interruptedPiSubagents(mainSessionId)` 判断）。
- Skill（`public/skills/development-tasks/SKILL.md`）新增“实施流水线”一节：每个子 Spec 的工具调用顺序、并行规则（无依赖的子 Spec 可同时准备/派发，受 2 个并发子 Agent 限制）、等待方式、何时停下交给用户（blocked、conflict 需取舍、review_failed、单向门 awaiting_approval）。
- [ ] Step 1 失败测试（faux provider 脚本化实施与审查 Agent、临时仓库、`checks` 用 `node -e` 命令）：`two-way spec goes prepare → tests → red → test review → implement → code review → merge with one squashed commit`；`one-way spec stops at awaiting_approval until approveSpec`；`failing code review loops fix rounds and stops at review_failed after 5`；`red check that passes is rejected`；`interrupted job is detected after runtime restart`；`small task squashes in place`；`merge refuses when target is dirty`。
- [ ] Step 2–4；Step 5 Commit `feat: drive spec worktree pipelines from the dev-tasks extension`

---

### Task 6: API 与界面

**Files:** Modify `app/api/development-tasks/route.ts`、`components/DevTaskCard.tsx`、`components/DevTasksTab.tsx`、`lib/dev-tasks-types.ts`; Test `lib/development-tasks-api.test.mjs`、`lib/dev-tasks-types.test.mjs`

**Interfaces:**
- API PATCH 新动作（同源）：`spec-approve {id, version, specId}`、`spec-reject {id, version, specId, reason}`、`checks {id, version, checks}`（仅当任务缺少 checks 或用户编辑）；GET `?id=&specId=&log=<file>` 读取检查日志（限定在该子 Spec 的 `checks/` 目录，返回最后 64 KiB）、`?id=&specId=&diff=<n>` 读取 diff 包。
- 卡片：审查列显示 `Spec✓/✗ 规范✓/✗`（无审查显示 —）；状态列中文标签（准备中、待写测试、测试审查、实施中、审查中、修复中（第 n 轮）、等你审、合并中、已合并、冲突、受阻、已中断、审查未通过、已驳回）并附 worktree 目录名；“等你处理”增加：单向门待审（“查看并通过”→ 打开侧栏子 Spec 详情）、受阻/冲突/中断/审查未通过（“处理”→ 详情；“继续”→ 在主聊天输入框插入针对该子 Spec 的接续提示，不发送）。
- 侧栏子 Spec 详情：状态时间线（jobs）、测试关卡（红灯提交、日志链接、测试审查结果）、各轮代码审查（双轴 + 问题列表）、检查日志列表、diff 包链接、合并结果；单向门 `awaiting_approval` 时显示“通过”“驳回（填原因）”。
- [ ] Step 1 失败测试：API `spec-approve is same-origin only and records a user decision`、`log reads cannot escape the spec checks folder`；types `status labels cover every SPEC_STATUS`。
- [ ] Step 2–4（含 `tsc`、`lint`）；Step 5 Commit `feat: show spec pipeline progress and approvals in the card and tab`

---

### Task 7: 端到端测试与文档

**Files:** Modify `e2e/development-tasks.spec.ts`、`docs/product/development-tasks.md`、`AGENTS.md`

- [ ] Step 1：e2e（用核心层与 gitops 直接种状态，不调用真实模型）：`card shows review axes, worktree and approval item`、`approving a one-way spec from the tab records the decision`、`blocked spec shows its baseline log`、`interrupted spec offers 继续 which inserts a prompt into the main chat`。
- [ ] Step 2：运行 e2e（`PI_WEB_E2E_PORT` 默认）与全量单测、tsc、lint、`git diff --check`。
- [ ] Step 3：文档：产品说明新增“实施流水线”“关卡”“检查命令与隔离”“小任务”“中断”；AGENTS.md 文件地图加入 `pipeline.cjs`/`run.cjs`/`gitops.cjs`/`write-scope`，维护约束加入合并关卡由服务器强制、子 Agent 写入限制、检查隔离环境变量、`devTasksVersion` 3。
- [ ] Step 4 Commit `test: cover the spec pipeline and document phase 2`

---

### Task 8: 名称与进入方式

**Files:** Modify `public/skills/development-tasks/SKILL.md`、`components/DevTaskCard.tsx`、`components/DevTasksTab.tsx`、`components/AppShell.tsx`（右侧面板“+”菜单项）、`lib/workspace/panel-state.ts`（标签 label）、`docs/product/development-tasks.md`、`e2e/development-tasks.spec.ts`（文案）

**Interfaces / 规则（用户已知的 AI 定）：**
- 界面名称由“开发任务”改为“任务”（标签页、菜单项、卡片 aria-label、文档标题）；目录 `dev-tasks/`、Skill 名 `development-tasks`、API 路径不变。已持久化的旧标签 label 读入时更新为“任务”。
- Skill 的 `description` 与开头改为：任何非琐碎的请求都适用；先判断规模——琐碎请求（单文件小改、问答）直接处理，不建草稿；非琐碎请求先问用户一句“这个要按完整流程走吗（对齐 → 方案评审 → 你确认 → 实施）？”，同意后才 `dev_task_draft_start`。
- [ ] Step 1：更新 e2e 中的文案选择器并运行；Step 2：单测、tsc、lint；Step 3 Commit `feat: rename dev tasks to 任务 and ask before entering the full flow`
