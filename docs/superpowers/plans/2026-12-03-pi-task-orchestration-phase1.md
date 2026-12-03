# Pi 任务编排 第一期 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把现有“项目本地开发任务”改造成第一期的 Pi 主 Agent 流程：`dev-tasks/` 统一存储与迁移、对齐草稿、作者/评审 Agent 出方案与用例并评审、用户在卡片中确认、方案 B 卡片、角色配置、历史与文档侧栏标签。

**Architecture:** 三层（见设计“实现形态”）。核心层为 `server/dev-tasks/*.cjs`，纯 Node、不依赖 pi-web；Pi 扩展层为 `lib/dev-tasks-extension.ts`（只依赖核心层与 Pi SDK 类型及现有子 Agent 运行时）；pi-web 层为 API 路由、卡片与侧栏标签。确认只能由用户经同源 API 完成，扩展不提供确认工具。

**Tech Stack:** Node CJS + `node:test`、Next.js route handlers、React（CSS Modules）、Pi SDK 0.87.1 inline extension、Playwright。

**Spec:** `docs/superpowers/specs/2026-12-03-pi-task-orchestration-design.md`

**第一期相对设计的调整（实现者照此执行，已向用户说明）：**
- 卡片从“方案评审”阶段开始出现（不是确认后），否则用户看不到“等你确认方案”。对齐阶段仍不出现。
- 确认后的实施由主 Agent 在主工作区按步骤推进并用 CLI 更新进度（沿用现有行为）；测试先行关卡、代码审查、worktree 派发、小任务的自动实施归第二期。
- 不做自动推进；主 Agent 在同一轮内用 `tianforge_subagent_result(waitSeconds)` 等待角色 Agent 结果。

## Global Constraints

- 目录名 `dev-tasks/`，位于主仓库根目录（worktree 经 `git rev-parse --path-format=absolute --git-common-dir` 定位）；非 Git 目录按 cwd。`/dev-tasks/` 写入 `.gitignore`；不 stage、不 commit、不 `git rm`。
- 迁移：旧 `<cwd>/dev-notes/` 只含应用生成内容时整体改名为 `dev-tasks/`；含其他文件或 `dev-tasks/` 已存在时不动，列表 `warnings` 提示。
- 仅 Pi 聊天显示卡片；移除 Claude/Codex 卡片、右上角“任务”按钮和模态面板。
- 创建正式任务只能经用户确认（同源 PATCH `action:"confirm"`）。Pi 扩展与 CLI 都不提供确认入口；删除旧 `create --confirmed` CLI 与 POST 创建。
- 门类：AI 只能把 `two-way` 改为 `one-way`；`one-way → two-way` 只接受用户（API）。
- 单向门子 Spec 的测试用例需要用户逐个通过后才能确认；双向门可跳过。
- 方案评审最多 3 轮；仍未解决的问题作为分歧保留，确认前必须由用户裁决。
- 现有限制沿用：单文件 128 KiB、每项目 200 个任务、ID 正则 `^[a-z0-9][a-z0-9_-]{0,89}$`、API body 256 KiB、写锁与版本（sha256）机制不变。
- 角色：`author`、`reviewer`、`implementer`、`codeReviewer`，每个为 `{provider, model, thinkingLevel}` 或 `null`（= 主聊天当前模型）。
- 角色 Agent 运行上限：`maxTurns` 80、`timeoutSeconds` 1800；普通 `tianforge_subagent_spawn` 仍为 20 轮。
- AGENTS.md：不运行 `next build`；TS 中用 `@/` 别名；测试只用临时目录与 faux provider，不调用真实模型、不碰真实 `~/.pi`、`~/.claude`、`~/.codex`；新 inline 扩展需要 wrapper 版本号触发空闲重载。

## Review Focus

1. 在 linked worktree 中打开的项目：读写都落到主仓库 `dev-tasks/`，且主仓库不在允许根目录时 API 给出明确 403 而不是写到 worktree 里。→ Task 1、Task 5 测试。
2. 同一项目两个 Pi 聊天各有草稿/任务：卡片只显示 `mainSession.id` 等于本聊天的记录。→ Task 8 `devTasksForPiChat` 测试。
3. 两个子 Spec 修改同一文件却没有依赖关系：`plan_ready` 拒绝并指出文件与 Spec。→ Task 3 测试。
4. 迁移遇到用户自建文件、或 `dev-tasks/` 已存在：不移动、给出警告，旧任务仍可读。→ Task 1 测试。
5. 用户打开确认视图后主 Agent 又改了方案：确认返回 409，界面保留用户的选择并提示重新载入。→ Task 5、Task 9 测试。

---

## File Structure

