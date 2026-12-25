# 服务端内存与慢连接保护

长时间运行时，手机后台或慢网络不应让实时事件在 Node.js 中无限排队。本功能限制每条 SSE 连接持有的数据；模型任务和完整历史仍由服务器及会话文件保存。

## 用户行为

- 模型文字、工具进度和恢复进度在慢连接下只保留最新更新。
- 连接队列用尽时释放该连接，浏览器通过现有 SSE 重连及状态核对恢复；不 abort 或销毁后台会话。
- 单个过大的事件改为 `session_refresh`，当前会话从分页历史和运行状态重新读取，包括待回答的问题。
- 全局状态过大或待发快照被淘汰时发送 `workspace_refresh`；客户端按提示读取一次最新工作区快照，不增加定时轮询。
- 每 5 秒检查一次堆内存：达到上限的 75% 时清理读取缓存，并提前关闭至少 60 秒没有工作、没有待回答问题的空闲 Pi runtime；下次发送时从会话文件重新加载。
- 达到 85% 时先完成空闲资源释放并请求一次异步 major GC，重新读取堆使用量；此时跳过 60 秒空闲宽限期，但仍保护所有运行、排队、待回答和执行命令中的会话。清理后仍达到 90% 才让新加载 Pi runtime、提交新任务、Fork、切换分支、重载插件、手动压缩及恢复上下文暂时返回 HTTP 503（`Retry-After: 5`），提示中显示实际用量和堆上限。已有任务继续执行，状态查询、回答问题、取消任务与压缩仍可用；堆使用下降后重新允许提交。浏览器保留发送失败后的输入，不自动重发任务。
- AppShell 顶部常驻内存提示显示用量、是否暂停新任务、最近一次回收前后用量及释放的会话/缓存数；高压力未消失时不随普通提示的五秒计时消失。支持 **Reclaim idle memory**、**Refresh status** 和 **Copy memory details**。回收成功且压力解除后提示自动消失；回收无法解除压力时保留真实用量，不宣称恢复。
- 提示中的 **Memory diagnostics** 和 Settings → Status & indicators 中的同名入口可查看内存趋势、GC 后基线变化、会话/连接/订阅数量、缓存及模块计数，并复制完整数字报告。服务端每 30 秒记录一次，保留最近 240 个样本（约 2 小时）及 120 次清理记录；面板按需读取，刷新按钮不会触发任务或 GC。进程重启后从新基线开始记录。
- 无需配置。Node.js 堆内存耗尽与模型上下文超限是不同问题；压缩模型上下文不会自动缩小 SDK 保留的原始历史、浏览器连接队列或开发服务器缓存。

## 实现与边界

