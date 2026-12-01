# Pi 上下文压缩与恢复

Pi 会话历史过大时，系统在发送前自动生成摘要检查点；发生模型窗口溢出时使用 SDK 的压缩与单次重试流程。原始 JSONL 历史、会话 ID 和最新问题保留，不用 Fork 或清空对话。

## 入口与行为

- 普通消息：空闲时发送前，优先使用与页面上下文百分比一致的 SDK 当前投影用量，包含最新有效回复的实测 usage 和后续消息估算。只接受当前分支、相同提供方和模型的有效计量；后续上下文编辑或压缩使计量失效、计量未知或模型不匹配时，回退到模型可见文本估算。插件已从请求中移除、但仍保存在原文件的历史，不应仅因原文较大而触发强制压缩。预检不额外执行插件的 context hook，避免重复副作用。
- 每轮模型请求：在插件完成上下文变换之后检查最终消息。过大时在访问模型前触发 SDK 的溢出恢复，避免把明显过大的输入直接发送给提供方。
- 大历史文件不等于当前请求很大：压缩后主要发送摘要和保留的近期消息。估算先用 SDK 的 `convertToLlm()` 转换自定义角色，只统计文本、工具调用参数、系统提示词、工具声明和固定图片成本；不统计工具结果的 `details`、usage、诊断数据或传输签名。被 `excludeFromContext` 排除的命令不参与统计。估算仍是启发式值，模型返回的输入用量才是实际计量；比较输入时使用 `input + cacheRead + cacheWrite`，不把 output 算入输入。
- Compact：手动压缩仍由 SDK 保存检查点和刷新内存状态。Magic Context 取消原生压缩时，TianForge 的显式操作或溢出恢复可以使用有界摘要接管；其他插件主动取消仍尊重。
- **Session info → Session File → Recover context**：在原会话恢复上下文，先备份原文件，再进行压缩。后台正在运行时返回 409，避免并发写入。
- 网页恢复立即启动后台任务，显示准备、分段摘要百分比和保存阶段；百分比按已摘要的历史字节计算，不是预计剩余时间。还显示正在等待提供方响应（包含认证）、已响应但尚无摘要输出、正在接收输出及字符数、临时错误后的重试倒计时、当前请求耗时和模型。关闭面板或换设备后重新打开，会读取服务端进度。**Cancel recovery** 中止摘要；失败或取消会显示原因，SDK 释放写入状态后恢复操作按钮。旧运行实例只能显示正在压缩时，也提供取消入口，结束后再由新版实例接管。
- 聊天区也单独显示压缩状态：原生压缩显示 **Compacting context…**；有恢复进度时显示已保存百分比（`% saved`）和分段，当前分段生成中百分比保持不变，但已接收字符数持续增长；等待提供方与等待首次输出分别标明。准备、保存及清理失败分别显示对应提示。压缩期间优先显示这一状态，隐藏旧的流式 Thinking/草稿；结束后切回等待模型或正常工具状态。即使没有模型回合、只是单独恢复，也显示压缩状态。刷新页面从运行状态还原进度；断线恢复及周期核对补齐漏失的结束事件。
- 压缩失败后，聊天区保留 **Context compaction failed** 错误卡，支持多行、选择文字、复制诊断和手动关闭；普通 Notices 仍默认五秒消失。卡片显示错误、可用的模型/请求阶段、已完成分段及 HTTP 状态，不再只显示无法复制的短暂浮层。Session File 面板也提供 **Copy recovery error**。新压缩开始会清除上一轮错误；关闭卡片不取消恢复，也不删除诊断记录。
- CLI：`node scripts/recover-pi-context.mjs --file <完整路径>` 只读预览指定会话，必须明确给出路径，不内置任何个人故障会话。`--help` 查看用法。添加 `--apply` 后通过运行服务的恢复命令执行。只有服务已关闭且连接明确被拒绝时，添加 `--server-stopped` 才允许独立恢复；`--origin` 指定服务地址。需要登录的服务优先使用已登录网页的恢复按钮，也可通过环境变量 `PI_WEB_RECOVERY_COOKIE` 提供已有 Cookie，程序不会打印它。