```text
server/dev-tasks/
  fsutil.cjs     从 development-tasks.cjs 抽出：fail/hash/segment/text/safeDirectory/read/atomic/lock/releaseOwned
  root.cjs       存储根解析、迁移、工具安装、.gitignore
  tasks.cjs      v1 旧任务（原逻辑）+ v2 任务读写、子 Spec 更新、门类、完成规则
  drafts.cjs     草稿、方案校验、评审轮次、分歧、确认转任务
  config.cjs     项目角色配置、同模型提醒
  cli.cjs        便携 CLI（被复制到 dev-tasks/tool/）
  index.cjs      聚合导出
server/development-tasks.cjs   改为 `module.exports = require("./dev-tasks/index.cjs")`（保持旧引用）
lib/dev-tasks-types.ts          v2 类型、阶段、标签、筛选、提示词（取代 lib/development-tasks.ts，旧文件删除）
lib/dev-tasks-extension.ts      Pi inline 扩展 tianforge-dev-tasks
lib/pi-subagent-runtime.ts      增加内部 maxTurns
app/api/development-tasks/route.ts  新动作
components/DevTaskCard.tsx (+ .module.css)        Pi 输入框上方方案 B 卡片
components/DevTasksTab.tsx (+ .module.css)        侧栏“开发任务”标签：历史、文档、确认视图
components/DevTaskRoles.tsx                        角色显示与编辑
删除：components/DevelopmentTaskCards.*、components/DevelopmentTasks.*
public/skills/development-tasks/SKILL.md           重写
```

---

### Task 1: 核心层拆分、存储根解析与迁移

**Files:**
- Create: `server/dev-tasks/fsutil.cjs`, `server/dev-tasks/root.cjs`, `server/dev-tasks/tasks.cjs`, `server/dev-tasks/index.cjs`
- Modify: `server/development-tasks.cjs`（变为 re-export）
- Test: `lib/dev-tasks-root.test.mjs`；`lib/development-tasks.test.mjs`（路径从 `dev-notes` 改为 `dev-tasks`，删除依赖 `create --confirmed` 的用例，改用测试内 `seedTask(cwd, task)` 直接写 v1 记录）

**Interfaces:**
- Produces（`root.cjs`）:
  - `resolveRoot(cwd: string, { create?: boolean }) → { cwd: string, base: string, directory: string, exists: boolean, git: boolean, warnings: string[] }`：`base` 为主仓库根（Git）或 realpath(cwd)；`directory = base + "/dev-tasks"`；`create` 时执行迁移。
  - `install(root) → { directory, skillPaths: string[] }`：安装 `dev-tasks/SKILL.md`、`dev-tasks/task.cjs`（一行 shim：`require("./tool/cli.cjs")`）、`dev-tasks/tool/*.cjs`（核心层全部文件）、`<cwd>/.agents/skills/development-tasks/SKILL.md`、`<cwd>/.claude/skills/development-tasks/SKILL.md`；沿用现有托管标记与“用户改过不覆盖”规则（每个文件单独判断）；`.gitignore` 规则改为 `/dev-tasks/`（写在 `base` 的 `.gitignore`），原有 `/dev-notes/` 行保留。
  - `migrate(cwdReal: string, directory: string) → string | null`：返回警告文字或 null。
- Produces（`fsutil.cjs`）：原 `development-tasks.cjs` 内同名内部函数原样导出：`fail, hash, missing, segment, text, safeDirectory, read, atomic, lock`。
- Produces（`index.cjs`）：保持旧导出名 `list, update, readDocument, writeDocument, linkSession, prepare, setup`，`create` 不再导出。

- [ ] **Step 1: 写失败测试 `lib/dev-tasks-root.test.mjs`**
  - `resolves a linked worktree to the main repository`：临时仓库提交一次后 `git worktree add ../wt -b wt`；`resolveRoot(wt).directory === realpath(main)/dev-tasks`，`git === true`。
  - `uses the cwd outside Git`：非仓库目录 → `directory === realpath(cwd)/dev-tasks`，`git === false`。
  - `migrates an app-managed dev-notes folder`：用旧 `install` 产物（托管 `SKILL.md`、`task.cjs`）+ 一个合法 v1 任务目录 + `.write.lock` 残留以外的内容 → `resolveRoot(cwd,{create:true})` 后 `dev-notes` 不存在、`dev-tasks/<id>/task.json` 存在、`warnings` 为空。
  - `leaves dev-notes with user files in place`：额外放 `dev-notes/mine.txt` → 不移动；`warnings[0]` 含 `dev-notes`。
  - `does not migrate when dev-tasks already exists`：两者都存在 → 不移动、有警告。
  - `refuses tracked dev-tasks files`：`git add -f dev-tasks/x` 后 `install` 抛出 `status === 409`。
- [ ] **Step 2: 运行确认失败**
  Run: `node --require ./server/test-env.cjs --test lib/dev-tasks-root.test.mjs`
  Expected: FAIL（`Cannot find module '../server/dev-tasks/root.cjs'`）
- [ ] **Step 3: 拆分 `fsutil.cjs` / `tasks.cjs`（原 v1 逻辑原样搬迁），实现 `root.cjs`**
  - 主仓库：`git --no-optional-locks -C cwd rev-parse --path-format=absolute --git-common-dir`（3 s 超时）；结果以 `/.git` 结尾取其父目录，否则（bare/子模块等）退回 `rev-parse --show-toplevel`；命令失败视为非 Git。
  - 迁移判定“全是应用生成”：每个条目属于以下之一：托管且未改的 `SKILL.md`/`task.cjs`；能被 v1 `normalize` 通过的任务目录；`.write.lock`/`.write-reclaim.lock`/`.confirmed-plan.json`/`.create-*` 临时项。满足则 `renameSync(dev-notes, dev-tasks)` 后重新 `install`。旧 worktree 内的 `dev-notes/`（cwd ≠ base 时）只警告不迁移。
