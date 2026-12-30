# Bot 第二轮验收记录

2026-12-30 · 基线 `756467b` 加本地工作区改动。范围覆盖 Bot 设置和运行时、会话读取、三引擎适配、Hub 中继、测试与文档。原有未提交工作保留。参见[操作说明](./bots.md)和[工作清单](./bots-roadmap.md)。

## 故障复查

1. `lib/bot-guests.ts` 的语法错误导致共享路由编译失败。修正校验表达式并重新编译受影响的路由。原进程持续运行。对已连接的本机服务发起只读检查，`home`、`agent/running`、`bots`、`sessions`、`session-groups` 和先前失败的会话详情均返回 HTTP 200 和 JSON。不存在的会话返回 HTTP 404 和 JSON。
2. Pi 分配 ID 后可能尚未写出历史文件。历史接口只在活跃实例与预期路径完全匹配时返回空历史。首次写入后读取真实记录，失效的路径缓存会清除。测试见 `lib/session-performance.test.mjs`。
3. 通用请求助手遇到 HTML 错误页只报告状态码和路由，不再将页面当作 JSON。测试见 `lib/fetch-json.test.mjs`。所有接口检查都没有重启用户服务。

## 合并审阅

原聊天和任务面板共用审阅窗口。桌面和手机测试覆盖逐文件查看、关闭不提交、检查失败、冲突后禁用确认。临时仓库中启动配置好的服务，验证预览读取的是工作树内容，原项目仍是旧版本。跨机测试由本地测试模型发起交付，原聊天能查看远端差异、验证步骤并确认合并。三个引擎的请求都校验审阅版本。见 `e2e/bots.spec.ts`、`e2e/hub-bots-real.spec.ts`、`lib/bots.test.mjs` 和 `lib/bot-agents.test.mjs`。

## 功能验证

| 编号 | 入口与结果 | 负例或剩余边界 | 可复查的测试 |
| --- | --- | --- | --- |
| A1–A2 | 专属目录、同机共享固定版本、再次分享、回退、移除引用和归档最后一个副本通过 | 同名异源、越界附件、失效版本、多方引用时卸载均被拒绝。旧名称列表需明确选择来源 | `lib/bot-access.test.mjs`、`e2e/bots.spec.ts` |
| A3 | 主对话、工作台账、引擎与项目范围复查。跨机按来源、版本、目标授权匹配 | 接管、一次性授权和借用不注入受管技能。原生 CLI 自行发现的本地资源不由受管开关撤销。仍需完整验证运行中撤权与不同引擎重连的组合 | `lib/bot-session-skills.ts`、`lib/bot-access.test.mjs`、`lib/bot-agents.test.mjs` |
| B1 | Pi SDK 0.87.1 主对话与只读工作会话使用选择后的技能，下一轮读取更新 | 普通会话不获 Bot 专属技能。模型由本机模拟，显式模型调用仍待验 | `lib/pi-runtime-bots.test.mjs` |
| B2–B3 | Codex CLI 0.177.3 实测独立进程、目录加载与清除。Claude Code 2.1.287 实测临时插件命令清单。两份同名包各自保留随机附件 | 测试直接用 Node 执行两份临时包内的示例脚本，核对相对路径。运行时恢复、冲突、撤权和清理还使用了模拟 CLI。没有让真实模型执行脚本 | `lib/bot-native-skills.test.mjs`、`lib/bot-agents.test.mjs`、`server/agents` 下相关测试 |
| B4 | 设置页展示配置、实际引擎、加载结果、来源、冲突、缺失及可用修复操作 | CLI 识别、兼容工具读取、模型自动选用分开验收。完整三引擎场景未闭环 | `e2e/bots.spec.ts`、`lib/bot-access.test.mjs` |
| C1 | 用本地 stdio 进程实测连接、翻页、添加、开关、逐次确认和断开 | 拒绝或审批过期时没有发出工具调用。HTTP 和 OAuth 不在本轮范围 | `lib/bot-access.test.mjs`、`e2e/bots.spec.ts` |
| C2 | 侧栏选择接收方、审阅、单跳委派、取消、审核后返回原会话。话题默认仅保存为草稿 | 目标变化、来源撤权、重复目标和迟到成功被拒绝。尚未在两台实际服务的每个回报步骤分别强制断电 | `lib/pi-runtime-bots.test.mjs`、`e2e/hub-bots-real.spec.ts` |
| C3 | 全局、Bot、项目同名覆盖，工作启动前复查项目授权。外部请求写入转为提议 | 拒绝提议不写入，旧审批不会覆盖更新过的原文。只注入符合条件的本机项目记忆 | `lib/bot-access.test.mjs`、`lib/bot-work.test.mjs` |
| D1 | 105 条 Pi 主会话实测深页搜索和按 ID 定位。Git 工作树审核版本覆盖基准、分支、暂存区及新增文件 | 本机与跨机审核后改文件均需重新确认。保留无法安全清理的工作树 | `lib/bot-session-contract.test.mjs`、`lib/bot-work.test.mjs`、`lib/bot-remote.test.mjs` |
| D2 | 两个隔离的真实服务完成 Hub 创建、项目工作与合并、按机器列出可接收 Bot、接单与发布两次审批、重复请求及取消 | 掉线、回执丢失、同名替换及授权交集主要由协议和状态测试覆盖。未将每种故障都注入两台真实服务 | `e2e/hub-bots-real.spec.ts`、`lib/bot-remote.test.mjs`、`server/hub` |
| D3 | 定时任务先记录再发起。记录跳过原因和重试关系。Webhook 验证 200 条上限、重复 ID、启动失败和密钥轮换 | 在已登记会话但结果未写回的持久化状态上运行恢复逻辑，确认不会自动重发。未中断用户服务 | `lib/bot-access.test.mjs`、`lib/pi-runtime-bots.test.mjs` |
| D4 | 迁移预览、专属文本包、仅记录共享来源、暂停导入和同一文件重复提交通过 | 缺失说明、重复包名、越界或部分写入失败不发布 Bot。脚本导入不执行。二进制和不支持文件整包跳过。旧记录不自动迁移授权 | `lib/bot-access.test.mjs` |
| E1 | 桌面和移动 Chromium 实看明暗技能页、三语 MCP 入口、触摸布局、长路径、键盘和弹窗操作 | 移动端为浏览器模拟。实体手机、旧面板全部文案仍待核验 | `e2e/bots.spec.ts`、`e2e/bot-folder.spec.ts`、`e2e/bot-places.spec.ts` |