中间的上下文溢出不会立即作为最终失败推给浏览器。SDK 恢复并继续后不展示旧错误；只有最终仍无法恢复才发送错误和结束事件。原始错误仍留在完整历史中，SDK 使用 context edit 将它移出模型上下文。

Thinking 是界面的等待标记，不代表模型仍在推理。收到 `session_closed` 时，界面立即清除运行、压缩、命令和排队状态，再从磁盘刷新历史；即使最终结束事件丢失或历史读取失败，也不会继续显示 Thinking 或重新唤醒已释放的会话。

## 实现与约束

- `lib/context-recovery.ts`：压缩触发计量、文本估算、最终请求检查、Magic Context 取消的兼容桥接、分块滚动摘要。优先使用当前会话的 `agent.streamFunction()` 和 SDK `normalizeContext()`，旧结构回退 `modelRuntime.streamSimple()` / `completeSimple()`，保留当前模型、认证及请求流水线。摘要输入在序列化前同样经过 SDK `convertToLlm()`；`!!` / `excludeFromContext` 命令和输出只留在本地原始历史，不进入摘要请求及新检查点。请求 options 显式携带当前 `agent.onPayload`，保留 `before_provider_request` 的异步修改及替换返回值；每个分段、重试及回退路径均使用该 hook。
- `lib/context-recovery-checkpoint.ts`：在 agent 目录 `context-recovery-progress/` 下保存每个会话的分段摘要、文本游标和指纹。目录 0700、文件 0600，原子替换；不写入项目 Git 目录，不改变会话的原生压缩边界。
- `lib/rpc-manager.ts`：发送前恢复、绑定后安装防护、手动 Compact、`recover_context` 命令、最终失败事件延迟展示。资源重新加载后重新安装防护。
- `hooks/useAgentSession.ts` / `components/ChatWindow.tsx`：接受原生压缩事件和 `context_recovery` 实时进度，恢复页面状态；只有压缩仍在运行时也保持状态核对。`lib/context-recovery-status.ts` 统一聊天区状态文案。进度事件只走当前会话 SSE，不在全局后台流广播。
- `lib/context-recovery-backup.ts`：原文件的私有字节备份，写在 agent 目录 `context-recovery-backups/` 下，0600 权限，后缀 `.bak` 不进入会话列表。
- `components/workspace/SessionFileCheck.tsx`：恢复按钮、保存结果及备份路径。
- `scripts/recover-pi-context.mjs`：只读预览或执行同一恢复逻辑；检测服务写入状态，不能确认时拒绝直接修改会话。

提前压缩阈值采用模型窗口的保守比例。最终发送检查使用独立的输入预算（窗口减输出预留及额外余量），不把提前压缩阈值当作硬限制。文本按 ASCII 与非 ASCII 字节分别估算，不对整条 JSON 再施加倍增放大。摘要请求按 UTF-8 字节限制，包含上一段摘要和提示词的预算；超长单条工具结果也会分块，Unicode 不拆坏。摘要只接受正常结束的非空结果，错误、截断或取消不提交检查点。保留 SDK 的 firstKeptEntryId 和文件操作信息，工具调用与结果的保留边界仍由 SDK 决定。

本地拦截的错误保留 `context_length_exceeded` 供 SDK 自动恢复识别，同时显示估算 token、输入预算和模型窗口；服务端 `request_guard` 日志提供相同计数。它是本地启发式检查，不是提供方返回的实际超限结论。

