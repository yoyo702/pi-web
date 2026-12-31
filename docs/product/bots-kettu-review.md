# Bots 行为对照与实施记录

2026-12-31 · 对照 [Kettu 提交 f582d9b](https://github.com/KettuAI/Kettu/tree/f582d9bb3f43e90facc8878c8c0ab33cd35837d1)。本轮核对了下列实现和对应的测试断言。Kettu 部分来自源码阅读，运行验证针对当前 TianForge 工作区。与早期[基线记录](./bots-audit.md)分开保留。

## 结论

对用户影响最大的是经验的去向、旧经验何时需要纠正，以及授权改变后旧请求是否还可以继续。现在可以从一次执行追到提议、来源会话、审核和撤销。处理长期事实仍需要 Agent 查证。没有设定“过了 30 天就忘掉”或仅按调用次数提高可信度的规则。

## 逐项对照

| 领域 | Kettu 的实际行为 | TianForge 本轮处理和差异 |
|---|---|---|
| 记忆检索与事实核对 | [索引提示](https://github.com/KettuAI/Kettu/blob/f582d9bb3f43e90facc8878c8c0ab33cd35837d1/src/agent-host/memory/index-text.ts#L22-L45)要求参照代码、用户要求和项目文件核对，发现失效内容时更新或删除。[条目结构](https://github.com/KettuAI/Kettu/blob/f582d9bb3f43e90facc8878c8c0ab33cd35837d1/src/shared/memory.ts#L35-L70)包括摘要、时间和来源。 | [存储](../../lib/bot-store.ts)兼容旧 Markdown，保留标题与正文。新增摘要、创建时间、最后写入的引擎、会话及可用的任务来源。[工具](../../lib/bot-tools.ts)支持搜索、分页、按编号读全文和更新。UI 支持搜索、容量及来源查看。核对事实依赖执行者的判断，程序不会自行运行记忆里的命令。 |
| 整理与撤销 | [容量处理](https://github.com/KettuAI/Kettu/blob/f582d9bb3f43e90facc8878c8c0ab33cd35837d1/src/agent-host/memory/tools.ts#L390-L415)在满额时要求 Agent 检查所有页，整理约一成空间，保留仍有效的项。[过期清理](https://github.com/KettuAI/Kettu/blob/f582d9bb3f43e90facc8878c8c0ab33cd35837d1/src/agent-host/memory/service.ts#L1494-L1504)针对撤销记录。 | 继续采用每层 100 条上限，Kettu 内置上限为 300。[策略](../../lib/bot-memory-policy.ts)检查同层规范化标题、常见凭证格式和长度。写满时向 Agent 返回具体整理步骤。保留满额候选，主会话最多再核查两次。删除建议需审核，全部有效就保留。会话直接写入和已批准变更共用最近 50 条撤销历史，撤销前核对版本。 |
| 工作结束时学习 | [工作提示与测试](https://github.com/KettuAI/Kettu/blob/f582d9bb3f43e90facc8878c8c0ab33cd35837d1/src/agent-host/sessions/bot-work-memory.test.ts#L18-L62)区分项目事实和 Bot 习惯，普通内部工作允许直接写入。 | [工作会话](../../lib/bot-learning.ts)用同一份结构化回复格式提交一条候选，要求验证依据。执行会话不获得主 Bot 的全套工具。项目按机器和路径隔离，项目核实及本机、跨机执行会话的提议统一送审，保留现有审批权限。用户可以从来源对话打开审核。 |
| Skills | [工具页](https://github.com/KettuAI/Kettu/blob/f582d9bb3f43e90facc8878c8c0ab33cd35837d1/src/renderer/src/features/bots/bot-tools-page.tsx)管理自有与机器资源，[聊天测试](https://github.com/KettuAI/Kettu/blob/f582d9bb3f43e90facc8878c8c0ab33cd35837d1/src/agent-host/bots/bot-chats.test.ts#L2675)覆盖首次发言前的能力列表。 | 保留 [Pi、Codex、Claude 的会话选择与原生加载](../../lib/bot-session-skills.ts)。修复请求特定版本正文时可能读到新版本的问题。资源仍须提供版本。禁用兼容工具与撤回已加载的原生上下文是两件事，运行中会话可能仍需重新加载。 |
| MCP | [工具授权测试](https://github.com/KettuAI/Kettu/blob/f582d9bb3f43e90facc8878c8c0ab33cd35837d1/src/agent-host/bots/bot-mcp-grants.test.ts#L418)覆盖跨会话复用、按 Bot 隔离和立即撤销。 | [连接](../../lib/bot-mcp.ts)保存新接入工具的描述和输入定义。Agent 可在执行前查询定义，已连接的受管服务器在同一进程中先复核定义再执行。支持 stdio 和 Streamable HTTP，默认逐次确认，可按 Bot 和工具定义授权普通对话复用。旧配置没有保存定义时仍沿用旧路径，重新连接后启用复核。 |
| 长任务和调度 | [停滞检测测试](https://github.com/KettuAI/Kettu/blob/f582d9bb3f43e90facc8878c8c0ab33cd35837d1/src/agent-host/bots/work-stall.test.ts#L248-L369)区分前台构建、已回复但后台仍在运行、等待权限等状态。[定时任务桥接](https://github.com/KettuAI/Kettu/blob/f582d9bb3f43e90facc8878c8c0ab33cd35837d1/src/agent-host/bots/routine-runs.ts#L75-L117)按请求代次处理超时和报告。 | 保留静默、预计时间、定期核查和单轮上限。新加[同一定时任务防重叠](../../lib/bots.ts)，覆盖活跃主对话、等待授权和仍有子任务或待处理回报。历史记录标明跳过原因。显示三种引擎上报的后台任务数，未上报的独立进程不可见。 |
| Bot 协作 | [嵌套委派测试](https://github.com/KettuAI/Kettu/blob/f582d9bb3f43e90facc8878c8c0ab33cd35837d1/src/agent-host/bots/bot-nested-handoff.test.ts#L325-L560)要求多跳结果只交回一次并传播失败。 | [本机](../../lib/bot-chats.ts)和[跨机](../../lib/bot-delegation.ts)去重增加目标、引擎、路径和远端接收者版本约束。相同文字的不同目标不会误用同一个进行中结果。本机逐跳确认并复核上游授权，最多四跳，等待子任务完成后一次回传，失败向上传递。外部输入不可以转派。 |
| 外部入口 | [消息顺序](https://github.com/KettuAI/Kettu/blob/f582d9bb3f43e90facc8878c8c0ab33cd35837d1/src/agent-host/bots/channel-order.ts#L1-L41)依据来源和会话排队，限制单条阻塞时间。 | [Webhook](../../lib/bot-webhook.ts)对相同渠道、账号、用户、线程的请求按接收顺序批准。晚到的可以拒绝，不能先执行。已失败或拒绝不堵塞后续消息。只携带已发布的前文，按完整轮次截短。人工审核不会因超时绕过。 |
| 权限 | [按调用者检查](https://github.com/KettuAI/Kettu/blob/f582d9bb3f43e90facc8878c8c0ab33cd35837d1/src/agent-host/host.ts#L2881-L2894)区分外部会话、权限级别和全局写入。 | [提议审核](../../lib/bot-memory.ts)复核来源、授权、根目录和原值。外部请求、委派和自动回报的长期变更必须送审。跨机、临时授权、接管和借用会话不通过工作报告写入记忆。保留用户独占的全局编辑权限。 |

## 如何复核

- 打开 **Bot 设置 → Memory**。新建一条有摘要的记录，用摘要和正文各搜索一次。用大小写或空白变化后的同名标题再建一条，应提示编辑旧记录。
- 让主对话保存一条 Bot 习惯，在对话中查看变更并撤销。修改原文后再使用旧撤销应被拒绝。
- 用本机授权项目运行任务。若执行者提交带依据的项目经验，先在 Memory 中看差异。批准前，另一个有同项目授权的 Bot 不应读到它。撤销后不再进入后续任务。
- 查看 **MCP tools** 的工具参数。在隔离测试服务器上变更同名工具的参数后，旧连接应拒绝执行。断开、重新测试并授权后才按新定义调用。
- 对相同发送方和线程提交两条 Webhook 请求。先处理第一条，或者拒绝它，再处理第二条。换发送人后可以独立处理。

运行结果见[验收记录](./bots-verification.md)。此对照没有执行外部平台的真实消息收发，也未改变常用服务的进程状态。