- `lib/bounded-sse.ts`：ReadableStream 使用字节计量；队列上限 1 MiB，额外待发进度最多 256 KiB / 32 个键。巨大事件转换为刷新提示。关键事件无法排入时使流进入错误状态，立即释放未读队列并执行订阅清理。
- `app/api/agent/[id]/events/route.ts`：原有 75 ms 文字更新合并仍保留；工具和恢复进度按各自键合并，完成事件淘汰旧进度。断开时取消计时器、事件订阅、销毁监听和 AbortSignal 监听。
- `app/api/agent/running/events/route.ts`：全局状态按类型合并，后台聊天事件仍只是可丢弃的缓存提示，不能清掉待发送的状态快照。全局刷新提示使用 `workspace_refresh`，不能当作单会话提示忽略。
- `app/api/agent/running/route.ts`：GET 返回 `{messages:[{type:"running",runningSessionIds}, ...各类工作区快照]}`，禁止缓存，不启动 SDK runtime。`hooks/useWorkspaceStatus.ts` / `lib/workspace-status-refresh.ts` 在提示后读取快照，每次最多一个请求（10 秒超时），途中新提示合并为一次后续读取；按类型版本保留更新的 SSE。失败使用既有退避重连，最后一个订阅者离开时取消请求并忽略迟到响应。这个单次 HTTP 响应可能大于 SSE 队列预算；预算约束长期事件队列，不限制项目总数。
- `hooks/useAgentSession.ts`：处理 `session_refresh`；重连与周期状态核对继续承担漏失完成事件后的恢复。压力释放通过 `session_closed.reason=memory_pressure` 通知客户端保留已显示的历史，不立即重新解析历史填回刚释放的缓存；后续外部文件变化仍按原有同步流程读取。
- `server/memory-pressure.cjs`：custom server 每 5 秒采样，75% 时清空 `__piWebSessionFileCache` 并请求空闲 Pi runtime 释放；85% 或显式回收时以 `idleForMs:0` 请求安全的空闲实例关闭，再通过 `global.gc({type:"major",execution:"async"})` 回收。`prepareForWork()` 按清理后的样本检查 90% 准入阈值。监控、提交和显式回收共享回收 Promise 与 10 秒冷却期，不因连点按钮反复 GC。`currentStatus()` 提供采样时间、是否可接收任务、压力阶段、回收中标志及最近一次回收结果，借助 workspace-status 的 `server_memory` 推送；初次 SSE 和快照恢复也携带该状态，不增加客户端定时轮询。
- 日志 `[pi-web memory-pressure]` 最多每分钟一条，字段包括 pid、uptimeSeconds、beforeHeapUsedMB、heapUsedMB、heapLimitMB、rssMB、externalMB、arrayBuffersMB、piSessions、runningPiSessions、pendingUiPiSessions、sessionFileCacheEntries、releasedCacheEntries、releasedIdleSessions、gcAvailable、collected、可选 collectionError、acceptingNewWork。页面与 API 也提供加载中/运行中/有待回答问题的 Pi 实例数。资源计数不是已释放的字节数；对照前后 heapUsedMB 判断实际回收量。日志不包含会话内容、路径或认证。
- `lib/rpc-manager.ts`：`tryReleaseForMemoryPressure(now, idleForMs)` 同步检查是否真正空闲，再执行既有的 `session_shutdown` / `dispose`；保留运行、压缩、排队消息、待回答及 custom UI、正在绑定扩展/重载资源或执行命令的会话。不清空注册表、不删除文件。工作及 SDK 事件更新空闲时间，状态轮询不延长压力清理的宽限期；被容量保护拒绝的提交也不延长空闲时间，避免不断重试反而阻止清理。在等待内存回收前就持有命令计数，避免源会话被这次清理销毁。创建 runtime 前先检查容量，避免先解析整个 SDK 历史再拒绝。旧 CJS 模块仍驻留时使用 90% 兼容判断，空闲旧 wrapper 重建；运行任务、排队消息和问题不因热更新被替换。
- `lib/http-error.ts` 与事件路由：容量拒绝返回 JSON `{error, code:"server_memory_pressure", memory:{...}}` 和重试间隔。预期的 503 不逐请求打印完整堆栈，诊断使用压力模块的限频日志。
- `app/api/server-memory/route.ts`：GET 返回 `{memory}`，仅采样，不启动 Pi；POST 请求安全空闲清理和 GC，按回收后的样本返回 `{memory}`，不自动重发任务。两者均不缓存，压力时仍可访问。POST 需要 JSON Content-Type，拒绝跨 Origin / `Sec-Fetch-Site:cross-site`；没有新增写文件或终止运行任务的入口。旧进程不支持新接口时返回需重启的提示，不清空其控制器或抢占正在进行的 GC。
- `server/memory-diagnostics.cjs` 启动时开始采样，使用 `globalThis.__piWebMemoryDiagnostics` 共用单个 `unref()` 计时器；API 模块加载也会幂等启动它，让旧开发进程无需中断任务就能开始记录。采样仅读取 V8、进程内存和已有资源计数，包括 heap/RSS/external、老生代/大对象/代码/字节码/源码大小、native/detached context 数，以及 Pi 运行/问题/排队/订阅、全局事件订阅、登录连接、读取/模型缓存和模块数量。存储通过固定字段白名单只复制有限数字，不保留 runtime、请求、模块 exports 或调用方对象。`memory-pressure.cjs` 每次清理后记录回收前后用量；旧控制器只支持每次采样取得最新清理结果，因此报告标记 `cleanupHistoryMode:sampled`，界面说明重启后才能记录每次清理，不用热更新替换旧控制器。每 5 分钟输出一条 `[pi-web memory-sample]` 数字日志。
- `GET /api/server-memory?diagnostics=1` 按需返回 `{memory,diagnostics}`，包含当前计数、有界历史、堆增长和成功 GC 后基线变化；默认 GET 和 SSE 保持 `{memory}`，不复制历史。读取不生成堆快照、不执行 GC、不返回模块路径、会话内容或对象值，也不加载/关闭 runtime。增长本身不能证明泄漏或定位持有者，仍需结合时间、活跃任务及订阅数分析。面板读取失败保留已有报告，可重试和复制；没有增加客户端定时轮询。
- `components/ServerMemoryNotice.tsx`、`lib/server-memory.ts` 与 workspace status store：初次读取、全局状态推送和命令拒绝共同更新常驻提示；旧服务只有错误字符串时也识别其用量。`agent-client.ts` 和新会话创建均在抛错前发布拒绝状态，所以五秒 Notices 消失后仍能看到原因。服务端推送覆盖旧状态，兼容手机时钟与服务时钟不同；按钮错误可选中并复制，内存恢复不会偷偷再次提交原消息。