自动预检日志 `preflight_compaction` 记录实际采用的 tokens、`provider_usage` / `text_estimate` 来源、阈值、模型窗口和是否显式恢复。修复前，插件保留的原始历史可被估成 658,950 tokens，越过 1M 窗口的 650,000 提前阈值，而页面与提供方当前用量仅为 280,939（28.1%），导致低占用强制摘要。现在有效实测用量优先；真实 SDK 回归验证同样场景不摘要、不重复执行 context hook，并能发送下一条普通请求。失效 usage、新增消息超限、最终请求被插件扩张和显式恢复仍有各自保护。

每段摘要请求连续 120 秒没有新输出才超时，另设 10 分钟的单段总时限；不进行提供方内部的隐式重试。非空正文或 thinking 增量会重置无输出计时，首次收到提供方响应也给首次输出预留一个等待窗口；心跳、重复 start 或空增量不能延长等待。SDK 的 `timeoutMs` 同步使用单段总时限，避免外层允许继续接收时底层仍在 120 秒中断。总预算按历史字节数估算分段数量，按单段最长时间预留，至少 15 分钟、最多 60 分钟。每段正常完成后立即保存滚动摘要和游标，超时、取消或服务重启后重试可继续。历史文本、摘要提示词、模型或窗口配置改变时指纹失效，从头生成，避免套用错误摘要。完整原生检查点保存成功后删除临时进度。旧版未保存的分段摘要不能追补。

取消或超时时即使提供方忽略 AbortSignal，摘要请求的等待也会结束，迟到的摘要不能写入检查点。SDK 的认证、准备和保存阶段仍由 SDK 持有写入状态；不通过强行释放锁并开启第二个写入实例来伪装取消成功。不可重试或重试耗尽的请求立即显示原始错误；后续 SDK 清理超时不替换它。服务端 `[context-recovery]` 日志记录 sessionId、模型、分段编号、尝试次数、输入字节、响应状态、可用的连接错误代码、输出字符数和耗时，不记录提示词、摘要正文、认证、请求头或嵌套错误对象。

Magic Context 的原始历史可能远大于它在父会话中实际发送的内容。新分支继承的 usage 不能证明新请求仍小；因此恢复流程不能仅依赖插件显示的百分比，也不能把整份过大历史直接发给摘要模型。

显式关闭自动压缩时，发送前不会擅自开启；手动恢复仍可执行。若当前单个不可切割的最新问题本身过大、提供方限制比已知窗口更小、摘要服务不可用或 SDK 找不到安全切点，恢复仍可能失败，但不会通过删掉原历史来伪装成功。最终防护会阻止已知超限请求。

## 验证

代码审查修复：有界摘要优先通过当前会话的 `agent.streamFunction` 发送，并先用 SDK `normalizeContext()` 转成原生 transcript，保留插件请求头与提供方设置；摘要请求禁用缓存写入，使用独立路由 ID。长度重试只缩小尚未消费的历史分段，保留上一段摘要和系统提示词所需空间。显式恢复将成功/失败后的插件钩子也纳入取消及总截止时间，等待 SDK 释放压缩状态后再释放网页操作锁，避免旧 SDK 清理影响下一次操作。

回归测试使用临时会话和 faux provider，覆盖真实 SDK 的请求头注入、缓存设置、成功/失败钩子挂起时的超时与取消、旧钩子迟到完成，以及小窗口下已有较长摘要时连续两次长度重试。

```bash
node --require ./server/test-env.cjs --test lib/context-recovery.test.mjs lib/rpc-manager.test.mjs lib/session-fork.test.mjs
node_modules/.bin/tsc --noEmit
npm run lint
node_modules/.bin/playwright test e2e/reliability.spec.ts --project=chromium --grep 'a closed Pi session clears waiting'
node_modules/.bin/playwright test e2e/session-file-check.spec.ts
node_modules/.bin/playwright test e2e/reliability.spec.ts --grep 'compaction-only|native compaction events'
```