- [ ] **Step 4: 更新 `lib/development-tasks.test.mjs` 路径并运行两套测试**
  Run: `node --require ./server/test-env.cjs --test lib/dev-tasks-root.test.mjs lib/development-tasks.test.mjs`
  Expected: PASS
- [ ] **Step 5: Commit** `git commit -m "refactor: move development task storage to dev-tasks at the main repository"`

---

### Task 2: 角色配置与草稿

**Files:**
- Create: `server/dev-tasks/config.cjs`, `server/dev-tasks/drafts.cjs`（本任务只含草稿生命周期部分）
- Test: `lib/dev-tasks-drafts.test.mjs`

**Interfaces:**
- Produces（`config.cjs`）:
  - `ROLES = ["author","reviewer","implementer","codeReviewer"]`
  - `readConfig(cwd) → { roles: Record<Role, RoleModel|null>, version: string }`（文件 `dev-tasks/config.json`，不存在时全部 `null`，`version:"missing"`）
  - `writeConfig(cwd, roles, version) → 同上`（版本冲突 409；`RoleModel = {provider:string≤200, model:string≤200, thinkingLevel: "off"|"minimal"|"low"|"medium"|"high"|"xhigh"|"max"}`）
  - `sameModelWarning(roles, main: RoleModel) → string | null`：把 `null` 解析为 `main` 后，`author` 与 `reviewer` 的 provider、model、thinkingLevel 全相同时返回 `"评审与作者使用相同模型和思考程度，评审可能缺少独立视角"`。
- Produces（`drafts.cjs`）:
  - `DRAFT_STATES = ["aligning","planning","reviewing","awaiting_confirmation","confirmed","abandoned"]`
  - `startDraft(cwd, { title, mainSession:{engine:"pi", id} }) → DraftRecord`：ID 规则同任务（日期-slug-8 位）；建 `dev-tasks/drafts/<id>/draft.json` 与空模板 `draft.md`（标题“决策 / 待定问题 / 术语 / 非目标”）；`roles` 复制自 `readConfig`。
  - `DraftRecord = { schemaVersion:1, id, title, state, mainSession, roles, taskId?: string, createdAt, updatedAt, version }`
  - `listDrafts(cwd) → DraftRecord[]`、`loadDraft(cwd, id) → DraftRecord`
  - `setDraftState(cwd, id, version, state)`：只允许 `aligning→planning→reviewing→awaiting_confirmation`、`reviewing→planning`（打回）、任意未确认状态→`abandoned`；`confirmed` 只能由 Task 3 的 `confirmDraft` 设置，否则 400。
  - `setDraftRoles(cwd, id, version, roles)`
  - `abandonDraft` = `setDraftState(..., "abandoned")`，并删除 `drafts/<id>`。

- [ ] **Step 1: 写失败测试**
  - `config defaults to the main chat model`：`readConfig` → 四个角色均为 `null`。
  - `config rejects stale versions`：两次以同一旧版本写 → 第二次 409。
  - `same model warning only when author and reviewer match`：`{author:null, reviewer:null}` + main → 返回提醒；reviewer 的 `thinkingLevel` 不同 → `null`。
  - `drafts start in aligning with copied roles and the main session`。
  - `drafts cannot be confirmed through setDraftState`：→ 400。
  - `abandon removes the draft folder`。
- [ ] **Step 2: 运行确认失败** Run: `node --require ./server/test-env.cjs --test lib/dev-tasks-drafts.test.mjs` Expected: FAIL（模块不存在）
- [ ] **Step 3: 实现**（全部写入经 `lock` + `atomic`，版本为文件 sha256，沿用 fsutil）
- [ ] **Step 4: 运行确认通过** Expected: PASS
- [ ] **Step 5: Commit** `git commit -m "feat: add development task drafts and role configuration"`

---

### Task 3: 方案校验、评审轮次、确认转任务、v2 任务

**Files:**
- Modify: `server/dev-tasks/drafts.cjs`, `server/dev-tasks/tasks.cjs`
- Test: `lib/dev-tasks-plan.test.mjs`

**Interfaces:**
- Consumes: Task 2 `loadDraft`, `setDraftState`。
- Produces（方案文件 `dev-tasks/drafts/<id>/plan.json`，由作者 Agent 写）:
  ```text
  Plan { schemaVersion:1, size:"small"|"full", specs: PlanSpec[1..20],
         conflicts: {path, specIds:string[], note}[], docs: {path, change}[] }
  PlanSpec { id(segment), title≤120, position≤500, goal≤4000, scope≤4000,
             acceptance: string[1..50](≤500), steps: string[1..100](≤500),
             files: {path, action:"create"|"modify"|"test"}[], interfaces:{consumes:string[], produces:string[]},
             constraints:string[], reviewFocus:string[], door:"one-way"|"two-way", doorReason≤500,
             dependsOn:string[], testCases: TestCase[1..100] }
  TestCase { id(segment), acceptance:number(索引), given, when, then (各≤500), kind:"unit"|"api"|"browser", file≤300 }
  ```
