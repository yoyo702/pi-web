# Pi 任务编排 第四期 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 收尾流程：方案里列出的正式文档由一个“文档子 Spec”在全部合并后统一更新（同样经过测试关卡以外的代码审查与合并）；全部合并后做一次整体审查（最强模型，一轮修复上限），通过后用户才能“确认完成”；任务结束时有功能总结与主 Agent 裁定清单，卡片可见。另含第三期遗留修复。

**Architecture:** 沿用第二、三期的核心层状态机与扩展工具。新增子 Spec 种类 `kind: "docs"`（跳过红/绿测试关卡，保留代码审查与合并关卡）；新增任务级整体审查 `finalReview` 记录与角色 `finalReviewer`；新增“裁定”记录（agent 写、用户可见）；`completeTask` 增加整体审查关卡。

**Spec:** `docs/superpowers/specs/2026-12-03-pi-task-orchestration-design.md`（第三节 14；第四节 7“合并与完成”）

## Global Constraints

- 文档子 Spec：方案 `plan.docs` 非空且任务为完整规模（`size:"full"`）时，确认（`confirmDraft`/`confirmRevision`）自动追加合成子 Spec：`id:"docs"`、`kind:"docs"`、标题“更新正式文档”、`dependsOn` = 其余全部子 Spec、`door:"two-way"`（plan 的 docs 条目涉及 `AGENTS.md`/`docs/` 以外路径时按 plan 中显式标注的 door，默认 two-way）、验收项每条 docs 条目一条（`已更新 <path>：<change>`）、`files` = docs 的 path（action modify/create）、无测试用例。小任务（`size:"small"`）不追加（文档条目由该唯一子 Spec 自己写，作者在其 files 中列出）。`plan.docs` 路径必须是主仓库内相对路径且不在 `dev-tasks/` 下（`validatePlan` 校验）。
- docs 子 Spec 流水线：`prepare` → `implement`（实施角色，提示词要求只改列出的文档路径、依据已合并代码核对事实、遵循项目文档写法与 AGENTS.md）→ `code_review`（Spec 轴：文档与合并后代码一致且覆盖每条 docs 条目；规范轴：符合项目文档写法）→ 合并（单个 `docs: …` 提交，规则同其他子 Spec，含 reviewedSha 绑定、clean 检查、锁、postMerge 检查）。**跳过** red check、test review、green check（核心 `DISPATCH`/`canMerge` 对 `kind:"docs"` 不要求 testGate/green）。依赖未全部 merged 时不可派发。
- 整体审查（final review）：所有子 Spec（含 docs）`merged` 后任务进入阶段 `review`；工具 `dev_task_final_review` 派 `finalReviewer` 角色（只读工具，`cwd` = 目标工作区，不改文件），输入：任务需求、各子 Spec spec.md/验收、合并提交列表与 `targetBranch` 上 `baseSha..HEAD` 的整体 diff 包、AGENTS.md。输出 JSON `{verdict: "can_complete"|"cannot_complete"|"fix_then_complete", issues:[{id, severity, text, file?, line?, specId?}]}`，由服务器从 reviewer job 的最终输出解析（同 `parseVerdict` 规则：只认最外层、最后一个、截断拒绝），主 Agent 不能断言。`fix_then_complete`：允许**一轮**修复——主 Agent 用 `dev_task_spec_dispatch phase:"fix"` 对指定子 Spec 或新增修复子 Spec（`kind:"fix"`，依赖全部，走完整关卡）处理后，再审一次；第二次仍非 `can_complete` → 任务 `blocked`，进入“等你处理”。`finalReviewer` 角色：加入 `ROLES`（核心 config、草稿 roles、卡片角色行；默认 null=跟随主聊天；建议默认值提示“最强模型”但不自动选择），旧任务缺该字段按 null。
- 完成关卡：`completeTask` 对有 `targetBranch` 的任务要求最近一次整体审查 `can_complete` 且 `reviewedHead` 等于目标分支当前 HEAD（之后有新提交需重审）；旧任务/无目标分支的任务不受影响。审查记录保存摘要在 task.json（verdict、issue 计数、reviewedHead、jobId、at），问题全文放 `specs/../final-review/round-<n>.json`（沿用第二期审查文件机制）。
- 裁定清单（Rulings）：新增 decision kind `ruling`（by:"agent"）：工具 `dev_task_ruling {taskId, decision(≤300), reason(≤500), cost(≤300)}`；每条记录 `{at, decision, reason, cost}`；上限 100 条（超出拒绝，提示合并措辞）。卡片展开与侧栏显示清单；`summary.md` 模板含“裁定清单”节，由主 Agent 在收尾时用 CLI `write` 写入。用户不能删除，只能阅读。
- 功能总结（summary.md）：不作为强制关卡；卡片 `review` 阶段显示“总结：已写/未写”（`summary.md` 与模板内容不同即视为已写）。Skill 要求主 Agent 在整体审查通过后、提示用户确认完成之前写好 summary.md（最终行为、关键决定、代码入口、验证证据、遗留限制、裁定清单）。
- 通知：任务进入 `review` 且整体审查已通过 → 现有 completed 通知（第三期映射）；整体审查 `cannot_complete`/任务 blocked → failed 通知。沿用 `source:"dev-task"`。
- 核心层只依赖同目录 `./*.cjs` 与 Node 内置；新字段加入 `normalizeV2`/`normalizeSpec` 白名单；`devTasksVersion` 6 → 7；不运行 `next build`；测试只用临时目录/仓库/faux provider；GET 不启动运行时。