覆盖：分支旧 usage、超长历史、中文和 emoji 分块、摘要失败不写入、私有备份、其他插件取消、关闭自动压缩、插件最后扩张上下文、取消后自动恢复、最终错误展示、单段超时、总预算耗尽、插件钩子挂起、提供方忽略取消、后台任务失败、跨调用读取进度、自适应总预算、分段持久化与续传、历史或模型变化使旧摘要失效、清理超时保留原始错误、流式响应阶段和字符数、巨大工具 details 不误触发压缩、真实工具参数与系统声明仍计量、提前阈值不误作硬限制。四个真实 SDK 用例使用无需联网的 faux provider，验证手动、自动、命令及后台恢复产生原生检查点、保留历史与 ID，并继续得到正常回复；后台用例还验证取消会清除 SDK 压缩状态，迟到结果不写盘，可重新恢复。浏览器回归覆盖结束事件漏失、历史刷新失败、面板重开恢复进度和取消；本次环境拒绝监听测试端口（`listen EPERM 127.0.0.1:30142`），浏览器用例已通过发现检查，尚未实际执行。

在线恢复使用 `POST /api/agent/<sessionId>`，JSON 为 `{"type":"recover_context"}`。成功返回 `data.sessionId`、`data.backup` 和 `data.contextUsage`。服务必须先加载包含修复的代码。开发热更新保留的旧 wrapper 在空闲时会先完成关闭再重建，以加载防护；正在运行的旧 wrapper 不会被替换。生产服务仍需发布新版。

网页发送 `{"type":"recover_context","background":true}`，立即返回 `data.started:true`；这只表示已接受任务。随后 `GET /api/agent/<sessionId>` 的 `state.contextRecovery` 返回 `status`（running/completed/failed/cancelled）、`phase`、`startedAt`、`updatedAt`、`totalBytes`、`completedBytes`、`segmentsCompleted` 及可选 `backup`、`error`、`budgetMs`、`resumedSegments`、`requestStage`、`requestStartedAt`、`responseReceivedAt`、`lastActivityAt`、`responseStatus`、`outputChars`、`requestInputBytes`、`model`。只有 completed 才确认成功。`POST` 命令 `{"type":"abort_compaction"}` 取消恢复；取消已接受也不等于 SDK 已释放写入状态，以后续状态为准。面板打开期间每 1.5 秒读取恢复状态；状态请求限时 5 秒，网络故障显示原因和 Refresh recovery status，不把断线当作取消或成功。实时任务状态属于运行实例，服务重启后需要重新发起恢复；已完成分段的磁盘摘要、原始会话文件和备份保留。

### 摘要输出长度限制与重试

`Recovery summary ended with length` 表示提供方截断了摘要输出。旧实现每段固定请求 4096 tokens，滚动摘要越写越长后会反复失败；重试读回同一游标，却仍使用同样的限制。

当前摘要提示要求把滚动摘要合并到 2000 tokens 以内，丢弃被替代的中间信息和重复工具输出；请求默认最多输出 8192 tokens，并同时受模型输出上限和剩余上下文空间约束。遇到 `length` 后保留上一份有效摘要与游标，最多再试两次：优先增加输出空间（最多 16384 tokens），已到输出上限时缩小当前输入分段。截断内容不进入下一段，也不写入磁盘摘要。仍失败会给出分段、输出限制及尝试次数。

每次请求继续受 120 秒无输出和 10 分钟总时长限制，所有重试仍受总恢复时限约束，不能无限重试。`summaryAttempt` 和 `summaryMaxTokens` 随恢复进度、终态诊断和元数据日志提供，面板及复制的错误可见。摘要提示词改变会使旧摘要指纹失效，因此更新前完成的临时分段可能重新计算；原始会话历史不变。

```bash
node --require ./server/test-env.cjs --test lib/context-recovery.test.mjs lib/context-recovery-status-store.test.mjs lib/rpc-manager.test.mjs components/CompactionFailure.test.mjs components/ChatInput.test.mjs
```