- Produces（函数）:
  - `validatePlan(plan) → string[]`（错误列表，空即合法）：字段与长度；`size==="small"` ⇔ 恰好 1 个 spec；`dependsOn` 指向存在的 id 且无环；每条 acceptance 至少被一个 testCase 引用；两个 spec 的 `files` 中同一 `path` 都为 create/modify 时必须存在传递依赖，否则错误 `"<path> 被 <a> 与 <b> 同时修改但没有先后依赖"`。
  - `recordReview(cwd, draftId, version, { round:1|2|3, verdicts:{issueId, resolved:boolean}[], issues:{id, severity:"critical"|"important"|"minor", target:"plan"|"tests", specId?, text}[], replies?:{issueId, action:"changed"|"rebutted", note}[] }) → DraftRecord`：写 `drafts/<id>/review.json`（累积所有轮次）；`round` 必须等于上一轮+1，>3 返回 400。
  - `planReady(cwd, draftId, version) → { draft: DraftRecord, errors: string[], disputes: Dispute[] }`：`errors` 非空时不改状态；否则计算 `Dispute{ id:issueId, severity, text, lastReply? }` = 最终未解决的 critical/important 问题，状态置 `awaiting_confirmation`。
  - `confirmDraft(cwd, draftId, version, { doors: Record<specId, door>, approvedTestCases: Record<specId, true>, rulings: Record<disputeId, string> }) → TaskV2Record`：状态必须为 `awaiting_confirmation`（否则 409）；每个最终为 `one-way` 的 spec 必须在 `approvedTestCases`；每个 dispute 必须有非空 ruling；然后在锁内创建 `dev-tasks/<taskId>/`：`task.json`（v2）、`requirements.md`（复制 `draft.md`）、`plan-review.md`（由 review.json 与 rulings 渲染）、`specs/<specId>/spec.md`（由 PlanSpec 渲染）、`research.md`/`progress.md`/`summary.md` 模板；草稿置 `confirmed` 并写 `taskId`。`decisions` 记录每项用户门类改动、测试用例通过与裁决，`by:"user"`。
  - `TaskV2 { schemaVersion:2, id, title, status(沿用五种), stage:"implementation"|"done", mainSession, size, roles, specs: TaskSpec[], decisions:{at, kind:"door"|"tests"|"ruling"|"confirm", specId?, detail, by:"user"|"agent"}[], createdAt, updatedAt }`
  - `TaskSpec { id, title, door, doorSetBy:"ai"|"user", dependsOn, status:"pending"|"in_progress"|"completed"|"blocked", steps: DevelopmentTaskStep[], checklist:{id,text,done}[], testCases: TestCase[] }`
  - `updateSpec(cwd, taskId, version, specId, patch:{status?, steps?, checklist?}, by:"agent"|"user") → TaskV2Record`：沿用 v1 规则（改文字的验收项取消勾选、改名步骤回到 pending）；全部 spec completed 且验收全勾 → 任务可置 `completed`/`stage:"done"`。
  - `setSpecDoor(cwd, taskId, version, specId, door, by)`：`by==="agent"` 且目标为 `two-way` → 403 `"只有用户可以把单向门降为双向门"`；写入 decisions。
  - `tasks.cjs` 的 `list(cwd)` 返回 `{ cwd, directory, initialized, tasks: (V1|V2)[], drafts: DraftRecord[], warnings }`。

- [ ] **Step 1: 写失败测试**（`plan(overrides)` 生成合法两 spec 方案的工厂）
  - `valid plan has no errors`
  - `small size requires exactly one spec`
  - `uncovered acceptance is an error`（删除引用索引 1 的用例 → 错误含 `acceptance`）
  - `shared file without dependency is an error`（两 spec 都 modify `lib/a.ts`、无 dependsOn → 错误文本含 `lib/a.ts`）；加上 `dependsOn` → 无错误
  - `dependency cycles are errors`
  - `fourth review round is rejected`
  - `planReady keeps unresolved important issues as disputes`
  - `confirm requires one-way test approvals and rulings`（缺任一 → 400；补齐 → 生成 `task.json` v2、`specs/<id>/spec.md`、`plan-review.md`，草稿 `confirmed` 且带 `taskId`）
  - `confirm with a stale draft version is 409`
  - `agent cannot downgrade a door`；`user can downgrade a door and it is recorded`
  - `completing all specs completes the task`
- [ ] **Step 2: 运行确认失败** Run: `node --require ./server/test-env.cjs --test lib/dev-tasks-plan.test.mjs` Expected: FAIL
- [ ] **Step 3: 实现上述函数**（渲染 Markdown 用简单模板；128 KiB 限制同样适用）
- [ ] **Step 4: 运行确认通过** Expected: PASS
- [ ] **Step 5: Commit** `git commit -m "feat: validate reviewed plans and convert confirmed drafts into tasks"`

---

### Task 4: 便携 CLI

**Files:**
- Create: `server/dev-tasks/cli.cjs`
- Modify: `server/dev-tasks/root.cjs`（安装时复制）
- Test: `lib/dev-tasks-cli.test.mjs`

