# Bot 第三轮验收记录

2026-12-31 · 基线 `6b07e11` 加工作区改动。[使用说明](./bots.md) · [分项进度](./bots-roadmap.md)

## 审查修复验收

2026-12-31 · 对应项目授权、定时任务、记忆来源、子 Agent、远程预览、委派汇总和任务错误翻译的十项审查意见。

- `PI_WEB_TEST_BOT_CLI=1 npm test` 共 2,445 项通过，零跳过。包含已安装的 Codex 和 Claude CLI 对隔离技能目录的发现测试。渠道适配器与桥接测试另有 5 项通过。
- 桌面与移动 Chromium 定向测试 8 项通过，覆盖单行任务、英文依赖失败提示、收件箱及日文工作台。Hub 集成测试 3 项通过，使用同机的两个独立应用进程、Hub、真实 Git 工作树和模拟模型。
- `tsc --noEmit`、`git diff --check` 和 `npm run lint -- --ignore-pattern 'deploy/private/**'` 通过。直接运行 `npm run lint` 会检查被 Git 忽略的两个本地部署脚本，报告 7 处 CommonJS 导入错误。
- 隔离测试覆盖执行器打开期间撤权、远程任务降权与停止、只读任务与子目录预览并存、定时委派重叠、101 次调度、201 条任务、损坏的待审文件、Codex 子线程等待及超时、长委派汇总和三种语言的兼容提示。
- 升级时仍保有的旧调度记录会在淘汰前写入独立来源标记。此前已清理且没有其他来源记录的会话不能自动识别。已丢失来源任务的旧记忆提议仍不能批准，可拒绝后依据现有证据重新提交。

## 追加验收与恢复

2026-12-31 · 工作区基线 `6b07e11`。验证使用临时目录，未重启日常服务。

- 全量 Node 2,437 项通过，渠道适配器另有 5 项通过。`tsc --noEmit` 和项目 ESLint 通过，排除 Git 忽略的 `deploy/private` 与浏览器测试生成目录。私有部署脚本不属于此次检查范围。
- `bot-access.test.mjs` 覆盖自动回报的核实提议、审批前后版本冲突、只撤销结论且正文不变、读取技能过程中撤权与重连、上游撤权、子任务中断传播和 MCP 工具定义变更。`pi-runtime-bots.test.mjs` 使用 Pi SDK 和模拟模型，验证本机嵌套委派、取消、循环阻断、只汇总一次。
- `bot-work.test.mjs` 验证重启后原生问题过期、恢复时重新提问、静默时报告后台活动且保留硬上限、满额学习保留和两次延后复查。`bot-remote.test.mjs` 验证同路径跨机隔离、核查、撤销，以及服务启动范围、日志与停止。
- `PI_PROBE_MODEL=openai-codex/gpt-6-sol node scripts/verify-bot-memory.mjs --live` 使用真实 CLI。实测 Claude Code、Codex 各 3/3，Pi 默认模型遭账号拒绝，仅在测试进程选择兼容模型后 3/3。每组包含与配置一致、与配置冲突和配置缺项。脚本把随机合成事实交给模型，检查结论和引用值，再通过实际 `bot_memory` 接口提交已知结论并检查失效项退出提示。样本规模有限，未测长期自主判断准确率。
- MCP 的 Streamable HTTP、OAuth 客户端凭据使用本地 HTTP 测试服务器，未接第三方 OAuth 账号。核对签发方、撤权、重连、定义变化和授权适用范围。
- 桌面及手机 Chromium 三个 Bot 套件共 33 项有效用例。最后一轮 31 项通过，停止预览的两项断言补充任务编号后定向复跑均通过，13 项按平台条件跳过。此前有一例保存请求未完成，单独连跑两次和后续套件均通过。
- `hub-bots-real.spec.ts` 通过 3 项。两个独立应用进程和 Hub 在同一主机运行，使用模拟模型及真实 Git 仓库。由 Hub 设置远端服务，在审阅页面启动，HTTP 读到未合并内容，运行中合并按钮禁用，停止后完成合并。
- Pixel 8 真机 Chrome 159，竖屏可用区域 411 × 786。独立临时服务与合成数据。触摸进入设置，保存记忆后按摘要搜索，取消删除，重新读取服务端核对原条目仍在。查看 Skills 和 MCP，切换 Streamable HTTP 和 OAuth 客户端凭据，三页内容区横向溢出均为 0。未填写真实凭据，测试页及临时转发已关闭。
- 外部渠道没有配置完整测试账号，已通过模拟回调和去重用例，未发送真实消息。未在两台独立物理主机之间跑 Hub 派工。