长度回归覆盖：第 1 段成功后第 2 段截断，增加输出预算后重试同一内容；低输出上限下缩小分段后完成；连续截断只尝试三次且不产生检查点；小上下文模型的输入与扩大后的输出仍共同位于窗口内。均使用 faux provider 和临时会话，不调用真实账号。

### 临时连接失败的自动重试

摘要使用独立于普通对话的模型调用，不能假设普通对话的重试策略也会生效。提供方既可能抛出连接异常，也可能返回 `stopReason:error` 和 `Connection error.`；两种路径均进入相同的重试处理。

每段遇到临时连接错误、可识别的连接错误代码或 HTTP 408/429/5xx，最多自动重试两次，默认等待 1 秒、2 秒。HTTP 400/401/403 等确定性错误、余额或配额耗尽、取消和请求/总截止时间不重试。沿用 Pi SDK 的临时错误文本分类；HTTP 状态与余额错误优先。长度重试和连接重试分别计数，同段最多共五次请求，成功后才重置计数。

重试使用同一份上一段摘要和未消费文本，部分输出不保存；已完成分段不重新请求。等待期间 `requestStage:retry_wait`、`retryAt` 用于倒计时，`summaryAttempt` 始终表示已经开始的请求次数。取消会立即终止等待，不发下一次请求；总时限在等待期间耗尽时保留最初的请求错误。120 秒无输出、单段 10 分钟和整轮 15–60 分钟总预算仍然生效。

异常保留 cause 时，提取有限层级内的标准连接代码（例如 `ECONNRESET`），通过 `requestErrorCode` 进入诊断、复制内容和日志；不保存 cause 全文。当前 Anthropic SDK 适配器有时只返回顶层 `Connection error.`，这时无法追补底层 DNS/TLS/socket 原因，不能单凭该文本确定是哪一层断连。

回归覆盖第 5 段失败后保留 4 段断点、抛异常与流式错误、部分摘要丢弃、重试耗尽后跨调用续传、永久错误不重试、多个分段分别重试、取消等待、总时限和交替错误的有限尝试次数。执行上面的测试命令；测试全部使用临时会话和本地 faux provider。本次不改变摘要提示词或指纹，兼容更新前已保存的分段摘要；旧空闲 wrapper 通过版本检查重建，活动写入实例保持运行。

### 失败诊断的保存与恢复

收到 HTTP 200 且处于 `receiving_summary` 不能单凭阶段判断请求是否仍在输出，应看 `lastActivityAt` 与失败时间的间隔。旧的 120 秒硬截止曾中断仍有输出的摘要；现在将无输出时限与单段总时长分开。`requestIdleTimeoutMs` 和 `requestMaxDurationMs` 随状态保存；失败卡片及复制内容展示已接收字符数（含 thinking）、请求耗时、最近活动间隔和两个时限。此次仅改变计时策略，未改变摘要提示词或断点指纹；相同历史、模型和窗口下可续传旧的已完成分段。自动化验证覆盖持续流式输出超过无输出窗口、真正停流、空增量/心跳、单段及整轮硬时限、取消，以及第 4 段失败后继续前三段断点；均使用本地 faux provider。

`lib/context-recovery-status-store.ts` 保存每个会话最近一次终态到 agentDir 的 `context-recovery-status/<sessionId 的 SHA-256>.json`（目录 0700、文件 0600、临时文件原子替换）。测试通过 `PI_WEB_CONTEXT_RECOVERY_STATUS_DIR` 使用独立临时目录。只选择状态、错误、模型和阶段等字段；不写入历史、摘要、认证对象或请求头，字符串上限 16,000 字符，读取超过 128 KB 或损坏文件时忽略。

`AgentSessionWrapper` 保存手动恢复和 SDK 原生压缩的终态；原生事件由 `createContextRecovery().observeCompaction()` 接入，有界摘要进度也能用于原生自动压缩。`GET /api/agent/[id]` 和 `/api/sessions/[id]/state` 在 runtime 已释放时仍返回保存的 `state.contextRecovery`，且 `running:false`，不会为读取诊断启动模型。新压缩开始清掉上一轮磁盘终态，成功/取消也替换旧失败；运行中进度不会被持久化成重启后仍在工作的假状态。