**Interfaces:**
- Consumes: Task 1–3 导出。CLI 的 cwd 默认值改为 `path.dirname(path.dirname(__dirname))`（`dev-tasks/tool/cli.cjs` → 项目根），`--cwd` 可覆盖。
- Produces（子命令，输出 JSON）：`show ID`、`read ID DOC`、`write ID DOC --file F --version V`、`update ID --version V [--file F] [--status S] [--next T]`（v1）、`check ID ITEM --version V --done true|false`（v1）、`draft-start --title T --session PI_ID`、`draft-show ID`、`draft-state ID --version V --state S`、`review ID --version V --file F`、`plan-ready ID --version V`、`spec-update TASK SPEC --version V --file F`、`spec-door TASK SPEC --version V --door one-way`。**没有** confirm、create 子命令；`spec-door` 固定 `by:"agent"`。

- [ ] **Step 1: 写失败测试**：安装后 `spawnSync(node, ["dev-tasks/task.cjs", ...])`：
  - `draft-start then plan-ready reports validation errors as JSON`（无 plan.json → exitCode 0，`errors[0]` 含 `plan.json`）
  - `spec-door cannot downgrade`（先确认一个任务（测试直接调核心 `confirmDraft`），再 `spec-door ... --door two-way` → exitCode 1，stderr 含 `只有用户`）
  - `there is no confirm or create command`（→ exitCode 1，stderr 含 `Unknown command`）
  - `works from a linked worktree`（在 worktree cwd 运行主仓库安装的 `task.cjs` 并 `--cwd <wt>` → 读到同一草稿）
- [ ] **Step 2: 运行确认失败** Run: `node --require ./server/test-env.cjs --test lib/dev-tasks-cli.test.mjs` Expected: FAIL
- [ ] **Step 3: 实现 CLI**（解析方式沿用旧 `option(name)`）
- [ ] **Step 4: 运行确认通过** Expected: PASS
- [ ] **Step 5: Commit** `git commit -m "feat: add dev-tasks portable CLI without a confirmation path"`

---

### Task 5: API 路由

**Files:**
- Modify: `app/api/development-tasks/route.ts`
- Test: `lib/development-tasks-api.test.mjs`（重写用例，沿用 `req()` 与 `allowFileRoot` 夹具）

**Interfaces:**
- Consumes: 核心层 `index.cjs`（在 index 中补充导出 Task 2–3 函数）。
- Produces：
  - `GET ?cwd=` → `{cwd, directory, initialized, tasks, drafts, warnings}`；`GET ?cwd=&id=&document=` 不变；新增 `GET ?cwd=&draftId=` → `{draft, plan: Plan|null, review, disputes}`；`GET ?cwd=&config=1` → `readConfig`。
  - `PATCH`（同源 + JSON，不变）新增 `action`：`"setup"`（不变）、`"confirm" {draftId, version, doors, approvedTestCases, rulings}` → `{task}`、`"spec-door" {id, version, specId, door}`（`by:"user"`）→ `{task}`、`"draft-roles" {draftId, version, roles}` → `{draft}`、`"config" {roles, version}` → `{config}`、`"abandon" {draftId, version}` → `{ok:true}`；保留文档写入与 v1 `update`。
  - `POST` 删除（返回 405）。
  - 授权：`cwdOf` 之外，对 `resolveRoot(cwd).base` 也做 `isExistingFilePathAllowed`，不允许 → 403 `"请先打开主仓库 <base>"`。

- [ ] **Step 1: 写失败测试**
  - `POST is no longer accepted`（405）
  - `confirm creates the task only through same-origin PATCH`（无 Origin 同源头 → 403；同源 → 200 且 `task.schemaVersion === 2`）
  - `confirm with a stale version returns 409 and leaves the draft awaiting confirmation`
  - `worktree cwd whose main repository is not allowed returns 403`（只 `allowFileRoot(wt)`）
  - `user door downgrade is accepted and recorded`
  - `config round-trips with version conflicts`
- [ ] **Step 2: 运行确认失败** Run: `node --require ./server/test-env.cjs --test lib/development-tasks-api.test.mjs` Expected: FAIL
- [ ] **Step 3: 实现路由**
- [ ] **Step 4: 运行确认通过** Expected: PASS
- [ ] **Step 5: Commit** `git commit -m "feat: expose draft confirmation, doors and roles through the tasks API"`

---

### Task 6: Pi 扩展 `tianforge-dev-tasks` 与角色运行

**Files:**
- Create: `lib/dev-tasks-extension.ts`
- Modify: `lib/pi-subagent-runtime.ts`（`PiSubagentRequest` 增加内部字段 `maxTurns?: number`，上限 200，默认 20；第 148 行常量改为 `args.maxTurns ?? 20`；**不**加入 `tianforge_subagent_spawn` 的公开参数 schema）、`lib/rpc-manager.ts`（注册扩展；新增 `get devTasksVersion(): number { return 1; }` 并加入第 1503 行的重载条件）
- Test: `lib/dev-tasks-extension.test.mjs`