内存提示、回收与诊断读取使用 `lib/fetch-json.ts`，以 `AbortController`、定时器和可移除的父信号监听覆盖请求及 JSON 接收期限，不依赖旧版 Safari/iOS 缺少的 `AbortSignal.any/timeout/throwIfAborted/reason`。关闭弹窗、卸载或替换请求时取消；成功、失败和取消都清理计时器与监听，迟到 JSON 不覆盖新报告。浏览器回归在删除新版信号 API 后验证挂载、初次状态读取、诊断读取/重试、刷新与关闭。

### Claude / Codex 事件桥

`server/agents/event-replay.cjs` 同时供 Claude 和 Codex 使用，每个 runtime 保留最近 2,000 条、序列化 UTF-8 总计最多 8 MiB 的事件，以先达到的上限为准；超过单个预算的事件不留在回放缓存中。此预算衡量序列化数据，实际 JS 对象堆占用会更高。Claude 完成一轮移除增量时同步重算字节数，避免剩余预算失真。待回答的问题仍由原来的 `incoming` 独立持有，Codex 历史响应会补回被回放缓存淘汰的待审批请求。

`server/agents/event-stream.cjs` 为两个原生 HTTP SSE 路由限制每个浏览器的 Node writable 队列至 1 MiB。慢客户端积压超限时只销毁连接、释放订阅，后台任务继续；单条帧过大时发送 `pi/reset` / `codex/reset` 后结束连接，由客户端重新读取历史与运行状态。同步回放期间发生断开也必须移除刚创建的监听。Codex 新增 reset 处理和历史响应中的 runtime 序列高水位，避免省略大事件后反复重载；保留现有状态推送和低频对账机制，不增加轮询。

两种回放缓存发生淘汰后，落后的序列游标触发历史重载。这里补齐的是之前 Pi SSE 保护未覆盖的 Claude/Codex 桥接层；不修改会话文件，也不终止模型或子 Agent。缓冲预算不是整个进程的内存上限，仍需结合实际运行日志定位其他持有者。

### 启动方式

服务启动时打印一条 `[pi-web memory]` 数字诊断，包含 PID、堆上限、主动 GC 是否可用、监控版本（`monitorVersion: 3`）与采样间隔。可据此确认实际重启的是哪一个进程，日志不包含启动环境变量或凭据。Next 热更新不会替换 custom server 已加载的 CJS 监控器；需要重启实际 Node 服务，网页刷新不能让旧进程获得新回收逻辑。

`package.json` 的 dev/start、Dockerfile/Compose 和 Playwright 测试服务通过 `server/launch.cjs` 启动；HTTPS 与发布 CLI 使用同一份 `server/node-options.cjs` 参数规则。服务进程默认带 `--expose-gc --max-old-space-size=8192`，将老生代堆上限设为 8 GiB（实际总堆上限还包含年轻代等开销），只在达到压力阈值时请求回收。启动时不预分配 8 GiB，也不打开 Inspector/调试端口或生成堆快照。显式的 `NODE_OPTIONS` 堆设置优先；直接传给启动器的堆参数也会传到服务子进程，其优先级保持 Node 规则。其他 Node 参数不因此丢失。缺少 GC 支持时启动会提示，错误消息也说明需带参数重启；仍保留 90% 保护，不退回旧的 85% 硬阻塞。需要重启实际 Node 服务，网页刷新不能新增启动参数。