## Review Focus

1. 方案有 docs 条目：确认后出现 docs 子 Spec 且在其余子 Spec 全部合并前不可派发。→ Task 2。
2. docs 子 Spec 没有 testGate 却不能绕过代码审查/审批：canMerge 仍要求 reviewedSha 绑定与审查通过。→ Task 2。
3. 整体审查给出 `can_complete` 之后目标分支又有新提交：`completeTask` 拒绝，需要重审。→ Task 3。
4. 整体审查第二次仍不通过：任务 blocked，不再自动派修复。→ Task 3。
5. 裁定清单超过 100 条或同一决定重复提交：拒绝/去重。→ Task 4。

---

### Task 1: 第三期遗留修复

**Files:** `lib/rpc-manager.ts`、`lib/dev-tasks-pipeline-tools.ts`、`lib/dev-tasks-control.ts`、`lib/dev-tasks-wake.ts`、`docs/product/development-tasks.md`、AGENTS.md; Tests（对应 lib/*.test.mjs）
- 唤醒标记在 `agent_start` 时捕获（记录该次运行是否由唤醒启动），`agent_settled` 只按捕获值决定是否抑制普通 completed 通知；测试：唤醒在 settle 间隙成为 owner 时用户运行仍通知。
- `budgetTurns`：在 spawn 前“预留”（进程内按 task 记录在途 spawn 数，spawn 完成/失败后释放），并发派发不超额；测试：两个并行派发剩余 10 次 → 各 ≤ floor(10/2)。
- `cancelTaskJobs`：只有确认作业已结束才算 cancelled，否则列入 `left`；revert 对 `left` 非空一律 409（小任务也一样，删除 `stopped` 豁免）；revert 先校验用户确认的 version，再取消作业，取消后重新读取并要求只有作业状态变化（其他字段与确认版本一致），否则 409；测试。
- cancel/revert 终止的作业不入队普通唤醒（`jobEndedByServer` 对任务已 cancelled/reverted 或作业状态 cancelled 的情况只记录，不 enqueue）；测试。
- 文档中 `devTasksVersion` 当前值改为 7 的位置在 Task 6 统一核对，这里只修已知过期处。
- Commit `fix: close phase 3 gaps in wake attribution, budget reservation and revert`

### Task 2: 文档子 Spec

**Files:** `server/dev-tasks/drafts.cjs`（validatePlan 对 docs、确认时追加合成子 Spec）、`tasks.cjs`（spec `kind` 字段 `code|docs|fix`、白名单）、`pipeline.cjs`（DISPATCH/canMerge 对 docs 跳过 test/red/green）、`lib/dev-tasks-pipeline-tools.ts`（docs 实施提示词、审查提示词、next-step 提示、prepare 对 docs 不要求测试文件）、`lib/dev-tasks-types.ts`、`public/skills/development-tasks/SKILL.md`; Tests `lib/dev-tasks-docs-spec.test.mjs`、`lib/dev-tasks-pipeline-tools.test.mjs`
- 规则见全局约束。`confirmRevision` 同样维护 docs 子 Spec（plan.docs 变化 → docs 子 Spec 变更重置；plan.docs 清空 → docs 子 Spec dropped）。
- Commit `feat: add the documentation sub-spec`

### Task 3: 整体审查与完成关卡

**Files:** `server/dev-tasks/config.cjs`（ROLES 增加 `finalReviewer`）、`drafts.cjs`、`tasks.cjs`（`finalReview` 记录、`completeTask` 关卡、blocked 规则）、`pipeline.cjs`（final_review 事件或独立函数）、`lib/dev-tasks-pipeline-tools.ts`（`dev_task_final_review` 与 `dev_task_final_review_record`，复用 diff 包与 parseVerdict）、`app/api/development-tasks/route.ts`（`draft-roles`/配置接受新角色）、`lib/dev-tasks-types.ts`; Tests `lib/dev-tasks-final-review.test.mjs`
- 规则见全局约束；`kind:"fix"` 子 Spec 的创建用核心函数 `addFixSpec`（agent 可调用经工具，限一个，依赖全部，door 取已有最高）。
- Commit `feat: add the whole-task final review and completion gate`

### Task 4: 裁定清单与总结

**Files:** `server/dev-tasks/tasks.cjs`（rulings 记录与上限）、`lib/dev-tasks-extension.ts`（`dev_task_ruling` 工具）、`server/dev-tasks/drafts.cjs`（summary.md 模板含裁定清单节）、`lib/dev-tasks-types.ts`（`summaryWritten`）、`lib/dev-tasks-notify.ts`（映射）; Tests `lib/dev-tasks-rulings.test.mjs`
- Commit `feat: record the main agent's rulings and track the summary`

### Task 5: 界面

**Files:** `components/DevTaskCard.tsx`、`components/DevTasksTab.tsx`、`components/DevTaskRoles.tsx`（第 5 个角色）、`lib/dev-tasks-types.ts`
- 卡片：docs 子 Spec 行（徽标“文档”）、整体审查行（阶段 `review`：待审/审查中/通过/不通过 + 问题数）、“等你处理”增加整体审查不通过/任务 blocked；展开显示裁定清单与“总结：已写/未写”；`确认完成` 仅在整体审查通过时可点（否则显示原因）。侧栏：整体审查记录（轮次、verdict、问题列表按需读取）、裁定清单、summary.md 链接。
- Commit `feat: show docs spec, final review, rulings and summary state`

### Task 6: Skill、文档、端到端

**Files:** Skill（文档子 Spec、整体审查流程与一轮修复、裁定写法、写 summary.md 的要求与模板节）、`docs/product/development-tasks.md`（收尾流程、关卡、角色、局限）、`AGENTS.md`（新文件/规则、`devTasksVersion` 7 → 同步升级 rpc-manager getter 与 idle-reload 条件）、`e2e/development-tasks.spec.ts`
- e2e：docs 子 Spec 在卡片上出现并显示依赖；整体审查通过后 确认完成 可用/不通过时置灰并显示原因；裁定清单与总结状态显示；手机布局。
- Commit `test: cover the closing flow and document phase 4`