**Interfaces:**
- Consumes: 核心层（`require("@/server/dev-tasks/index.cjs")`）；`PiSubagentRuntime.spawn(args, ctx, signal)`；`sameModelWarning`。
- Produces: `createDevTasksExtension(runtime: PiSubagentRuntime, sessionId: () => string): InlineExtension`，`name: "tianforge-dev-tasks"`、`hidden: true`。工具（参数均 `additionalProperties:false`）：
  - `dev_task_draft_start {title}` → `{draft}`（`mainSession = {engine:"pi", id: sessionId()}`，cwd 用 `ctx.cwd`）
  - `dev_task_status {draftId?|taskId?}` → 草稿/方案/评审/任务的当前磁盘状态（给“每轮先读状态”用）
  - `dev_task_draft_state {draftId, version, state}`
  - `dev_task_run_role {draftId, role:"author"|"reviewer", task(≤16000)}` → `{job, warning: string|null}`：从草稿 `roles[role]` 取模型（`null` 用 `ctx.model`/`ctx.thinkingLevel`），调用 `runtime.spawn({agent: role==="author"?"方案作者":"方案评审", task, provider, model, thinkingLevel, maxTurns:80, timeoutSeconds:1800}, ctx, signal)`
  - `dev_task_plan_review_record {draftId, version, round, verdicts, issues, replies?}` → `recordReview`
  - `dev_task_plan_ready {draftId, version}` → `planReady`
  - `dev_task_spec_update {taskId, version, specId, patch}` → `updateSpec(..., "agent")`
  - `dev_task_spec_door {taskId, version, specId, door}` → `setSpecDoor(..., "agent")`
  - 不提供任何确认/创建工具。`promptGuidelines` 一句：“确认只能由用户在卡片中完成；不要声称任务已确认。”

- [ ] **Step 1: 写失败测试**（faux provider，模式同 `lib/pi-subagent-runtime.test.mjs` 第 140–180 行；临时 `PI_CODING_AGENT_DIR`、`PI_WEB_SUBAGENTS_DIR`）
  - `run_role spawns the reviewer with the configured model and thinking`：草稿 roles.reviewer 指向第二个 faux 模型 → job 的 `model` 为该模型；`warning === null`
  - `run_role warns when author and reviewer resolve to the same model`
  - `role runs allow more than 20 turns`：faux 子 Agent 连续 25 次工具调用后完成 → 状态 `completed`；普通 `tianforge_subagent_spawn` 同脚本 → 第 20 轮停止（既有行为）
  - `no tool can confirm a draft`：遍历注册的工具名，不含 `confirm`/`create`
  - `spec_door refuses downgrade`
- [ ] **Step 2: 运行确认失败** Run: `node --require ./server/test-env.cjs --test lib/dev-tasks-extension.test.mjs` Expected: FAIL
- [ ] **Step 3: 实现扩展与运行时改动，在 `rpc-manager.ts` 第 1647 行数组中 `createPiSubagentExtension(...)` 之后加入 `createDevTasksExtension(subagents, () => sessionManager.getSessionId())`**
- [ ] **Step 4: 运行新测试与 `lib/pi-subagent-runtime.test.mjs`** Expected: PASS
- [ ] **Step 5: Commit** `git commit -m "feat: add the dev-tasks Pi extension with role-based author and reviewer runs"`

---

### Task 7: Skill 与提示词

**Files:**
- Modify: `public/skills/development-tasks/SKILL.md`（重写）
- Create: `lib/dev-tasks-types.ts`（v2 类型镜像 Task 3、`DEV_TASK_STAGES`、标签、`devTaskContinuePrompt(task)`、`devTaskPlanningPrompt()`）。旧 `lib/development-tasks.ts` 暂时保留（仍被 AppShell 与旧组件引用），在 Task 9 删除
- Test: `lib/dev-tasks-types.test.mjs`；`lib/development-tasks.test.mjs` 中 Skill 发现用例（`loadSkillsFromDir`）改为读 `dev-tasks/SKILL.md` 与 `.agents/skills/...`

**Interfaces:**
- Produces: `DEV_TASK_STAGES = ["aligning","reviewing","confirming","implementation","review","merge","docs","done"]`，`DEV_TASK_STAGE_LABELS`（对齐、方案评审、确认、实施、审查、合并、文档、完成）；`stageOf(record: DraftRecord | TaskV2Record): DevTaskStage`（`aligning→aligning`、`planning|reviewing→reviewing`、`awaiting_confirmation→confirming`、v2 `stage`）。
- Skill 必含规则（逐条写成祈使句）：
  1. 对齐：每条消息只问一个问题；能从代码查的先查；开始即 `dev_task_draft_start`，决策随时写入 `draft.md`，每条标“用户定/AI 定”。
  2. 对齐结束：派一个评审角色读草稿只找“猜错会影响结果”的缺口，合成一轮提问。
  3. 方案：`dev_task_draft_state planning` → `dev_task_run_role author`，任务里给出 plan.json 的完整字段说明与写入路径；用 `tianforge_subagent_result(waitSeconds:30)` 等待。
  4. 评审：`reviewing` → `run_role reviewer`（不给作者思考过程）；把评审结果用 `dev_task_plan_review_record` 记录；把问题交回作者修改或反驳；最多 3 轮。
  5. `dev_task_plan_ready`：有 errors 交回作者；成功后告诉用户“请在卡片中确认”，**不得**声称已确认。
  6. 每轮开始先 `dev_task_status`，不依赖聊天记忆。
  7. 确认后：按 spec 依赖顺序在主工作区实施，用 `dev_task_spec_update` 更新步骤与验收；验收只凭证据勾选；门类只能升级。
  8. 不提交 `dev-tasks/`，不推送。