## E2 验证分层

| 引擎 | 真实模型显式使用 | 自动匹配第 1 次 | 第 2 次 | 第 3 次 |
| --- | --- | --- | --- | --- |
| Pi | 未验 | 未验 | 未验 | 未验 |
| Codex | 未验 | 未验 | 未验 | 未验 |
| Claude Code | 未验 | 未验 | 未验 | 未验 |

隔离测试没有配置可发送请求的模型凭据。未使用个人登录态做外部模型调用。没有验证真实模型从 Pi 发起、Codex 在工作树执行、Claude Code 复核后回到源会话的完整链路。新技能选择只影响后续加载，已读上下文以及独立授予的文件访问仍需另行管理。

## 验收结果

- 全仓 Node 测试 2,364 项通过，0 失败、0 跳过，包含真实 CLI 清单检查。Bot 和技能专项 215 项、会话读取专项 15 项也已分别通过，与全仓计数有重叠。
- 三个 Bot 浏览器测试文件通过 26 项，12 项因移动端重复覆盖或桌面布局条件跳过。两个独立服务的 Hub 测试另通过 3 项。浏览器模拟使用测试数据与模拟模型。
- TypeScript、改动文件 ESLint 和 Git 空白检查通过。仓库 ESLint 排除未纳入版本控制的私有部署目录后通过。该目录已有脚本日志和机器配置不纳入交付。
- 浏览器测试产出 `bot-skills.png`、`bot-skills-dark.png`、`bot-mcp-verified.png`、`bot-mcp-connected.png`、`bot-mcp-zh.png`、`bot-mcp-ja.png` 等截图。保留在本机 Playwright 输出目录，未加入公共仓库。

## 复查命令

在仓库根目录运行。Playwright 的两组命令按顺序使用隔离的服务和构建目录。

```sh
PI_WEB_TEST_BOT_CLI=1 node --require ./server/test-env.cjs --test --test-concurrency=5 server/agents/*.test.cjs lib/*.test.mjs lib/workspace/*.test.mjs server/hub/*.test.cjs components/*.test.mjs
PI_WEB_E2E_PORT=31579 PI_WEB_E2E_DIST=.next-e2e-bot-sidebar node_modules/.bin/playwright test --workers=2 e2e/bot-folder.spec.ts e2e/bots.spec.ts e2e/bot-places.spec.ts
PI_WEB_E2E_PORT=31579 PI_WEB_E2E_DIST=.next-e2e-bot-sidebar node_modules/.bin/playwright test --config=playwright.hub-real.config.ts --workers=1 e2e/hub-bots-real.spec.ts
node_modules/.bin/tsc --noEmit
npm run lint -- --ignore-pattern 'deploy/private/**'
git diff --check
```