## 私有记忆核查与中断提醒

2026-12-31 · Node 全量 2,428 项通过。TypeScript 与本次修改文件的 ESLint 通过。桌面和模拟手机 Chromium 定向复跑 4 项通过。首轮两项收件箱测试切换为中文后仍按英文区域名称定位，修正定位后通过。

- `lib/bot-access.test.mjs` 验证三种引擎的工具入口、版本冲突、拒绝外部写入核对结论、损坏记录的处理、失效内容不进入后续提示和迁移包，以及满额时无可清理条目的状态。未评估真实模型对证据的判断质量。
- 独立 Node 进程发起合并确认，等待期间退出。另一进程读取中断记录，旧请求无法授权，确认记录不包含原始版本和报告。正常取消的请求会删除记录。
- `e2e/bots.spec.ts` 核对记忆页计数、原会话与新草稿的提醒隔离、英文和中文切换、收件箱与原会话标为已读。中断提醒使用模拟接口，未重启用户服务。

## Kettu 行为复核

2026-12-31 · [逐项对照、源码依据与保留差异](./bots-kettu-review.md)。参考项目采用固定提交进行源码与测试断言核对，以下运行结果均来自 TianForge。

- Node 全量 2,424 项通过。重点覆盖旧记忆兼容、标题重复、容量满时的整理提示、版本冲突、凭证拦截、项目授权变更、任务学习提议和撤销。另有技能版本、MCP 参数变化、定时任务重叠、委派去重及同线程外部消息顺序测试。
- 桌面与手机 Chromium 执行 `bots.spec.ts`、`bot-folder.spec.ts`、`bot-places.spec.ts`，33 项通过，13 项按用例的平台条件跳过。人工查看了桌面和竖屏记忆页截图，核对搜索、摘要、容量、共享记忆操作入口。补齐确认框取消按钮后，桌面和手机定向复跑 4 项通过，包括取消删除后保留记录、确认删除后移除记录。
- `hub-bots-real.spec.ts` 3 项通过。一个独立 Hub 连接两个隔离的本机测试服务，完成跨机派活、差异审阅、合并、返回原会话、记忆写入和撤销。先取消撤销并从服务端确认条目仍在，再确认撤销并核对条目和提示消失。跨机委派仅回传审核发布的结果。
- 渠道适配器测试 5 项通过。浏览器测试使用模拟手机视口，模型响应由本地测试程序提供，未调用真实模型或向外部渠道发送消息。
- TypeScript 通过。排除私有部署目录和测试构建产物后，ESLint 通过。默认 ESLint 命令还会扫描 Git 忽略的私有部署脚本，其中有 7 处 CommonJS 导入报错。未修改这些脚本。

## 长任务巡查与纠偏

2026-12-31 审查修复后，Node 全量 2,417 项通过，桌面与手机 Chromium 定向回归 8 项通过。测试覆盖以下场景。

- 引擎拒绝中断、已返回中断回执但仍在运行、验证进程尚未退出时，都保留原任务的写入名额。
- 静默告警撤销和待处理告警跨越预计交付时间。缩短测试用的回报计时器，确认运行中的主会话仍受自动回报权限限制。
- Pi SDK 配合模拟模型接收运行中纠偏，模拟 Codex CLI 验证目标轮次。复查只提前一次，旧结论和复盘可回看。未用真实模型评估纠偏效果。
- 台账淘汰后清理无引用附件，台账异常时跳过。手机上同时呈现其他会话、离线、静默三个图标和倒计时，检查一行高度和标题可用宽度。