- [ ] **Step 1: 写失败测试**：`stageOf` 映射表测试；`devTaskContinuePrompt` 含 `dev-tasks/<id>/task.json` 与 `dev_task_status`。
- [ ] **Step 2: 运行确认失败** Run: `node --require ./server/test-env.cjs --test lib/dev-tasks-types.test.mjs` Expected: FAIL
- [ ] **Step 3: 实现类型/提示词，重写 Skill**
- [ ] **Step 4: 运行通过；Skill 格式校验**：`node --require ./server/test-env.cjs --test lib/dev-tasks-types.test.mjs lib/development-tasks.test.mjs` Expected: PASS
- [ ] **Step 5: Commit** `git commit -m "feat: rewrite the development-tasks skill for drafts, roles and plan review"`

---

### Task 8: Pi 输入框上方卡片（方案 B）与角色显示

**Files:**
- Create: `components/DevTaskCard.tsx`, `components/DevTaskCard.module.css`, `components/DevTaskRoles.tsx`
- Modify: `components/ChatWindow.tsx`（第 953、1035 行替换为 `<DevTaskCard cwd=… sessionId={sessionIdRef.current} active={active} />`）、`components/agents/claude/ClaudeChatPanel.tsx`（删除第 3、54、468 行相关）、`components/agents/codex/CodexChatPanel.tsx`（删除第 3、84、455 行相关，保留 `SubAgentStatusBar`）、`lib/workspace/tabs.ts`（删除 `developmentTaskId` 字段；`tab-kinds.ts` 的 parse 忽略旧字段即可）、`components/workspace/tab-views.tsx`
- Delete: `components/DevelopmentTaskCards.tsx`, `components/DevelopmentTaskCards.module.css`
- Test: `lib/dev-tasks-types.test.mjs` 增加 `devTasksForPiChat`；e2e 见 Task 10

**Interfaces:**
- Consumes: `GET /api/development-tasks?cwd=`；`stageOf`；`WorkspaceActions.openDevelopmentTask(cwd, target?: {taskId?: string; draftId?: string})`（Task 9 提供）。
- Produces: `devTasksForPiChat(list, sessionId): { draft: DraftRecord|null, task: TaskV2Record|null }`（放在 `lib/dev-tasks-types.ts`）：只取 `mainSession.engine==="pi" && id===sessionId`；草稿取状态为 `planning|reviewing|awaiting_confirmation` 的最新一个；任务取未完成的最新一个；两者都有时显示任务。
- 卡片内容（自上而下，草图 B）：标题行（标题 + “历史任务 · 文档”按钮 → `openDevelopmentTask(cwd)`）；角色行 `<DevTaskRoles>`（四个角色的“模型 · 思考”，`null` 显示“跟随主聊天”；点击展开就地编辑，选项来自 `/api/models` 的 `modelList`，保存走 `draft-roles`；附“设为项目默认”走 `config`；显示 `sameModelWarning`）；阶段条（8 段，当前高亮）；“等你处理”区（草稿 `awaiting_confirmation` 时“方案待你确认 → 查看并确认”，打开 `openDevelopmentTask(cwd,{draftId})`）；子 Spec 表格（草稿阶段读 plan 的 specs，任务阶段读 task.specs）：名称、步骤进度条、两轴审查列（第一期显示“—”）、门类徽标、状态。限高 + 内部滚动；`max-width: 640px` 时默认折叠为一行摘要（标题 · 阶段 · 等你处理数）。刷新机制沿用现有 5 s 可见轮询与 focus/online/visibilitychange、单在途请求。
- [ ] **Step 1: 写失败测试** `devTasksForPiChat ignores other chats and finished tasks`、`prefers the active task over a confirmed draft`
- [ ] **Step 2: 运行确认失败**
- [ ] **Step 3: 实现组件并替换三处引用**
- [ ] **Step 4: 运行** `node --require ./server/test-env.cjs --test lib/dev-tasks-types.test.mjs` 与 `node_modules/.bin/tsc --noEmit` Expected: PASS、无类型错误
- [ ] **Step 5: Commit** `git commit -m "feat: show the main agent task card above the Pi composer only"`

---

### Task 9: 侧栏“开发任务”标签（历史、文档、确认视图），移除按钮与模态面板

**Files:**
- Create: `components/DevTasksTab.tsx`, `components/DevTasksTab.module.css`（由 `components/DevelopmentTasks.tsx` 的列表与文档编辑部分改造，去掉模态、跨工具接续）
- Modify: `lib/workspace/tabs.ts`（新增 `DevTasksTab extends TabBase { kind: "dev-tasks"; taskId?: string; draftId?: string }`，并入 `SideTab`；`DEV_TASKS_TAB_ID = "dev-tasks"`）、`lib/workspace/tab-kinds.ts`（`"dev-tasks": { kind, slot:"side", parse }`）、`lib/workspace/panel-state.ts`（`SideAction` 增加 `{ type:"openDevTasks"; taskId?: string; draftId?: string }`：已存在则更新 target 并激活，`open:true`）、`components/workspace/tab-views.tsx`、AppShell SidePanel `renderTab` 分支、`components/TabBar.tsx` 图标分支、`components/workspace/WorkspaceActions.tsx`（`openDevelopmentTask(cwd: string, target?: {taskId?: string; draftId?: string}): void`）、`components/AppShell.tsx`（删除第 1620 行按钮、第 195–197 行状态、第 1823–1856 行模态与 toast、`active && !developmentTasksCwd` 条件、Claude/Codex 的 handoff 与 `associateDevelopmentTask` 调用；`openDevelopmentTask` 改为激活项目后 `dispatchSide({type:"openDevTasks", ...target})`）
- Delete: `components/DevelopmentTasks.tsx`, `components/DevelopmentTasks.module.css`, `lib/development-tasks.ts`（此时已无引用；`rg "lib/development-tasks\"|@/lib/development-tasks" components app lib hooks` 应无结果）
- Test: `lib/workspace/panel-state.test.mjs` 增加用例