`tianforge` 后台服务和 `npm run start:https` 以正式模式运行（`.next-prod/`，默认堆上限 4 GiB），不加载开发编译器。2026-12-25 在同一台 Mac 上用 `footprint` 测量：开发模式的常用服务约 3.5 GB（其中约 2.3 GB 是编译器的原生内存，不受 V8 堆上限约束，也不会被压力回收释放）；正式模式启动后约 0.2 GB，打开 30 MB 的合成会话并反复刷新、导出时最高约 0.76 GB，之后回落到 0.28 GB。同时运行多个开发模式实例会叠加，曾在内存已接近用满的机器上触发交换空间耗尽。

机器总内存与 V8 堆上限独立：系统仍有空闲 RAM，Node.js 也可能撞到本进程的堆限制。GC 只能回收不再被引用的数据；SDK 保留的历史和仍被监听器引用的队列不会因模型压缩而自动释放。可以在启动时用 `NODE_OPTIONS=--max-old-space-size=8192 npm run dev` 显式调整上限（单位 MiB，需为其他进程、Buffer 和系统留空间）；默认启动已设为 8192；Docker 构建阶段的 4096 预算独立，未随运行时调整。直接绕过启动器执行 `server/pi-web-server.js` 时，需要自行传入堆参数和 `--expose-gc`。

这些预算和采样不能保证整个进程永不 OOM。单次同步大分配可先于下一次采样耗尽堆，已运行任务、插件及 Next.js 开发编译器仍可能继续增长；当前准入保护覆盖 Pi runtime，不覆盖独立的 Claude/Codex 子进程。major GC 会产生短暂停顿，只在高占用下限频触发；它不能回收仍被引用的数据，也不会自动杀任务或重启服务。原生 OOM 堆栈不能单独证明某个 JS 模块是唯一来源。不要把单纯提高 `--max-old-space-size` 当作泄漏修复。

## 验证

### 已定位的 React 开发模式引用泄漏

2026-11-27 在本机 Next 16.2.9 开发服务中复现：React 的异步调试 hook 用 `pendingOperations`、`lastRanAwait` 和调试节点的 `previous` / `awaited` 串起已完成的 Promise，删除 Map 项后，历史仍可经这些链接被引用。隔离子进程加载实际依赖，执行 50,000 次已完成的异步操作后，GC 仍不能释放整条调试链；释放该调试 hook 的引用后才可回收。采样中的列表扫描等正向分配增量不等同于其自身泄漏。

现场对同一 PID 46695 单独清理该 hook，随后已有的压力 GC 将堆从约 7,412 MiB 降至 818 MiB，压力状态恢复 normal；一个正在运行的 Pi 会话及订阅继续保留。没有重启服务或手动触发 GC。RSS 不会与 heapUsed 同步下降，不能把堆释放量直接称为 RSS 释放量。

`server/react-async-debugging.cjs` 在 dev 启动、加载 Next 之前拦截精确匹配的 React 调试 hook，保留其他 async hooks、AsyncLocalStorage、HMR 和模型任务。依赖升级后签名可能变化，需要重跑实际运行时回归；生产启动路径不安装此防护。

启动拦截和在线检查使用同一个四回调匹配函数，包含已知的 `before` / tag-0 清理分支；不重复执行其他 hook 的属性 getter。诊断只查找指定的闭包绑定，不遍历全局作用域。超过 128 个活跃 hook 时直接报告不可用，避免只检查前 128 个却把遗漏当作没有问题。全程检查预算为 10 秒，另给断开前的引用释放最多 3 秒。Inspector 协议成功响应里的 `exceptionDetails` 同样视为失败；只有单次同步清理明确返回成功才计入释放次数。连接构造、清理抛错、超时及断开异常后都会释放诊断锁，以便重试。已安装的 CJS 启动防护闭包不能通过 HMR 更新，更换其实现需要实际重启服务；代码检查不会自动重启正在执行任务的进程。

已有进程可显式 GET `/api/server-memory/attribution?reactAsync=1` 检查；POST 同一路径的 JSON `{ "action": "release_react_async_debug" }` 清理已确认的 React 调试引用并安装后续注册防护。接口沿用登录验证，清理还要求同源 JSON。通过临时进程内 Inspector 会话读取固定 async hook 作用域，最多遍历 50,000 个节点 / 50 ms，仅返回数字与截断标志；不扫描用户对象，不开放端口、不暂停进程、不创建 heap 快照、不主动 GC，结束时释放 Inspector 引用并断开。Node/React 内部结构不匹配则拒绝清理，不能盲目禁用其他 hook。普通诊断读取不执行此检查，也不自动清理。