`components/CompactionFailure.tsx` 从恢复状态或当前操作错误显示持久卡片。`hooks/useAgentSession.ts` 不再三秒后清空错误，`ChatInput` 移除短暂浮层，`SessionFileCheck` 提供可复制错误。旧版本已经丢失的异常无法追补；有分段摘要文件只能证明完成了多少段，不能单凭它断定后续失败是超时还是网络/提供方错误。已运行的旧 wrapper 不强制重建，新的服务实例/会话实例才开始保存新诊断；正在进行的任务不因此中止。

验证新增诊断：

```bash
node --require ./server/test-env.cjs --test lib/context-recovery-status-store.test.mjs lib/context-recovery.test.mjs lib/rpc-manager.test.mjs components/CompactionFailure.test.mjs components/ChatInput.test.mjs
node_modules/.bin/playwright test e2e/reliability.spec.ts --grep 'restored compaction failure' --list
```

覆盖终态保存、隔离会话、权限、长度限制、损坏文件、原生失败/取消、无 runtime 的只读 API、错误 SSR 转义与复制入口。浏览器用例验证五秒后仍可查看、复制、关闭及刷新后恢复；当前环境浏览器主机不可用且测试端口受限，尚未实跑该用例。

本次受限环境只能修改仓库，不能直接写入 `~/.pi/agent/sessions/`，也无法连接本机运行服务。后续只读记录已确认运行服务生成恢复检查点，并继续收到正常模型响应。最新的估算修正通过自动化用例验证，也与该会话近期的提供方输入用量接近；尚未直接验证运行服务加载修正后的请求，不将本地估算值当作提供方实测值。


### 上下文占用与压缩触发原因

顶部占用和发送前压缩预检共用 `readLiveContextUsage()`。只有当前分支中相同 provider/model 的有效测量可以继续使用；切换模型、上下文编辑或压缩令旧测量失效时，回退到模型可见内容的估算。估算比例带 `~`，Session info 中解释估算原因、发送前阈值及自动压缩是否关闭。切换模型成功后立即替换读数，较晚返回的旧模型状态不能覆盖它。此更改不调整压缩阈值，也不修改模型容量或认证方式。

输入框模型选择器显示 provider、`Account sign-in` / `API` 和实际窗口，例如 `500K context`。通道来自该 provider 当前认证方式，容量来自当前 ModelRuntime（含账号模型发现及用户配置），不根据模型名称推断；旧服务或未知配置显示 unknown。

压缩诊断记录发送前预检、Pi 原生阈值、溢出恢复、手动操作或最终请求预算拦截，并保留触发时的 token 数、来源及已知阈值。失败卡片可复制这些字段；已完成压缩的触发原因在 Session info → Latest compaction 中查看。记录按会话私有保存，只在所选分支检查点时间落在对应操作区间时关联，不追补旧操作的原因。当前分支详情可采用存活 runtime 的同一预检读数；历史节点仍使用自己的保存数据。

验证覆盖模型切换后 29% 旧测量被估算替换、插件已回收上下文仍沿用有效测量、旧 HMR 实例的 API 读数修正、历史分支隔离、压缩触发信息持久化，以及桌面/手机模型选择器和上下文详情。自动化使用临时会话与 faux provider，不调用真实模型。

开发热重载时，读数修正在 API 边界也对旧实例生效；触发原因记录需要新版 recovery controller，旧空闲实例在下次命令时按版本检查重建，运行中任务保留原实例直到结束。

系统指令、sections 或工具 schema 在最近一次有效测量之后发生更新时，旧测量失效，历史详情与实时预检均重新估算完整系统状态。选择更新前的历史节点保留该节点原有测量，后续相同模型产生有效新测量后恢复 usage 读数。