**Interfaces:**
- Consumes: Task 5 API；Task 7 类型。
- 确认视图（`draftId` 且状态 `awaiting_confirmation`）：依次显示方案概要（size、冲突表、docs）、每个 spec（目标、范围、Files、Interfaces、门类下拉、测试用例列表；`one-way` spec 的每个用例需勾选“通过”，全部勾选才算该 spec 通过）、评审记录（按轮次）、分歧（每条必填裁决文本）。底部“确认方案”按钮：满足条件才可点；提交 `confirm`；409 时保留全部选择、显示“方案已被更新，重新载入后核对”并提供“重新载入”（只刷新方案，不清空已填裁决中仍匹配的项）。确认成功后向 Pi 输入框插入 `devTaskContinuePrompt(task)`（复用 AppShell 现有 `chatInputRef.current.prependText`，不发送）。另有“放弃草稿”（二次确认，`abandon`）。
- 历史/文档视图：任务与草稿列表、v1/v2 详情、四份文档 + `plan-review.md` 阅读与编辑（沿用现有版本冲突保护）、v2 spec 门类修改（`spec-door`，`by:user`）。
- [ ] **Step 1: 写失败测试** `openDevTasks adds one side tab and retargets it`（两次 dispatch → 仍只有一个 `dev-tasks` 标签，`draftId` 为第二次的值，`open === true`）
- [ ] **Step 2: 运行确认失败** Run: `node --require ./server/test-env.cjs --test lib/workspace/panel-state.test.mjs` Expected: FAIL
- [ ] **Step 3: 实现**
- [ ] **Step 4: 运行通过 + `node_modules/.bin/tsc --noEmit` + `npm run lint`** Expected: PASS
- [ ] **Step 5: Commit** `git commit -m "feat: replace the tasks dialog with a dev-tasks side tab and confirmation view"`

---

### Task 10: 端到端测试与文档

**Files:**
- Modify: `e2e/development-tasks.spec.ts`（重写）、`docs/product/development-tasks.md`、`AGENTS.md`（File Map 中 development-tasks 相关行与“Project-local development tasks”段落）、`docs/prd/index.md`、`docs/product/index.md`

**Interfaces:**
- Consumes: 全部前序任务。e2e 只用临时项目与模拟接口（沿用现有 spec 的夹具方式），不调用真实模型；用核心层直接种草稿/方案。
- [ ] **Step 1: 写 e2e 用例**
  - `card appears only in the owning Pi chat from plan review onward`（同项目另一 Pi 会话不显示；Claude/Codex 面板无卡片；顶部无“任务”按钮）
  - `confirmation requires one-way test approvals and dispute rulings, then inserts a continuation draft`
  - `stale confirmation keeps choices and offers reload`
  - `roles show the main chat default and warn when reviewer equals author`
  - `history tab lists legacy and new tasks and edits documents`
  - `mobile collapses the card and keeps the composer in view`（mobile-chromium）
- [ ] **Step 2: 运行**
  Run: `PI_CODING_AGENT_DIR=/tmp/pi-web-devtasks-e2e-pi CODEX_HOME=/tmp/pi-web-devtasks-e2e-codex CLAUDE_CONFIG_DIR=/tmp/pi-web-devtasks-e2e-claude node_modules/.bin/playwright test e2e/development-tasks.spec.ts --project=chromium --project=mobile-chromium`
  Expected: 全部通过
- [ ] **Step 3: 更新文档**：产品说明改为新流程（对齐草稿、角色、方案与用例评审、确认、卡片、侧栏、`dev-tasks/` 与迁移、第一期边界）；复验命令统一带三个临时目录变量；AGENTS.md 更新文件地图（新增 `server/dev-tasks/*`、`lib/dev-tasks-*`、`components/DevTask*`，删除旧条目）与维护约束（确认仅限用户 API、门类只升不降、扩展版本号）。
- [ ] **Step 4: 全量验证**
  Run: `node --require ./server/test-env.cjs --test lib/dev-tasks-*.test.mjs lib/development-tasks*.test.mjs lib/pi-subagent-runtime.test.mjs lib/resource-config-fingerprint.test.mjs lib/workspace/panel-state.test.mjs && node_modules/.bin/tsc --noEmit && npm run lint && git diff --check`
  Expected: 全部通过、无输出错误
- [ ] **Step 5: Commit** `git commit -m "test: cover the phase 1 task orchestration flow and update docs"`