2026-12-31 追加验证。Node 全量 2,408 项通过。随后新增一项权限回归，包含该用例的 `bot-access` 测试 25 项全部通过。TypeScript、ESLint 通过。桌面和手机 Chromium 定向回归在设置页热刷新期间有两例失败，固定代码后重跑 8 项全部通过。

- 验证聊天和 Tasks 的单行计时、下次核查、排队和正在核查状态，以及中文、英文、日文切换、展开阅读核查和复盘记录。
- 验证 Pi、Claude 和 Codex 事件中的工具名称和状态提取。模拟两台机器经 JSON 消息同步最近 8 项状态，拒绝重复纠偏和过期操作。
- 真实 Pi SDK 配合模拟模型验证主会话读进度、记录结论、原会话接收纠偏、交付后记录复盘。即使省略 `propose`，自动回报的经验也仅入待审队列。重复提交相同内容只保留一条。未中断用户服务，未验证线上模型的判断质量。

## 长任务核查补测

2026-12-31 追加验证通过。Node 测试 2,405 项全部通过，桌面与手机 Chromium 定向回归 8 项通过，TypeScript 和 ESLint 通过。原有验收数字保留在下文。

模拟时钟覆盖持续输出、提前核查、追加消息、等待授权、重新派活和跨机重连。真实 Pi SDK 配合模拟模型验证主会话收到通知、调用 `bot_work`、收到最终回报并提出一条待审记忆，正式记忆仍为空。浏览器验证修改核查间隔并保存，以及任务首次启动 90 分钟、本轮 30 分钟时的计时。未在用户运行中的服务上触发超时或停止任务。

## 已覆盖的行为

| 场景 | 验证内容 | 测试文件 |
| --- | --- | --- |
| 会话归属 | 同名 ID 按引擎区分，空白对话不接管旧审批。点击收件箱回到提问所在会话，失败标记按轮次保存 | `lib/bot-activity.test.mjs`、`lib/bots.test.mjs`、`e2e/bots.spec.ts` |
| 异常回报 | 只对匹配轮次且正在处理的异常暂缓提醒，主 Bot 暂停或发送失败后释放。用户明确授权仍可见 | `lib/bot-activity.test.mjs`、`lib/dev-tasks-wake.test.mjs` |
| Hub | 同一会话的多条记录合并，原生批准入口优先。跨机项目交付、审核后委派回传 | `lib/hub-read-client.test.mjs`、`e2e/hub-bots-real.spec.ts` |
| 工具授权 | 中英日语目录，操作值与显示文字分开。Pi 扩展及 CLI 适配，英中切换后能继续操作 | `lib/pi-runtime-bots.test.mjs`、`lib/bot-agents.test.mjs`、`e2e/bots.spec.ts` |
| 交付 | 直接合并、Markdown、过期检查、跳过命令、预览互斥、附文件及行号退回，原会话继续。临时 Git 仓库验证版本改变、重复提交和新旧文件标记 | `lib/bot-work.test.mjs`、`e2e/bots.spec.ts` |
| 协作 | 多项前置、等待时任一项失败、跨机接收方发现、拒绝与撤权、返修回执丢失、旧结果迟到 | `lib/bot-work.test.mjs`、`lib/bot-remote.test.mjs` |
| 恢复 | 达到回报上限时断线、远端中断、恢复与重连。用户发消息后重置上限。任务暂停后旧审批与旧恢复请求失效，重新选择引擎保留工作目录 | `lib/bot-remote.test.mjs`、`lib/bots.test.mjs`、`lib/bot-work.test.mjs` |
| 审阅历史 | 保存检查和附件，检查当前版本、同源、归档与合并后读取、撤权和远端来宾限制。两轮比较含已移除文件，新增行和删除行可一起发送意见 | `lib/bot-work.test.mjs`、`lib/bot-remote.test.mjs`、`e2e/bots.spec.ts` |
| 目标和委派 | 来源会话和引擎隔离，多个接收者全部结束才返回汇总。拒绝自我转交、重复目标、超出四跳和过期结果 | `lib/bot-activity.test.mjs`、`lib/bot-access.test.mjs`、`lib/bot-remote.test.mjs` |
| 记忆与 Skill | 接受、拒绝、撤销、并发版本冲突和停用后的拒绝。保持原元数据和资源，对外部消息强制送审 | `lib/bot-access.test.mjs` |
| 工作台 | 置顶、分组、版本冲突，日文桌面和竖屏下暂停、恢复、确认切换引擎、查看旧会话入口、打开设置。分组和控制的浏览器用例使用模拟接口，服务行为独立测试 | `lib/bots.test.mjs`、`lib/hub-shell.test.mjs`、`e2e/bots.spec.ts` |
| 外部渠道 | 同来源续聊、附件和收件人隔离，模拟 Telegram、飞书和企微的回调、拒绝、审核后回传、送达不确定时防重。独立进程重启后接续查询 | `lib/bot-access.test.mjs`、`scripts/bot-channels/*.test.mjs` |