回归：`node --require ./server/test-env.cjs --test server/agents/react-async-debugging.test.cjs lib/memory-attribution-api.test.mjs`。测试覆盖真实 React 调试链的释放、启动防护、其他 hook / getter 与 ALS 保留、Inspector 构造/断开/执行失败、未确认的清理结果、超时与迟到回调、并发拒绝、hook 数量超限，以及 API 同源/JSON 限制和不支持环境的错误处理。

### 按代码位置排查增长

面板的趋势用于判断增长时间；代码定位报告随 **Copy diagnostics** 一起复制，也可由开发者直接读取。记录从埋点加载后开始，不会追溯已有的 7 GB 对象。

```bash
# 读取数字历史、操作增量及最近一次分配采样结果
node scripts/diagnose-memory.mjs --url https://127.0.0.1:30141

# 在实际发生增长的操作期间采样 60 秒，自动结束并输出报告
node scripts/diagnose-memory.mjs --url https://127.0.0.1:30141 --capture 60
```

脚本使用现有登录，密码从 `PI_WEB_PASSWORD`、`PI_WEB_PASSWORD_FILE` 或本机 `~/.pi-web/dev-password` 私下读取，不输出密码或 Cookie。本机 HTTPS 开发证书可直接使用，远程 HTTPS 保持证书校验。默认只读；只有 `--capture` 启动采样。采样失败可再次执行只读命令查看 `profile.last.error`。

- `operations` 将会话启动/释放、列表扫描、历史解析、模型及 skills 加载、资源加载/重载、重命令与整轮 prompt Promise 关联到固定的文件/函数标签。保存耗时、heap/RSS/external 增量、会话/缓存/订阅数量变化、错误标记，最多 200 条完成记录及 128 条活跃记录。聚合按正向堆增量排序。读取轮询不计作工作，也不保存会话 id、请求内容、回调参数或错误对象。
- 操作增量覆盖整个进程；`overlapping` 只识别其他已埋点操作，`backgroundPiActive` 标记期间有运行中的 Pi 任务。未埋点的请求、插件和 GC 仍能改变结果。正向增量不是泄漏字节数，嵌套操作的汇总不能相加；应先找反复增长的路径，再用分配栈验证。
- 单次操作堆增量达到 16 MiB 时输出 `[pi-web memory-operation]` 日志，包含固定代码位置、时间、增量及并发/资源计数，每个操作名最多每 30 秒一条。服务进程退出后仍可从部署环境保存的 stdout 日志查到增长发生在哪条路径；进程内的历史与采样汇总本身不跨重启保存。
- `profile.last.topAllocations` 给出采样估算字节数、代码文件、函数、行列及最多 8 层调用栈，`topFiles` 按分配所在文件汇总。采样只观察开始后新分配、采样结果中仍存活的 JS 对象，不能解释采样前已存在的对象、引用持有链或原生/Buffer 载荷；低于采样粒度的小分配也可能遗漏。编译产物行号按原样报告，没有擅自转换为 TypeScript 源码位置。已回收的短时大量分配可能只体现在操作增量中。
- 通过进程内 `node:inspector.Session` 以 1 MiB 间隔采样，默认 60 秒，允许 1–120 秒，自动停止，命令超时后断开；不开放调试网络端口、不导出完整 heap、不主动 GC、不停止任务。保留一个汇总结果，最多 100 个分配栈、50 个文件，聚合内部也有容量限制及 `truncated` 标志。项目/依赖文件使用相对位置，其他外部路径脱敏；不保留或返回对象值、原始 profile、URL query 或认证。Inspector 命令错误只保存固定错误码。
- GET `/api/server-memory/attribution` 读取报告；POST 同一路径以 JSON `{ "action": "start", "durationSeconds": 60 }` 开始，或 `{ "action": "stop" }` 提前结束。同一时刻只有一个采样，重复开始返回 409，跨来源请求拒绝。普通 GET 和 SSE 不附带报告，也没有新增浏览器定时轮询。
- 操作记录与 profiler 都通过 `globalThis` 跨 HMR 共用。已有的活跃 wrapper 保持原样，所以它已经开始的 prompt 不会补出整轮操作记录；分配采样仍能观察当前进程。正式重启后所有新建 wrapper 使用完整埋点。

验证命令：`node --require ./server/test-env.cjs --test server/agents/memory-attribution.test.cjs lib/memory-attribution-api.test.mjs`。包含真实 64 MiB 子进程中约 32 MiB 的命名函数分配，验证报告能指回测试文件/函数，且没有调试端口；另覆盖并发标记、资源正负变化、有界记录、HMR、超时断开、自动停止、迟到回调、脱敏和只读 API。

基础监测回归：`server/agents/memory-diagnostics.test.cjs` 覆盖 5,000 次记录后的容量上限、数字白名单、调用方和报告变更隔离、重复读取消重、成功 GC 基线、活跃实例计数、每次清理入账和模块重载的计时器幂等性。`e2e/memory-diagnostics.spec.ts` 覆盖桌面/手机的读取失败重试、趋势与清理记录、JSON 复制及健康状态下 Settings 的查看入口，并确认没有提交模型任务。

```bash
node --require ./server/test-env.cjs --test lib/bounded-sse.test.mjs lib/agent-event-stream.test.mjs lib/workspace-status-refresh.test.mjs server/agents/memory-pressure.test.cjs server/agents/event-memory.test.cjs server/agents/codex-app-server.test.cjs
node --require ./server/test-env.cjs --test lib/server-memory.test.mjs components/ServerMemoryNotice.test.mjs lib/workspace-status-store.test.mjs lib/rpc-manager.test.mjs lib/http-error.test.mjs
node_modules/.bin/playwright test e2e/reliability.spec.ts --grep 'memory pressure remains visible' --list
node_modules/.bin/tsc --noEmit
npm run lint
```

测试覆盖暂停读取后恢复到最新进度、并行工具键数量及字节上限、关键事件溢出释放、巨大事件刷新提示、全局状态不被完成事件清掉、真实路由的监听清理且后台任务继续。全局快照测试覆盖刷新提示、待发类型淘汰、只读恢复路由、并发提示合并、新推送优先、失败重连和取消后忽略迟到结果。内存测试验证先释放引用再 GC、按回收后样本准入、并发回收去重、10 秒冷却后重试、缺少/失败的 GC 不在 85% 阻塞，以及独立 `--expose-gc --max-old-space-size=64` 进程真正回收超过 25 MiB 的可丢弃历史。RPC 测试还验证等待回收期间源会话不被销毁，旧实例的排队消息和问题不被热更新替换；执行 `node --require ./server/test-env.cjs --test lib/rpc-manager.test.mjs lib/http-error.test.mjs`。事件压力用例在 64 MiB 堆的独立进程发送一万次 32 KiB 更新（累计超过 300 MB）而不耗尽堆。

新增事件桥测试覆盖 UTF-8 字节预算、单条超大事件、Claude 完成后清理增量预算、Codex 待审批保留与过期游标重载、慢连接断开、同步回放时的监听清理、正常连接序列和错误清理；64 MiB 堆的子进程持续处理超过 375 MiB 回放事件而不耗尽堆。两个桥接层的原有回归通过；Claude 外部进程检测用例在受限环境因 `spawn EPERM` 无法完成，不能据此验收真实进程检测。

实际运行可对照压力日志中的 PID、运行时长和内存分类，确认持续增长来源；本次已在运行两天多的实际服务上验证 React 调试引用的清理，修复后的长期趋势和移动浏览器体验仍需持续观察。custom server 的普通监控模块需重启服务后加载；本节的显式 React 调试清理可直接处理已有进程。扩展事件类型时要明确它是可覆盖的进度，还是必须交付或通过状态重新取得的完成事件，不能绕过字节队列直接 enqueue。

新增回归覆盖高压力与显式回收跳过空闲宽限期、运行和排队仍受保护、被拒绝提交不刷新工作时间、手动与自动回收去重、回收前后真实样本、无 runtime 的只读 API、跨来源拒绝、旧新错误格式驱动前端状态、恢复推送和持久提示的 SSR/转义。浏览器用例覆盖六秒后提示仍在、点击回收后提示消失且没有自动提交任务；此处浏览器检查仅完成用例发现，未执行真实浏览器流程。实际 7GB 占用的来源与释放量已通过认证诊断 API 和同进程清理验证，详见前节。

启动参数验证使用独立 Node 子进程读取 `v8.getHeapStatistics().heap_size_limit` 与 `typeof global.gc`：默认超过 8192 MiB、显式 2048 MiB 配置仍生效，额外 Node 选项保留。无需启动网络监听或运行 `next build`。