## E2 真实模型复核

2026-12-31 · 在临时样例项目中生成私有 Skill 和每轮不同的随机校验值。启用时以模型回复含本轮值为通过，撤权后必须只回复 `NONE`。没有把显式指定的调用算进自动匹配。

| 安装的 CLI | 显式调用 | 自动 1 | 自动 2 | 自动 3 | 撤权 | 恢复 | 顺序交接 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Pi 0.82.0 | 通过 | 通过 | 通过 | 通过 | 通过 | 通过 | 第 1 段通过 |
| Codex CLI 0.177.3 | 通过 | 通过 | 通过 | 通过 | 通过 | 通过 | 第 2 段通过 |
| Claude Code 2.1.287 | 通过 | 通过 | 通过 | 通过 | 通过 | 通过 | 第 3 段通过 |

- [验证脚本](../../scripts/verify-bot-skills.mjs) 通过本机已配置的 CLI 调用真实模型，独立运行 `node scripts/verify-bot-skills.mjs --live` 会产生真实模型请求。Pi 使用 CLI 原生目录，Codex 使用 app-server，Claude Code 使用临时插件。显式使用命令或具名参数。自动第 1 次要求用匹配技能但未点名，后两次仅描述业务任务。
- 撤权和恢复在新加载的会话内核对。没有测试从模型已读上下文清除旧内容。引擎交接使用任务管理器、同一只读样例目录、三个实际模型和测试注入的两次中断，逐段检查前一段回报及新校验值。未将该测试算作全程真实用户项目的开发、合并或部署。
- `PI_WEB_TEST_BOT_CLI=1` 覆盖本地 CLI 原生发现及插件装卸，不向模型发起请求。日常 Node 与浏览器回归使用隔离目录、测试夹具和本地 Git 仓库。

## 最终回归

- 全量 Node 测试使用项目 test 脚本相同的文件集合，开启 `PI_WEB_TEST_BOT_CLI=1`。2,402 项通过，0 项失败，0 项跳过。
- Playwright 执行 `bots.spec.ts`、`bot-places.spec.ts`、`bot-folder.spec.ts`。桌面与手机共 33 项通过，13 项按设备或用例条件跳过。另对设置、复制、任务审阅和语言切换做了定向回归。
- `playwright.hub-real.config.ts` 执行 `hub-bots-real.spec.ts`，启动独立 Hub 和两个本机测试服务，3 项通过。
- `npm test --prefix scripts/bot-channels` 5 项通过，未连接真实的 Telegram、飞书或企业微信账号，未发送外部消息。手机测试为 Chromium 模拟，未在实体设备或生产环境上验收。
- `tsc --noEmit`、ESLint（排除私有部署目录与临时测试构建）和 `git diff --check` 通过。ESLint 提示可更新 Browserslist 数据。

---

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

## E2 验证分层（第二轮历史，第三轮实测见上）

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
