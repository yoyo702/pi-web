# Agents 工作区 PRD

## 背景与目标

TianForge pi 不应把 Codex、Claude 和 Terminal 做成与产品割裂的测试侧栏。Agents 应成为项目工作区的一等能力，与 Pi、Explorer 和文件标签共同工作。

## 用户场景

- 在当前项目启动 Shell、Codex 或 Claude。
- 恢复、Fork、重命名、归档或删除 Codex Session。
- 查看、搜索、重命名、归档和删除当前项目的 Claude 会话，在终端中恢复或 Fork，在聊天中打开或 Fork。归档状态存储在 `~/.pi-web/claude-session-meta.json` 中，不写入 Claude 自身的会话文件。
- 在 Chat 与 Terminal 两种交互界面之间选择。
- 保留模型、推理强度、权限策略等每个标签的配置。
- 在运行、审批或失败时获得清晰反馈并可终止任务。

## 已实现范围

- Agents 与 Pi 作为左侧主要模块，不占用测试用右侧栏。
- Agent/Terminal 在中央工作区以标签打开，支持多标签和终端分屏。
- 支持 Shell、Codex、Claude 三种启动类型。
- Codex 支持 Chat 和 Terminal Session；Chat 支持模型、推理、服务等级和审批策略。
- Claude 支持 Chat 和 Terminal Session；Chat 支持模型、权限模式、权限卡片、图片和 Fork。
- Session 支持新建、恢复、Fork、重命名、归档和删除确认。
- Terminal 支持停止、重启、删除记录、清理已结束任务和重连缓冲区；停止终端先发送 SIGTERM/SIGHUP，进程组若在几秒内未退出则发送 SIGKILL，避免忽略信号的进程在记录被删除后成为孤儿进程；服务器关闭时也会等待所有已停止的终端退出（同样最多几秒），超时后强制杀死仍存活的进程组，再退出进程；重启一个以恢复（Resume）方式启动的 Claude 或 Codex 终端会使用 `--resume` 继续原会话（仅当终端记录中保留了来源会话 id 时适用）；以 Fork 方式启动的终端重启时不会恢复该来源会话（其来源会话 id 是被 Fork 出来的父会话，恢复会写入父会话），而是像普通新建终端一样重新开始。
- Codex Terminal 的权限：Safe 用 `--sandbox workspace-write --ask-for-approval untrusted`（执行不受信任的命令前询问）。Codex 0.155 起 CLI 不再接受 `untrusted`（参数和配置都会报错，终端无法启动），这时 Safe 改用 `on-request`，与 Balanced 相同；是否支持看 `codex --help` 是否列出 `untrusted`（结果按可执行文件缓存到它变化）。Codex Chat 走 app-server，仍可用 `untrusted`。
- Claude Terminal 的权限：Keep CLI confirmations（不加参数，Claude 在终端里询问）、Plan（`--permission-mode plan`，批准计划前只读）、Accept edits（`--permission-mode acceptEdits`，编辑文件不询问，命令仍需确认）、Dangerous bypass（`--dangerously-skip-permissions`）。新建终端和 Claude 会话的 Resume/Fork to Terminal 都可选。Claude Terminal 也接受模型（`--model`）和第一条消息（最后一个参数，以 “-” 开头时前面加 `--`），规则与 Codex 相同。
- Chat 支持中断运行及处理审批卡片。
- 模型和权限配置保存在工作区标签中，刷新后恢复。

## Codex 会话目录

- 会话列表来自一个共享的、长期运行的 `codex app-server`（`server/agents/codex-catalog.cjs`，与各会话的聊天运行时进程分开）：`thread/list` 带 `modelProviders: []`，列出所有模型提供方的交互会话（含未命名、分叉会话；子代理会话不列出）。首次使用时启动，崩溃或超时（15 秒）后下次请求重启，空闲 5 分钟关闭；启动失败（如未安装 CLI、`initialize` 报错）后 30 秒内不再重新启动，直接按不可用处理。
- Agents 面板里，当前工作区标签对应的会话或终端行高亮（选中底色加左侧强调条，`aria-current`）；终端标签只标终端行，不标它 resume/fork 的来源会话；切到 pi 标签时不标任何行。
- 工作区标签右键菜单 “Reveal in Agents”（Codex/Claude 聊天标签已有会话时、终端标签）：打开侧栏并切到 Agents，展开对应分组（Codex、Claude 或 Terminal；定位会话时清空该分组的搜索并切回 Active），滚动到该行并聚焦。行不在已加载的列表里（如归档、在后面的分页）时不做处理，5 秒后放弃。手机上同样打开侧栏的 Agents 模块。
- 列表每页 50 条，按更新时间倒序，Agents 面板用“Load more sessions”按游标加载下一页；定时刷新和改名/归档/删除后的刷新按页重读当前已显示的行数，因此移动到其他页、被归档或删除的会话都能正确更新。切换筛选条件会取消进行中的“加载更多”，定时刷新不会。
- 搜索按会话名称匹配；输入完整会话 id 时也能找到该会话。
- 每行显示名称（未命名时显示第一条消息）、最后一条用户消息、更新时间，以及分叉来源（“Fork of …”）和模型。更新时间取文件末尾 256 KiB 里最后一条模型输出或工具调用（`response_item`）的时间，设置变更等事件不算；读不到时用 app-server 给的时间。app-server 按文件时间分页，每页再按这个时间排序。
- 改名、归档、恢复、删除调用 app-server 的 `thread/name/set`、`thread/archive`、`thread/unarchive`、`thread/delete`，不再改写 `~/.codex/session_index.jsonl`，也不调用 CLI。
- 聊天请求的会话校验走 `thread/read`（不读 turns），分叉出的新会话可直接打开聊天。
- app-server 不可用时：第一页列表与会话校验退回扫描 `~/.codex/sessions` 文件（服务端日志记录一次警告，扫描结果缓存 5 秒）；带游标的“加载更多”、改名、归档、恢复、删除返回 503（`catalog_unavailable`）。
- 会话接口错误码：400 参数错误，403 目录未授权，404 会话不存在，409 已归档/未归档/运行中，503 目录服务不可用，其余 500。500 和 503 只返回通用提示，详细原因（含 app-server 的 stderr）只写服务端日志。
- 会话文件路径只在服务端使用，不返回给浏览器（会话列表和聊天的 `thread/read` 结果都会去掉 `path`）。
- 已归档的会话不能在网页聊天中打开或继续（聊天请求报错，需先恢复）。

## Claude 会话目录

- 数据来源：Claude Code 为每个会话写一个 JSONL 文件，位置是 `<配置目录>/projects/<编码后的 cwd>/<会话 id>.jsonl`。
  - 配置目录默认是 `~/.claude`，设置了 `CLAUDE_CONFIG_DIR` 时用它（测试用临时目录，不碰真实数据）。
  - 编码规则：cwd 中所有非字母数字字符替换为 `-`。超过 200 个字符时，Claude 会截断并加哈希后缀，所以按前 200 个字符匹配目录。
  - 同名的 `<会话 id>/` 目录存放子代理记录和大的工具结果。
- 实现：`server/agents/claude-sessions.cjs`（读取）和 `claude-sessions-api.cjs`（接口）。
  - 列表：`GET /api/claude/sessions?cwd=&q=&cursor=&limit=&archived=`，`archived=true` 时只列已归档会话，默认（`false`）只列活跃会话。不带 `cwd` 而带 `all=true` 时返回所有目录中最新的 `limit` 个（默认 20）未归档会话，附带 `projectRoot`，供活动中心的 “Recent conversations” 使用；两者都没有时 400。
  - 重命名：`POST /api/claude/sessions/:id/rename`，请求体为 `{cwd, name}`；`name` 去除首尾空白后需在 1-120 字符之间，否则返回 400 `invalid_name`。
  - 归档 / 恢复：`POST /api/claude/sessions/:id/archive`、`POST /api/claude/sessions/:id/unarchive`，请求体为 `{cwd}`。
  - 删除：`POST /api/claude/sessions/:id/delete`，请求体为 `{cwd}`。
  - cwd 必须在授权目录内（与终端相同的检查）。
  - 文件路径不返回给浏览器。
  - 重命名和归档/恢复只写入 `server/agents/claude-session-meta.cjs` 管理的 `~/.pi-web/claude-session-meta.json` 覆盖层（原子写：先写临时文件再 rename），从不改写 Claude 自己的 `.jsonl` 会话文件——Claude 自身的 schema 和并发写入都不受 pi-web 控制。因此重命名和归档/恢复不做“会话是否正在被写入”的占用检查（与删除不同），随时可以操作；只有删除会真正移除文件，需要该检查。删除会话时一并清除它的覆盖层记录。
  - 会话列表中标题的优先级变为：覆盖层里的自定义标题 > 用户自定义标题（`/rename`）> Claude 生成的标题 > 第一条消息。
- 读取方式：会话文件可达几十 MB，服务端是单进程，所以不整读。
  - 头部按 64 KiB 分块读，读到第一条真实用户消息为止，最多读 4 MiB。从中取 cwd、git 分支、创建时间和第一条消息。超过 1 MiB 的单行（如粘贴的图片、大的 hook 输出）直接跳过，不解析。
  - 尾部读最后 256 KiB，取最新的标题和最后一条消息（用户或 Claude 的记录）的时间。
  - 缓存：尾部按文件大小和修改时间缓存，变化后重读。头部找到第一条消息后就不再变化，文件只是变长时继续使用缓存，不重读。
  - 列出某个目录时，清除该目录下已删除文件的缓存；缓存超过 5000 条时整体清空。
- 列表规则：
  - 只列文件名是 UUID 的文件；只列记录的 cwd 与当前目录一致的会话，因为 `/a/b-c` 和 `/a/b/c` 编码后同名。
  - 没有用户消息的文件不显示：打开后就退出的会话，或只含标题记录的小文件，没有可恢复的内容。
  - 已知限制：前 4 MiB 内找不到用户消息的会话（例如第一条消息本身超过 1 MiB，或只执行过斜杠命令、`!` 命令），同样不显示，也不能在这里恢复或删除。
  - “第一条消息”跳过 Claude 注入的用户记录：`isMeta`、`isSidechain`、压缩摘要、工具结果，以及以 `<command-name>`、`<local-command-…>`、`<task-notification>`、`<system-reminder>`、`<bash-input>` 等开头的文本。
  - 标题优先级：用户自定义标题（`/rename`）> Claude 生成的标题 > 第一条消息。
  - 按最后一条消息的时间倒序（也是显示的更新时间；没有带时间的消息时用文件修改时间），每页 50 条（单次请求最多 200）。游标是偏移量。不用文件修改时间：一直开着的 Claude 会不时重写模式、最近输入等记录，文件修改时间变了却没有新对话。最近会话列表按文件修改时间从新到旧读文件，凑满条数后，修改时间早于已选中最旧一条的文件不再读。
  - 刷新会从头重读当前已显示的行数，超过 200 行时分多次请求。切换目录或搜索词时先清空列表，旧目录的行不能再点击。
  - “加载更多”失败只在该按钮上显示重试，已加载的行保留。
  - 搜索匹配标题、第一条消息和会话 id。
- 面板：
  - 只在 Claude 分组展开时加载。页面可见时每 30 秒刷新一次；Claude 终端启动或结束时也会刷新。
  - 每行显示标题、第一条消息（与标题不同时）、文件大小和更新时间；悬停显示 git 分支和会话 id。
  - 被 `resume` 终端打开的会话不在历史中重复显示，由该终端行显示会话标题。
- 恢复 / Fork：点击会话或菜单打开启动对话框，可选择动作（Resume / Fork）和权限（保留确认 / 危险跳过）。
  - 恢复：`claude --resume <id>`。同一会话同一时间只能有一个 `resume` 终端，第二个返回 409 `session_busy`。
  - Fork：`claude --resume <id> --fork-session`，写入新会话，原会话不变，可以与恢复同时进行。
  - 跳过权限时加上 CLI 帮助中探测到的跳过参数（`--dangerously-skip-permissions`）。
  - Claude 终端不支持 `resume-last`。会话 id 不是 UUID 时返回 400，会话不在当前目录时返回 404。
- 删除：删除会话文件和同名的 `<id>/` 目录，不可恢复，需要确认。
  - 为避免删掉 Claude 正在写入的文件（之后会被重新创建成残缺的会话），以下情况返回 409 `session_busy`：
    - 有 `resume` 终端正在恢复该会话；
    - 同目录下有运行中的 Claude 终端（任何启动方式），且它在该会话最后一次修改之前启动。`new`、`fork` 终端写入的会话 id 未知；在任何 Claude 终端里，用户都可以 `/clear` 开始新会话，或 `/resume` 其他会话。
  - 删除也复用聊天发送的外部 Claude 进程登记检查；普通 Shell 或 pi-web 之外的 Claude 登记了该会话且仍存活时返回 409。检查不终止外部进程。异步探测后重新确认本地聊天/终端占用，再同步删除，避免探测期间启动的本地写入者被漏过。未登记的外部写入者仍不能识别。
- 接口错误码：400 参数错误（含重命名的 `invalid_name`），403 目录未授权，404 会话不存在（包括会话文件无法读取），409 会话正在使用（仅删除），其余 500（只返回通用提示，详情写服务端日志）。

## Codex 聊天运行时

- 每个会话一个 `codex app-server` 运行时进程（`server/agents/codex-app-server.cjs`），所有浏览器共用。没有页面在看、也没有进行中的一轮和未决审批时，30 秒后关闭；有进行中的一轮或等待审批时一直保留，一轮结束（或审批回复）后再开始空闲计时。因此在手机上发起一轮后锁屏或关闭标签，这一轮会继续跑完，在电脑上打开同一会话可继续看到。关闭运行中或等待审批的聊天标签时先确认（对话框 “Close chat”）：Cancel 保留标签；Keep running 只关标签，这一轮在后台继续，审批保持等待并让运行时一直保留，可从活动中心、通知或 Agents 重新打开聊天来回复，一轮结束后无人查看时 30 秒关闭运行时；Stop and close 先中断这一轮（与聊天里的 Stop 相同，已没有进行中的一轮也算成功）再关标签，之后运行时空闲 30 秒关闭。排队中的消息不会丢失，但在标签重新打开前保持暂停（见下文排队规则）。是否运行按状态流中的运行时判断，不看标签状态。
- 状态流 `codex_runtimes` 的每个运行时带 `settings`（`model`、`reasoningEffort`、`serviceTier`、`approvalPolicy`：启动或新建时的设置，之后每轮非空的设置覆盖）。
- 运行时每次启动有新的 `runtimeId`；SSE 事件 id 为 `runtimeId:seq`。运行时重启后，浏览器按新运行时从头重放事件，不会因序号重置而漏事件。运行时退出时推送 `codex/closed`，聊天显示 “Reconnecting”；事件流在运行时就绪（`thread/resume` 成功）后才建立；新运行时无法恢复会话（如 `writer_conflict`）时直接返回 JSON 错误，浏览器不再反复重连，显示 “Codex chat disconnected: <原因>” 与 “Reconnect” 按钮。浏览器的 EventSource 读不到被拒绝时的响应，所以聊天会用普通请求再访问一次同一个事件地址，读出 JSON 错误作为原因（这次请求本身也会尝试恢复一次；此时已能连上或服务器不可达时，只显示 “Codex chat disconnected.”）。原因是终端占用（`terminal_owns_session`）时同时显示终端占用提示。
- 新建聊天：Agents 面板 Codex 行的聊天按钮（“New Codex chat”）在当前项目打开空白聊天标签（标题 “Codex Chat · New chat”），此时不启动 Codex、不建会话。第一条消息调用 `POST /api/codex/chat`（`{cwd, text, images, model, effort, serviceTier, approvalPolicy}`，目录须是已授权的项目，否则 403），服务端启动运行时、`thread/start` 建会话并发出这条消息，返回 201 `{threadId, turn}`；之后与打开已有会话相同。标签名改为第一条消息（前 60 字），默认审批策略 `untrusted`。建会话或第一轮失败时不留运行时，消息留在输入框，重试会新建会话。建会话期间切换项目，切回后标签已指向新会话。第一条消息之前不能用 `/compact`、`/review`、Fork。
- 聊天设置（输入框下方 “Chat configuration” 菜单，“Next turn settings”）的权限：Restricted（`untrusted`）/ Ask when needed（`on-request`）/ Full access（`never`），作用于下一轮。选 Full access 前弹出与危险模板运行相同的确认框（“Switch to Full access?”，说明 “Codex stops asking for approval in this chat, so it may edit files and run commands without asking.”，确认按钮 “Switch anyway”）；取消则保持原设置。
  - 新会话刚建好时 Codex 列表可能还没有它：只要它的运行时在，打开聊天仍可用（历史为空）。
  - 之后从 Agents 面板再次打开同一会话，复用这个标签，不另开；会话还没有名字时保留标签原名（第一条消息），不改回 “Codex Chat”。
- 只发图片（无文字）也可以发送。
- Codex 请求的处理（服务端 `server/agents/codex-requests.cjs` 按类型校验回答）：
  - 命令审批：Allow once / Allow for session / Deny / Deny and stop；Codex 建议了命令规则时多一个 “Always allow `<命令前缀>`”，建议了网络规则时按主机显示 “Always allow/block <host>”（规则内容取自请求，浏览器只传选择）。
  - 文件改动审批：Allow once / Allow for session / Deny / Deny and stop。
  - 额外权限（网络、文件读写）：Allow for this turn / Allow for session / Deny，授予的正是请求的权限；卡片列出全部请求的路径（含通配和特殊路径条目）。
  - Codex 提问（“Codex has a question”）：每个问题选一项或填写答案，全部回答后才能 Submit。
  - MCP 服务请求输入：链接模式显示链接（仅 http/https 可点击），完成后点 Done；表单模式按字段填写后 Submit；都可 Decline / Cancel。
  - 其他请求（如动态工具调用 `item/tool/call`、ChatGPT 登录刷新）立即回错误，聊天显示 “Codex asked for …, which Codex Chat does not support; it was declined.”，这一轮不会卡住。
  - 回答格式错误返回 400，卡片保留；请求已不存在返回 409 `approval_expired`。
- 子代理（Codex 的 multi-agent 工具）：
  - 聊天里每次子代理调用显示为一张卡片，标题说明动作（“Started a sub-agent”、“Waited for sub-agents”、“Messaged a sub-agent”、“Interrupted a sub-agent”、“Closed a sub-agent” 等，进行中为 “Starting a sub-agent…”，失败为 “… failed”），下面是任务（Codex 返回加密的任务时不显示）和每个相关子代理的名字、状态（Starting / Running / Done / Failed / Stopped / Closed / Not found）和最新消息（例如等待结束时子代理的最终回复）。名字取任务路径名，同一子代理在后面的卡片沿用。
  - 服务端（`server/agents/codex-subagents.cjs`）跟踪这个会话启动的子代理（`thread/started` 的来源是 `thread_spawn` 的会话，不含 guardian 审核、压缩等内部会话），数据来自子代理调用、`subAgentActivity` 和子代理自己的事件，放在状态流 `codex_runtimes` 每个运行时的 `agents` 里供活动中心使用。同一动作重复出现只更新时间，最多每 30 秒推送一次；父会话开始新一轮时清掉已结束的子代理。
  - 子代理自己的事件不进入聊天，也不影响这一轮的状态（不会把父会话误判为这一轮结束或开始）；子代理的审批和提问照常显示在聊天里，可以回复；父会话这一轮结束时，还在运行的子代理未回复的审批和提问保留并重新显示（父会话自己的仍按一轮结束作废）。
  - 有子代理在运行时运行时不关闭（与进行中的一轮相同），全部结束后再开始空闲计时；某个子代理超过 30 分钟没有任何事件（例如已崩溃）时不再阻止关闭。
- 运行中插话：Codex 在跑时，Enter 或 “Steer” 把消息加入当前这一轮（`POST /api/codex/chat/:id/steer`，app-server `turn/steer`）；“Queue” 排到下一轮，斜杠命令在运行中总是排队。这一轮刚结束或不能插话（review、compact）时返回 409 `no_active_turn`，消息自动排队，这一轮结束后按普通消息发送。插话不会启动运行时，只作用于本聊天已在运行的一轮；请求失败时消息放回输入框。
- 排队的消息（Codex、Claude 共用同一套输入框组件）按会话保存到浏览器 IndexedDB（文字及图片），切换项目或标签、聊天组件被卸载或页面刷新后仍在；刷新恢复的队列一律暂停，用户点击 Retry 才继续，避免自动重发。队列栏显示 “n queued · sends after this reply” 和每条排队消息的内容（单行截断，悬停看全文，附图时注明图片数），每条可单独用 × 移除，Clear 清空全部。这一轮结束后自动发送排队的第一条；发送失败时显示 “n queued · sending failed” 并给出 Retry 按钮，不会静默卡住，也不会丢弃队列。新聊天的第一条消息还在创建会话时排队的消息，在聊天拿到会话 id 后跟着转过去，不会丢失。聊天组件重新挂载时（例如关掉聊天后再打开），如果队列里还有消息而聊天没有正在跑的一轮，队列显示为 “n queued · paused”，不会自动发送可能已经陈旧的消息，点 Retry 才发送，点 Clear 清空；每次挂载只判断一次。Codex Chat 和 Claude Chat 都在加载完会话、知道这一轮是否还在跑之后才判断（Codex 看 `thread/read` 的会话状态 `active`，重新打开时直接显示为运行中），加载期间队列也不发送：一轮进行中重新挂载（重新打开标签，开发环境下 Fast Refresh 重挂组件）时，队列保持 “sends after this reply”，这一轮结束后照常自动发送，不会被误判为陈旧而暂停。
- 文件改动显示为差异：新增文件全部为 “+” 行，删除文件全部为 “-” 行，修改显示 Codex 给出的 hunk（重命名时目标为新路径）；默认折叠，点开文件行查看。
- 任务列表：`turn/plan/updated` 显示为 “Tasks” 卡片（“n/m done”，○ 待做 / ◐ 进行中 / ● 完成），每轮一张，更新时移到最新位置。Codex 不把计划更新写入会话文件，所以只在运行时事件里可见（实时或重放缓冲）；运行时关闭后重新打开，任务列表不再显示。
- Fork（都在新标签打开，原聊天不变）：
  - 输入框 “More → Fork chat” 复制整个会话。
  - 用户消息上的 “New session” 从这条消息分叉：保留它之前的各轮（`POST /api/codex/chat/:id/fork`，`{lastTurnId}` 为上一轮的 id，含该轮），这条消息放进新标签的输入框，可修改后发送。会话第一条消息没有之前的轮，不显示该按钮；运行中不能 Fork。
  - 服务端在单独的短命 app-server 进程里调用 `thread/fork`（`excludeTurns: true`），等进程退出后才返回。原因：app-server 对它加载过的每个会话（包括 fork 出的新会话）一直保持写入者身份，`thread/unsubscribe` 也不释放；在原会话的运行时里 fork，新会话的运行时会报 “already has an active writer”。Fork 不启动运行时，也不检查终端占用。
- 错误显示：
  - `error` 且 `willRetry: true`：显示 “Codex is retrying: …”，这一轮继续，收到新的条目或一轮开始后提示消失。
  - `turn/completed` 带 `turn.error`：显示 “Turn failed: …”。
  - 会话被另一个 Codex 客户端（如 ChatGPT 桌面端）占用（app-server 报 “already has an active writer”）：409 `writer_conflict`，提示完全退出该应用后重试，或从 Agents 面板 Fork。
- 聊天接口错误码：400 参数错误，403 目录未授权，404 会话不存在；409 用于已归档、正在归档/删除或有一轮在跑（`session_busy`）、终端占用（`terminal_owns_session`、`terminal_conflict`）、`writer_conflict`、审批已过期（`approval_expired`）、没有进行中的一轮（`no_active_turn`）；503 app-server 不可用；其余 500。app-server 自身的错误（`rpc_error`）、超时和运行时退出原因会显示，但其中的文件路径替换为 `<path>`；其他 500/503 只返回通用提示，详情写服务端日志（stderr 只进日志）。

## Claude 聊天运行时

- 每个会话一个 `claude --print --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompt-tool stdio --allow-dangerously-skip-permissions` 进程（`server/agents/claude-chat-runtime.cjs`，接口 `claude-chat-api.cjs`），所有浏览器共用。
  - 打开聊天只读会话文件，不启动进程；第一条消息才启动（已有会话用 `--resume <id>`，新聊天用 `--session-id <新 id>`，Fork 见下）。
  - 没有页面在看、也没有进行中的一轮、未决审批和仍在运行的后台子代理时，30 秒后关闭进程；一轮进行中、有审批或后台子代理（`run_in_background` 的 Agent 调用，一轮结束后还在跑，收到它的 `task_notification` 才算结束）运行时一直保留。因此发起一轮后关掉页面，这一轮和它启动的后台子代理会跑完。后台子代理运行期间，需要重启进程的更改（换模型或权限模式后发送）返回 409 `agents_running`（“A background agent is still running. Change the model or permission mode when it finishes.”），会话也按运行中处理：创建 `resume` 终端、Fork、删除返回 409 `session_busy`。关闭运行中或等待审批的 Claude 聊天标签时与 Codex 聊天相同，先确认 Keep running / Stop and close。
  - `--permission-prompt-tool stdio` 让权限请求走 `control_request can_use_tool`，由浏览器回答；不加这个参数，权限请求会被自动拒绝。`--allow-dangerously-skip-permissions` 只是允许之后切到 `bypassPermissions`，不会直接开启它。
- 接口（所有 POST 请求体都带 `cwd`；cwd 须是已授权目录，会话须属于该目录）：
  - `GET /api/claude/chat/:id?cwd=&before=`：返回 `{session, history, cursor, events, runtime, terminal}`。`history` 是会话文件末尾约 512 KiB 的记录（带 `before` 时取更早的一页，只返回 `history`/`cursor`；`cursor` 为 null 表示已到文件开头）。一行超过窗口时窗口扩大；超过 32 MiB 的行跳过。`events` 是运行时缓冲的事件（最多 2000 条），`runtime` 包含 `runtimeId`、是否运行、模型、权限模式、未决请求和仍在运行的后台子代理（`agents`，每个是它最近的 `task_*` 事件）。`terminal` 非空表示有 `resume` 终端正在写该会话。
  - `GET /api/claude/chat/:id/events?cwd=&after=runtimeId:seq`：SSE。先发 `pi/connected {sessionId, runtimeId}`，事件 id 为 `runtimeId:seq`；`after` 属于当前运行时时只重放之后的事件，否则从头重放；`after` 之后的事件已被挤出缓冲时改发 `pi/reset`（无事件 id），前端重新读取快照（`GET /api/claude/chat/:id`）后再订阅。前端已知的 `runtimeId` 与 `pi/connected` 不同（运行时闲置关闭后被重建）时同样重新读取快照。服务端拒绝事件流（如会话不属于该目录）时，聊天与 Codex 一样再请求一次事件地址读出原因，显示 “Claude chat disconnected: <原因>” 与 “Reconnect”。
  - `POST /api/claude/chat`：新聊天的第一条消息，`{cwd, text, images?, uuid, model, permissionMode, fork?}`，返回 201 `{sessionId}`。带 `fork: {sessionId, at?}` 时新会话是 `sessionId` 的副本（见 Fork）。
  - 消息体（这里和 `/send`）：`text` 与 `images` 至少有一个；`images` 最多 5 张，每张是 `data:image/(png|jpeg|webp|gif);base64,...`（与 Codex 相同），base64 部分不超过 5,000,000 字符（约 3.75 MB 原图），请求体上限 26 MiB。原因：Anthropic API 拒绝超过 5 MB 的 base64 图片，而 Claude 已把图片写进会话，之后每次 `--resume` 都会重发并再次失败。聊天输入框只附加不超过 3.75 MB 的图片，更大的跳过并提示。服务端把图片转成 `{type:"image", source:{type:"base64", media_type, data}}` 内容块放在文字前发给 Claude；推给浏览器的 `user` 事件里图片只剩 `{type:"image"}`（与历史记录的裁剪一致），显示为 “[Image]”。只发图片时会话标题为 “Image”。
  - `GET /api/claude/chat/commands?cwd=`：返回 `{commands: [{name, description, argumentHint, aliases?}], models: [{id, label, resolved, description}], defaultModel}`，供输入框的斜杠命令菜单和模型菜单使用。`models` 来自答复里的 `models`（去掉 `default` 项，它的 `resolvedModel` 作为 `defaultModel`；ID 不合法的项丢弃；最多 50 项），答复里没有 `models` 时保留缓存里的列表。服务端不带会话参数启动一次 `claude --print`，只发 `initialize` 控制请求，读出答复里的 `commands`（包括技能、插件命令）后结束进程；这样不建会话文件，约 0.2 秒。结果按目录缓存 5 分钟（最多 50 个目录）；Claude 列不出（未安装、超时 15 秒、出错）时返回空列表，服务端日志记一条警告，1 分钟内不再重试；答复里没有 `commands` 时保留原来的列表；同名命令只保留第一个。每次启动聊天进程时也发一次 `initialize`，用答复更新缓存，并推送 `pi/commands {commands}` 事件。过滤掉：`__` 开头的内部命令、只能在终端里用的命令（`system/init` 的 `terminal_slash_commands`，如 `/doctor`）、以及 `/clear` 和它的别名 `/reset`、`/new`。
  - `GET /api/claude/chat/:id/agents/:toolUseId?cwd=`：子代理的步骤。Claude 把子代理记录存在 `<会话 id>/subagents/agent-<agentId>.jsonl`，旁边的 `agent-<agentId>.meta.json` 记录它对应的 Agent 工具调用 `toolUseId`；服务端按 `toolUseId` 找到文件，读末尾 4 MiB，返回 `{records, truncated}`（记录带 `parentToolUseId`，裁剪规则同历史）。`toolUseId` 格式不对 400；找不到（旧版 Claude 没存、或 Fork 出来的会话——Fork 不复制 `subagents` 目录）404 “This agent's steps were not saved”；会话文件还没写出时返回空列表。
  - `POST /api/claude/chat/:id/send`（202）、`/interrupt`、`/respond`（`{requestId, decision: allow|allowSession|deny, message?, updatedInput?}`，204）、`/claim`（停止恢复该会话的终端，204）。
- 事件：转发 Claude 的 stream-json 记录（`stream_event`、`assistant`、`user`、`result`、`control_request`；`system` 只保留 init/status 中的模型和权限模式、压缩状态 `{subtype:"status", compacting}`（只在权限模式或压缩状态变化时发，Claude 每次请求都会发的其他状态丢弃）、`compact_boundary`，以及子代理进度 `task_started` / `task_progress` / `task_notification`（`{tool_use_id, description, last_tool_name, status, usage:{tool_uses, duration_ms}}`）），每条加 `piSeq`、`piRuntime`，`assistant` 记录加 `piBlockIndex`（对应流式事件的内容块序号，用于把流式文本替换成最终文本）。子代理的记录带 `parentToolUseId`（Claude 的 `parent_tool_use_id`，即启动它的 Agent 工具调用），不加 `piBlockIndex`；子代理的 `stream_event` 丢弃。Claude 为自己写的压缩摘要（`isSynthetic` / `isCompactSummary`）不转发、历史里也不返回。另有服务端事件：`pi/commands`（见上）、`pi/resolved`（请求已回答，或 Claude 发来 `control_cancel_request` 取消了它）、`pi/closed`（进程意外退出，附原因；Claude 的 `system/init` 报告的会话 id 与本聊天不同——某个命令像 `/clear` 那样换了会话——时停止进程，`code: "session_changed"`，显示 “Claude moved to another session. Start a new chat to continue.”）、`pi/stopped`（进程被主动停止）。一轮结束（`result`）后，缓冲中的 `stream_event` 被丢弃，只保留完整记录。前端的运行状态主要跟随事件（`user` → 运行中，`result`/`pi/closed`/`pi/stopped` → 空闲），不因 POST 成功而设置。
- 状态校准：聊天 SSE 为主；当前会话的工作区推送状态改变、页面重新可见、网络恢复时读取一次快照；运行/审批/后台任务期间可见页面每 15 秒兜底。请求最多等 10 秒，同一时间只有一个；请求开始后的新 SSE 事件或发送/审批操作使旧响应失效。快照补齐消息、审批与后台进度，保留已加载的早期历史；运行时更换则重新连接。
- 聊天界面（Claude Chat 标签，复用 Codex 聊天的消息列表和输入框）：
  - 标题 “Claude Chat · <会话名> · <目录>”；有更早历史时显示 “Load earlier”。
  - 发送时浏览器生成消息 uuid，先显示为待发送，收到同一 uuid 的记录后替换，不重复显示。
  - Claude 在跑时不能插话：输入框提示 “Queue a message for the next turn…”，消息排队，这一轮结束后发送。
  - 运行中输入框上方的活动行说明当前步骤和耗时，便于判断是否卡住：“Running <完整命令>”（Bash）、“<工具名> <文件/模式/描述>”（其他工具）、“Preparing <工具名>”（工具输入还在生成，如写大文件）、“Writing a reply”、“Thinking”，否则 “Working”；后接这一轮已用时间，超过 10 秒没有收到 Claude 的任何事件时再加 “last update <时长> ago”（Bash 运行中不输出过程内容，只能看到耗时）。步骤文字过长时单行截断，耗时部分始终显示在后面不被截掉；点击活动行展开完整内容（保留换行、自动折行，超过 30% 视口高度时可滚动），再点一次收起（Codex Chat 的活动行同样可展开）。压缩对话时显示 “Compacting the conversation…”。服务端对进行中的会话再次发送返回 409 `session_busy`。
  - Esc 或停止按钮中断这一轮（`interrupt` 控制请求）；Claude 以 `result` 结束这一轮，进程保留。主回合已结束、只有后台子代理运行时，关闭标签确认框的 Stop 停止整个 Claude 进程，广播 `pi/stopped` 并清除后台任务。有对话框（如 Settings）或下拉/右键菜单打开时，Esc 只关闭它，不中断这一轮。
  - 模型：菜单列出 Claude 在 `initialize` 答复里给出的模型（和 Claude 自己的 `/model` 菜单一致，例如 Opus (1M context)、Sonnet、Haiku），每项显示名称和它当前对应的具体模型 ID（如 `Haiku · claude-haiku-4-5-20251001`）；未拿到列表前用 Fable / Opus / Sonnet / Haiku 别名。也可以在菜单底部输入任意模型 ID（字母、数字、`._:/-`，可带 `[1m]` 这类后缀）。标题栏显示所选模型和 Claude 实际回报的版本；未选模型时显示默认模型的具体 ID。权限模式：Ask before edits（`default`）/ Accept edits / Plan mode / Bypass permissions。权限模式在运行中也能改：Claude 进程在运行时（包括回合进行中）立即切换（`POST /api/claude/chat/:id/permission-mode {cwd, permissionMode}` 向进程发 `set_permission_mode` 控制请求，返回 `{applied}`；提示 “Permission mode changed to …”）；没有进程或 Claude 拒绝时（进程不是以 Bypass 启动时切到 Bypass 会被拒绝，pi-web 不给每个进程加 `--allow-dangerously-skip-permissions`），提示 “… · applies to the next message”，按下面的规则在下一条消息时生效。模型和没能立即切换的权限模式作用于下一条消息：与运行中进程的启动参数不同时，服务端先停止进程再用新参数启动（比较的是启动时请求的模型别名 `launchModel`，不是 Claude 回报的完整模型名，所以同一模型不会每次重启）。选 Bypass permissions 前同样先确认（“Switch to Bypass permissions?”，说明 Claude 在此聊天中跳过权限确认）。
  - “Allow for session” 可能让 Claude 切换权限模式（如接受编辑），`system` 记录回报新模式后，界面和标签配置随之更新。
  - 工具显示：Bash 显示为命令和输出；Edit / MultiEdit / Write 显示为差异；其他工具显示名称、输入和结果。
  - 任务列表：`TaskCreate` / `TaskUpdate`（Claude Code 2.x 的任务工具）和旧的 `TodoWrite` 不显示为工具调用，而是合成一张 “Tasks” 卡片，放在最近一次改动的位置。新任务的编号取自 `TaskCreate` 的结果（“Task #N created …”），`TaskUpdate` 只更新已知编号（`deleted` 删除）；创建在未加载的更早历史里的任务，其更新被忽略。斜杠命令按输入显示，命令输出显示为提示；“[Request interrupted by user]” 显示为 “Interrupted”。`result` 带 `is_error` 时显示错误提示。
  - Fork（都在新标签打开，原会话不变）：输入框 “More → Fork chat” 复制整个会话；用户消息上的 “New session” 从这条消息分叉，只保留它之前的内容，这条消息放进新标签的输入框（浏览器拿不到图片数据，所以这条消息的图片不会带过去，“[Image]” 占位行被去掉，需要重新附加）。会话第一条消息（已加载到文件开头时）没有之前的内容，不显示该按钮；运行中、未连接或还没有会话时不能 Fork。Agents 面板 Claude 会话菜单的 “Fork to Chat” 同样复制整个会话。
    - Claude 只在开始一轮时 Fork，所以新标签先是空白聊天（标题 “<原名> (fork)”，提示第一条消息会开始 Fork），不读原会话。第一条消息调用 `POST /api/claude/chat`，带 `fork: {sessionId, at?}`（`at` 是所选用户消息的 uuid），标签随后与新聊天一样指向新会话。Claude 写出新会话文件之前，读取接口返回 `session.created: true` 和空历史；第一轮结束（`result`）后聊天重新读取一次，显示复制过来的内容。
    - 服务端找到 `at` 这条用户记录，沿 `parentUuid` 往前找到最近的一条消息（`user` 或 `assistant`；中间的 `system`（如 turn_duration）、`attachment` 等记录跳过，因为 Claude 只能在消息处恢复），以 `--resume <原 id> --fork-session --resume-session-at <该消息 uuid> --session-id <新 id>` 启动；不带 `at` 时不加 `--resume-session-at`。（`--resume-session-at` 是 Claude Code 2.1 的隐藏参数，与 `--resume` 一起使用；`--session-id` 与 `--fork-session` 一起时生效，所以新会话 id 由服务端事先决定。）新会话文件写出之前重启进程会再次 Fork；之后就是普通的 `--resume <新 id>`。进程在写出新会话之前退出时，聊天收到 `pi/closed`（`code: "fork_failed"`），显示 “Claude could not fork the session…”，详细原因（stderr）只在服务端日志里；再发一次消息会重试 Fork。聊天空闲关闭后（无人查看 30 秒）这个未写出的会话就不存在了，标签会报会话不存在，需要从原会话重新 Fork。
    - 错误：原会话不在该目录或 `at` 不在会话文件中 404；`at` 之前没有消息 400；`at` 之后会话被压缩过（`/compact` 或自动压缩，文件里有之后的 `compact_boundary`）400，提示从更晚的消息 Fork——Claude 不能在压缩之前的位置恢复；原会话正在跑一轮时 409 `session_busy`（否则会复制半轮）。Fork 不检查原会话是否被终端占用（只读原文件）。
  - 斜杠命令菜单：输入框以 “/” 开头且没有空格时弹出，列出 Claude 的命令（上面的 `commands` 接口，打开聊天时读取，进程启动后以 `pi/commands` 更新）。按命令名、别名或插件前缀 “:” 之后的部分匹配前缀；每项显示 `/名称`、参数提示（灰色）和说明，列表可滚动，↑/↓ 选择，Enter/Tab 填入（有参数提示时末尾加空格），Esc 关闭。命令作为普通消息发送，由 Claude 执行。
  - 历史输入（与 Codex Chat 共用输入框）：输入框为空时按 ↑ 填入上一条发送过的消息，继续按 ↑ 逐条往前（到最早一条停住），↓ 往回，回到最新之后清空。填入的内容被改动后，↑/↓ 恢复为移动光标。没有方向键的触屏设备（手机）用工具栏的时钟按钮 “Input history” 打开历史列表：最新的在上，去重，最多 50 条；点选一条替换输入框内容并聚焦，之后 ↑/↓ 从这一条继续；再点按钮、按 Esc、点列表外或开始输入都会关闭列表。Pi 聊天的输入框也有同一个按钮，打开的就是原来空输入框按 ↑ 弹出的历史菜单。
  - `/clear`（及 `/reset`、`/new`）被拒绝（400 “/clear would move this chat to a new Claude session. Start a new chat instead.”）：Claude 执行它会换一个新会话 id，聊天就跟丢了会话。要清空请新开聊天。
  - `/context` 等本地命令：Claude 实时发来一条合成的 `assistant` 消息（`model: "<synthetic>"`），会话文件里存成同一 uuid 的 `system/local_command` 记录；历史读取把它转换成同样的 `assistant` 记录（`message.id` 取 uuid），所以实时和重新加载显示一致。
  - `/compact`（以及自动压缩）：压缩期间输入框上方显示 “Compacting the conversation…”，完成后在该位置显示提示 “Conversation compacted”（来自 `compact_boundary`）；Claude 随后回放的 “Compacted” 命令输出不再单独显示，摘要内容不显示。
  - 后台子代理在聊天顶部另列最后活动时间，5 分钟无进度显示 “No activity for … · May still be working”。只提示、不自动终止；主回合空闲时可点 “Stop background work” 明确结束后台工作。进度记录带服务端 `updatedAt`，刷新后仍能判断停滞时间。
  - 子代理：Agent（旧版 Task）工具调用下有 “Agent steps” 折叠行，显示子代理状态：运行中带闪烁圆点和 “Running <最近的工具>”，之后是工具调用次数和已运行时长（来自 `task_progress`）；结束后显示 “Done”，失败或被停止时显示状态（红色）。后台子代理（`run_in_background`）的工具调用会立即返回，是否仍在运行以 `task_*` 事件为准（收到 `task_notification` 才算结束）。运行时的 `runtime.agents` 列出仍在运行的后台子代理的最新进度，重新打开聊天时先用它，这样长会话的事件缓冲丢掉了早期事件也能看出还在运行；Claude 进程停止或退出（`pi/stopped`、`pi/closed`）时，尚未结束的子代理显示为 “stopped”（红色），因为它们随进程一起结束。没有 task 事件时（如重新打开的历史会话）以工具调用是否完成为准。展开时读取子代理步骤接口，与本次运行中实时收到的子代理记录按 uuid 合并；展开期间子代理每多用一次工具（后台子代理的记录不会实时推送）、以及结束时都再读取一次。显示子代理的文字、命令、工具调用（嵌套的 Agent 调用可以继续展开），不显示它的提示词（就是工具输入）。没有保存也没有实时记录时显示 “Steps are not available for this agent.”。主对话里不显示子代理记录。
- 权限卡片（`control_request can_use_tool`）：
  - 普通工具：显示命令 / 差异 / 输入 JSON、文件路径和原因；按钮 Allow、Allow for session（仅当 Claude 给出建议规则时，同时应用这些规则）、Deny。
  - `ExitPlanMode`：显示计划，按钮 “Approve plan” / “Keep planning”。
  - `AskUserQuestion`（“Claude has a question”）：每个问题选项或填写 “Other answer”，全部回答后 Submit，答案按问题文本放进 `updatedInput.answers`（多选用 “, ” 连接）；Skip 为拒绝。
  - Claude 取消请求（`control_cancel_request`）或请求已不存在时，卡片消失；回答已过期的请求返回 409 `approval_expired`。
- 入口：Agents 面板 Claude 分组中点击会话，或菜单 “Open in Chat”；分组的聊天按钮（“New Claude chat”）打开空白聊天，第一条消息创建会话，标签名改为第一条消息（前 60 字）。项目栏、活动中心和通知中的 Claude/Codex 聊天条目打开对应标签；没有标签时新开的标签沿用运行时当前的模型和权限（Codex 为模型、推理、服务等级和审批策略），运行时已结束时用新聊天的默认值（Codex `untrusted`，Claude `default`）。
- 状态：运行时状态通过工作区状态 SSE 的 `claude_runtimes` 推送（`idle` / `running` / `approval`）；主回合结束后仍有后台子代理时保持 `running`，任务结束时重新推送，并带进程启动时的模型别名 `model`（默认模型为 null）和当前权限模式 `permissionMode`（Claude 回报权限模式变化时也推送），用于项目栏活动、通知（kind `claude`）和 Agents 面板的状态点。
- 接口错误码：400 参数错误（含不支持的模型、权限模式），403 目录未授权，404 会话不存在；409 `session_busy`、`agents_running`、`terminal_owns_session`、`external_owns_session`、`external_still_running`、`approval_expired`、`no_active_turn`；503 进程不可用或控制请求超时（10 秒）；其余 500。

## 任务模板

把常用的 Claude/Codex 终端启动存成模板，在当前工作区一键启动。

- 模板字段：名称（1–80 字，也是终端标题）、CLI（Codex / Claude）、权限（Codex：`confirm` / `on-request` / `never` / `bypass`；Claude：`confirm` / `plan` / `accept-edits` / `bypass`）、模型（可选）、第一条消息（可选，≤ 8000 字）、联网搜索（仅 Codex）、适用范围（本工作区或所有工作区）。
- 存储：服务端 `~/.pi-web/task-templates.json`（0600，先写临时文件再改名），所有浏览器共用；最多 100 个。本工作区模板按 realpath 匹配文件夹。
- 接口：`GET /api/task-templates?cwd=` 返回所有工作区的模板和该文件夹的模板（按名称排序）；`POST` 新建（201）；`PUT /:id` 修改；`DELETE /:id` 删除（204）。400 参数错误（`{error, code}`），404 模板不存在，409 已达上限，405 其他方法。修改请求拒绝跨站来源（未设密码时也拒绝），因为点击 Run 会执行模板里的消息。
- 运行：用现有的 `POST /api/terminals`，带模板字段和 `title`，终端在当前工作区启动并打开标签。Codex 模板默认保留终端滚动缓冲（`noAltScreen`）。`bypass` 模板每次运行前都要确认。
- 变量：名称和第一条消息可以写 `{{project}}`（文件夹名）、`{{cwd}}`（文件夹路径）、`{{branch}}`（当前 Git 分支，读 Git 总览接口，不 fetch）、`{{file}}`（本浏览器在该项目里最近打开的文件，相对路径）、`{{date}}`（本地日期 YYYY-MM-DD），运行时按项目填入；其他 `{{…}}` 原样保留；名称填入后超过 80 字时终端标题截断。某个变量在项目里没有值（如不在分支上、还没打开过文件）时，该项目不启动并说明缺哪个值。编辑框下列出可用变量。
- 批量启动：所有工作区的模板在 ⋯ 菜单有 “Run in projects…”，列出项目栏中的项目（当前项目默认勾选，最多 30 个），逐个启动并显示每个项目的结果（Started 或错误）；当前项目的终端打开标签，其他项目的终端出现在各自的 Agents 列表。`bypass` 模板在对话框中显示警告，按钮为 “Run anyway”。
- 界面：Agents 面板顶部的 Templates 分组（默认折叠，显示数量）；“＋” 新建；每行显示 CLI、名称、权限、模型，点击运行，⋯ 菜单 Run in projects… / Edit / Delete（删除需确认）。新建终端对话框的 “Save as template…” 用当前 CLI 和权限预填模板。出错时在分组内显示。

## 活动通知

跑完、失败或等待审批的任务会留下一条通知，手机和电脑共用同一份列表和已读状态：在手机上发起、锁屏后，回到电脑上能看到结果。

- 存储：服务端 `server/notifications.cjs`，写入 `~/.pi-web/notifications.json`（可用环境变量 `PI_WEB_NOTIFICATIONS_FILE` 改路径；测试和 e2e 用临时文件）。不读写 `~/.codex`、`~/.pi`。文件损坏时从空列表开始（服务端日志有警告），写入失败只记日志，列表仍在内存可用。
- 保留：最近 7 天，最多 200 条，超出的旧条目自动删除。每条事件都会同步重写整个文件。同一个通知文件只应由一个 pi-web 进程使用：两个进程（如 `npm start` 和 `npm run dev`）同时写同一文件会互相覆盖，第二个进程应设置不同的 `PI_WEB_NOTIFICATIONS_FILE`。
- 记录的事件：
  - Codex 聊天：一轮完成（Completed）、失败（Failed，带 `turn.error` 原因）、等待审批或提问（Needs your input）；这一轮中途运行时意外退出算失败（用户停止或服务端正常关闭时先停止运行时，不记录）。被中断（interrupted）的一轮不记录；pi-web 不支持而直接拒绝的请求不记录。标题为会话名，无名字时用第一条消息。
  - Pi 会话：等整次运行结束（`agent_settled`）后，按最后一次 `agent_end` 的最后一条助手消息判断：`stopReason: "error"` 记为失败（带错误信息），用户中止（aborted）不记录，其余记为完成。Pi 自动重试成功、或上下文溢出后压缩并继续成功的，只记一条完成。标题为会话名，否则第一条用户消息。worktree 里的会话同时记录项目根目录，用来找到对应项目。
  - 终端：退出码非 0 或被信号结束记为失败（“Exited with code N” / “Killed by signal …”）；Codex/Claude 终端和项目任务终端（“Task: <脚本>”）正常退出记为完成（Codex/Claude 在等待输入时退出不记：最后一轮已经记过完成，或者还没发过消息）；普通 shell 正常退出、用户点 Stop 停止的终端不记录。Claude/Codex 终端运行中还会记录：等待审批（Needs your input，附审批内容）和一轮完成、等待下一条消息（Finished，Claude 附最后一条回复，见“Terminal 活动状态”）。
- 已读：同一个聊天、会话或终端有新通知时，它之前未读的通知自动标为已读（只需关注最新状态；同一聊天连续两个审批时，只有后一个显示为未读，两个审批卡片仍都在聊天里）。点击通知标为已读，“Mark all read” 全部标为已读；已读状态保存在服务端，所有设备同步。接口 `POST /api/notifications/read`，请求体 `{"ids": [...]}`（最多 500 个）或 `{"all": true}`，返回 `{changed}`；格式错误 400，非 POST 405。
- 推送：通知列表作为 `notifications` 快照（`{notifications, unread}`，新的在前）通过状态 SSE（`/api/agent/running/events`）推送，连接时先发一次完整快照。
- 活动中心（`components/ActivityCenter.tsx`）：项目栏铃铛和中间工具栏的 “Workspace activity” 按钮（手机上也有）打开同一个面板（对话框 “Workspace activity”）。活动数据由 `hooks/useWorkspaceActivity.ts` 在 AppShell 里算一次，项目栏角标、弹出菜单和活动中心共用（规则见 `lib/rail-activity.ts`）。活动中心看的是全局任务状态：包括项目栏里没有打开的项目中运行、等待审批或刚结束的任务。
  - 标题栏的概览（`activity-overview`）汇总所有项目：例如 “1 waiting · 2 working · 1 failed”，什么都没有时为 “Nothing running”。
  - 顺序：当前项目在最前（标 “Current”，空闲时显示 “Nothing running”），然后 “Other workspaces”：其他有运行、等待、失败或刚完成条目的项目（按项目栏顺序，空闲的不列出），每个项目下列出条目；然后 “Projects not in the rail”：项目栏里没有打开、但有运行、等待、失败或刚完成任务的项目（按项目根目录分组，worktree 归到主项目，最紧急的在前），点击项目或条目会把该项目加回项目栏并打开目标；然后是 “Recent conversations” 列表、“Recent” 通知列表、“Usage” 用量和 “Notify this device” 开关。
  - 点击项目名切换到该项目，点击条目切换项目并打开对应的会话、终端或聊天；打开任何东西都会关闭面板。Esc、点击面板外或关闭按钮关闭。
  - 子代理（目前是 Codex 聊天）：条目下缩进列出它启动的子代理（分组 “<条目名> sub-agents”，最多 20 个，运行中的在前，其余按最后活动时间），每行显示状态圆点、名字（Codex 的昵称，否则任务路径名，否则 “Agent <id 前 8 位>”）、最新动作（“Running <命令>”、“Editing <文件>”、“Using <工具>”、“Searching the web”、“Thinking”，结束后为最后一条回复或错误，没有时显示任务）、已运行时长（结束的算到最后一次活动）和状态（Running / Done / Failed / Stopped）；悬停显示任务和最新动作。运行中的子代理超过 5 分钟没有任何事件时，状态改为审批颜色的 “No activity for Nm”。点击打开所属聊天。聊天这一轮已结束但还有子代理在跑时，条目仍算运行中（Working）。
  - 手机上（宽度 ≤ 640px）是贴底的全宽面板（最高 82% 屏幕高度），电脑上是居中弹窗。
  - 铃铛角标为未读数；有等待审批的任务时角标为审批颜色，鼠标悬停显示未读数和等待数。工具栏按钮显示所有项目（包括项目栏里没有打开的）中运行中（含等待）的条目数、审批圆点和未读数；铃铛的审批颜色同样算上没有打开的项目。浏览器标签标题：有等待审批的任务时为 “(N waiting) <项目> - TianForge pi”（N 为所有已打开项目的等待数），否则有未读通知时为 “(N) <项目> - TianForge pi”，都没有时为 “<项目> - TianForge pi”。
  - “Recent conversations” 列表（`components/RecentConversations.tsx`，规则见 `lib/recent-conversations.ts`）：每次打开面板读取一次，Pi、Claude、Codex 会话按最后活动时间混排，取最新 20 条。三种会话都来自所有项目（包括项目栏里没有打开的）：Pi 会话读 `/api/sessions`，Codex 会话读 `/api/codex/sessions`，Claude 会话读 `/api/claude/sessions?all=true&limit=`（所有目录中最新的未归档会话，只读取最新的几个会话文件）。Codex、Claude 列表为每个会话附带所在项目根目录 `projectRoot`，worktree 里的会话归到主项目；没有目录的会话不列出。每行显示标题、项目、类型、状态（运行中 “Working” / 等待审批 “Waiting for approval”，来自状态 SSE；Claude、Codex 会话被终端 resume 时也算运行中）和最后活动时间。点击后切换到所在项目打开该会话或聊天（项目已关闭时重新打开该项目，悬停提示会说明）。某个来源读取失败时其余照常显示，并注明 “Could not load <类型> conversations”；都没有时显示 “No conversations yet”。点击标题可收起或展开列表，收起状态保存在本设备（localStorage `pi-web:recent-conversations-collapsed`）；收起时不读取会话列表，展开时才读取。每行右侧的 × 把该会话从列表中移除（不删除会话本身，也不打开它），保存在本设备（localStorage `pi-web:recent-conversations-hidden`，记录移除时的最后活动时间，最多 200 条，超出时忘掉最早的）；该会话之后有新活动时重新出现。移除后列表用多读取的会话补足 20 条。
  - “Usage” 用量（`components/UsageOverview.tsx`，接口 `GET /api/usage?hours=24|168|720`，读取见 `lib/usage-stats.ts`）：最近 24 小时、7 天或 30 天里 Pi、Claude、Codex 会话的运行时间、token 和费用。运行时间是会话文件里相邻两条记录间隔不超过 5 分钟的时间之和（更长的间隔算空闲）；token 为输入、输出、缓存读、缓存写之和（悬停看分项）；费用只有 Pi 在会话文件里记录，Claude、Codex 只有 token。显示总计和会话数、每小时（24 小时）或每天（7 天、30 天，按浏览器所在时区，第一天可能不完整）token 的柱状图（悬停看 token、运行时间和费用）、按 CLI 分项、按项目（worktree 归到主项目，最多 8 个，token 多的在前，点击切换到该项目，已关闭的项目重新打开）和 token 最多的 5 个会话（点击打开该会话或聊天）。读取 `~/.pi/agent/sessions`、`~/.claude/projects`（含子代理文件，子代理 token 计入所属会话，时间不重复计）、`~/.codex/sessions` 与 `archived_sessions`；只打开窗口开始后修改过的文件，按文件大小和修改时间缓存按小时汇总的结果，未变的文件不再读取，变长的文件只读新增的行（文件开头或上次读到的位置之前的内容变了，说明被改写过，整个重读；还没写完的最后一行等写完再读）；窗口以整点为界。Claude 同一条回复分多行写入时只计一次；Codex 按累计 token 的增量计。默认收起，收起时不读取；展开状态和时间窗口保存在本设备（localStorage `pi-web:usage-collapsed`、`pi-web:usage-window`）。读取失败显示 “Could not read usage”，没有会话时显示 “No sessions in this period”。
  - “Recent” 列表：未读加粗，显示项目、类型、事件、时间，失败时附原因；点击后标为已读，并切换到所在项目打开对应的聊天、会话或终端（项目已关闭时重新打开该项目（加回项目栏）再打开目标；终端记录只在内存中，服务端重启或 “Clear ended” 之后点击终端通知只切换到所在项目）。没有通知时显示 “No notifications in the last 7 days”。
- Agents 面板的任务完成提示（右下角 toast，8 秒自动消失）由新到的通知触发：本项目的 “Task: <脚本>” 终端有新的未读通知（完成或失败）时显示，内容附终端最后几行输出；点击 toast 打开终端并把该通知标为已读。为此，项目任务终端（标题以 “Task: ” 开头，与 Agents 面板的任务分组规则相同）正常退出也记为完成（普通 shell 正常退出仍不记录）。用户点 Stop 停止的任务不记录，所以也不再提示。页面打开前已有的通知不提示。
- 系统推送（Web Push，`server/web-push.cjs`）：每条新通知同时发到开启了 “Notify this device” 且选了该事件的设备，锁屏的手机也能收到。
  - 按设备选择事件：开关打开后下面有 “Notify for” 三个勾选项：Needs input（`approval`）、Failed（`failed`）、Finished（`completed`），默认全选。至少保留一项（剩最后一项时它不能取消，想全部停止就关掉开关）。选择存在该设备的订阅里（`events`，按 approval、failed、completed 顺序）；浏览器重新上报同一订阅时保留原选择；关掉开关再打开会恢复全选。旧版本保存的订阅没有 `events`，按全选处理。只影响系统推送，活动中心和页面内提示仍显示所有事件。
  - 服务端自己实现加密（RFC 8291 aes128gcm）和 VAPID 签名（RFC 8292），只用 `node:crypto` 和 `fetch`，不加依赖；请求走全局 fetch，遵循 `HTTP(S)_PROXY`。推送服务（Google、Apple、Mozilla）只转发密文。
  - 存储：VAPID 密钥和设备订阅在 `~/.pi-web/push.json`（权限 0600，`PI_WEB_PUSH_FILE` 改路径；测试和 e2e 用临时文件）。第一次有设备查询或订阅时才生成密钥；没有这个文件时不发送。最多 20 台设备，超出时丢弃最早的。只接受浏览器推送服务的 https 地址（FCM `fcm.googleapis.com`、Apple `*.push.apple.com`、Mozilla `*.push.services.mozilla.com`、Windows `*.notify.windows.com`，不带端口），公钥须是 P-256 曲线上的点；发送时不跟随重定向。服务端每条通知都会请求这些地址，这样客户端无法让服务端去请求内网或其他地址。推送服务返回 404/410（设备已失效）时删除该设备；其他失败只记日志。VAPID 的 `sub` 默认是项目地址，可用 `PI_WEB_PUSH_SUBJECT` 改（如 `mailto:you@example.com`）。
  - 消息：标题如 “Terminal failed”、“Codex needs your input”，正文为条目名 · 项目 · 详情（失败原因、审批内容或 Claude 终端的最后回复，有才附）；`tag` 和 `Topic` 按聊天、会话或终端区分，同一目标的新消息替换旧消息。TTL 24 小时；完成为普通优先级，失败和等待审批为高优先级。
  - 接口（都是 POST，请求体须为 `application/json`，否则 415）：`/api/push` `{endpoint?}` → `{publicKey, subscribed, events}`（查询用 POST，订阅地址不进日志；未订阅时 `events` 为全部）；`/api/push/subscribe` `{subscription, events?}`（`PushSubscription.toJSON()`）→ 204；`/api/push/events` `{endpoint, events}` → 204，设备未订阅时 404，`events` 为空或含未知事件时 400；`/api/push/unsubscribe` `{endpoint}` → 204。格式错误 400，其他方法 405。设置了密码时需登录；不论是否设置密码，跨站请求都返回 403（否则没有密码时，任何网站都能替用户订阅一个自己的设备，收到所有通知）。
  - 点击系统通知（`public/sw.js`）：
    - 有已打开的 TianForge 窗口时，优先选当前聚焦的、其次可见的窗口，聚焦它并发消息给页面；该窗口停在其他页面（如登录页）时改为在其中加载 `/?notification=<id>`（不能加载时新开窗口）。没有窗口时新开 `/?notification=<id>`。
    - 窗口还在加载、没收到消息时：Service Worker 记住这条（30 秒内），页面加载完成后发 `pi-web:ready`，再发一次；页面收到后回 `pi-web:notification-received`。
    - 需要登录时，登录页保留 `notification` 参数，登录后打开它。
    - 页面等项目恢复完成后关闭活动中心、把该通知标为已读，并像点击 “Recent” 条目一样打开目标；项目已关闭时重新打开该项目再打开目标；通知已被清理（找不到）时打开活动中心。
  - 开关（活动中心底部 “Notify this device”，`components/PushNotificationsToggle.tsx`）：打开时请求通知权限、等 Service Worker 激活（`navigator.serviceWorker.ready`）后用服务端公钥订阅并上报；关闭只取消本设备。订阅所用的公钥与服务端不同（`push.json` 被重置过）时先取消旧订阅再重新订阅。不能开启时显示原因（`lib/push-support.ts`）：
    - 非安全来源（HTTP 局域网地址）：浏览器只允许在可信 HTTPS 下推送，需通过 `*.ts.net` 地址（Tailscale Serve，见 README）或 localhost 打开。
    - iPhone / iPad：需 iOS 16.4 以上，并把 TianForge 添加到主屏幕、从主屏幕打开。
    - 浏览器已拒绝通知权限：提示到站点设置里允许。
  - 退出登录不会取消订阅（目前没有退出登录的界面）；推送内容只含标题、项目名和详情（失败原因、审批内容、Claude 终端最后回复的前 300 字）。
- 正在查看的标签自动标为已读：窗口在前台且有焦点时，当前项目活动标签对应的聊天、终端（含终端方式的 Codex 聊天）或 Pi 会话（Pi 标签上选中的会话）的未读通知，在到达时、切换到该标签时、窗口重新获得焦点时标为已读（`unreadNotificationsForTab`）。手机上侧栏盖住标签时不算在看。

## 状态模型

- `idle`：可输入新任务。
- `running`：模型生成、工具执行或终端进程运行。
- `approval`：存在结构化审批请求。
- `ended`：Terminal 已自然结束。
- `stopped`：用户主动停止。
- `failed/offline`：进程异常或连接不可用。

Codex Chat 的审批来自 app-server 协议，Claude Chat 的审批来自 stream-json 的 `can_use_tool` 控制请求；Claude/Codex 终端的审批来自下面的活动状态，普通 shell 终端不推断审批。

### Terminal 活动状态

Claude/Codex 终端运行时带 `activity`：`working`（正在跑一轮）、`waiting`（等待下一条消息）、`approval`（等待审批或回答问题）；普通 shell、Windows 上的 Claude、还没报告过的 Codex 为 `null`（按运行中处理，与以前相同）。终端结束后为 `null`。

- Claude：启动时用 `--settings` 加四个 hook（不改用户的 `~/.claude` 设置，用户自己的 hook 照常运行）：`UserPromptSubmit` → working，`Stop` → waiting（附 `last_assistant_message`），`Notification`（`permission_prompt|elicitation_dialog`）→ approval（附提示文字），`Notification`（`idle_prompt`，Claude 停在输入框约 60 秒后发出）→ waiting，不记通知（拒绝审批、本地命令等没有 `Stop` 的情况靠它纠正）。hook 运行 `server/terminal-hook.cjs`，把状态 POST 到 `/api/terminal-hook`（`server/terminal-hook-api.cjs`）：
  - 地址来自环境变量 `PI_WEB_TERMINAL_HOOK_URL`（本机地址；服务监听 0.0.0.0 时用 127.0.0.1，监听 :: 时用 [::1]，其他地址原样使用；HTTPS 时不校验证书），凭据是每个终端随机生成的 `PI_WEB_TERMINAL_HOOK_TOKEN`；这两个变量只加给 Claude 终端。
  - 接口不需要登录，靠 token 认证：token 不对返回 404，状态非法 404，请求体不是 JSON 400，非 POST 405。另外只接受来自本机地址的请求（403），这只是额外防护：经本机反向代理（如 Tailscale Serve）来的请求也显示为本机地址。
  - token 在 Claude 运行的所有命令的环境里都可见，所以 Claude 自己跑的命令能伪造本终端的状态和通知文字（最多 300 字）；只影响这一个终端。
  - 脚本 1 秒内读完 stdin、3 秒超时，总是静默退出 0，服务不在时不影响 Claude。
  - 新 Claude 终端一开始是 waiting。审批时 Claude 不再发 hook，所以在终端里按 Enter 或数字键选择后改回 working；按 Esc 或 Ctrl+C（中断这一轮或拒绝审批）改为 waiting，不记完成通知（Esc/Ctrl+C 没真的中断时，下一个 hook 会纠正）。只移动方向键不改变状态。
- Codex：没有可用的 hook（`notify` 设置会覆盖用户自己的 `notify`；hooks 需要逐个信任），改为读终端标题（OSC 0/2）：盲文 spinner 开头（如 “⠦ Reply OK | work”）→ working，含 “Action Required”（“[ ! ] / [ . ] Action Required | …” 闪烁）→ approval，其他 → waiting。标题跨输出块时拼接后再解析。在 working/approval 时按 Esc 或 Ctrl+C 立即改为 waiting 且不记通知（和 Claude 相同；没有真的中断时 spinner 标题会改回 working），其他输入不改变 Codex 的状态。
- 通知：进入 approval 记一条 “needs your input”；从 working 或 approval 变为 waiting 记一条完成（“Waiting for your next message” 或 Claude 的最后回复）；启动时的 waiting、Esc/Ctrl+C 中断和 Claude 的 idle 纠正不记录（活动中心仍会把它列为 “completed” 30 秒，因为界面只看状态变化）。同一终端的新通知把旧的未读通知标为已读。
- 界面：活动中心和项目栏里，approval 显示为等待审批，working 和 `null` 显示为运行中，waiting 不算运行中（刚从 working 变为 waiting 时列为 “completed” 30 秒）；项目栏的运行数、Agents 面板 Codex/Claude 分组的运行数同样不算 waiting 的终端（`terminalIsBusy`）。Agents 面板的终端行显示 “needs approval / waiting for input / working”，圆点分别为审批色、灰色、运行色。

## 所有权规则

- 同一 Session 不能被 Chat 和 Terminal 同时作为写入者。
- Terminal → Chat 交接必须先中断、等待状态落盘，再释放 Terminal。
- 过期审批应清理并给出可继续操作的提示。
- 读取模型或 Session 元数据不得隐式接管正在运行的 Session。
- Codex 聊天只在写操作时接管会话：发送消息、`/compact`、`/review`、回复审批、中断。打开聊天（GET）、事件流（SSE）和对账不接管。
  - 有 `resume` 终端在写该会话：发送时先停止该终端再开始这一轮。若打开聊天时终端仍在写且没有聊天运行时，返回 409 `terminal_owns_session`，聊天显示 “Stop terminal / Cancel”；确认后调用 `POST /api/codex/chat/:id/claim`（`{"terminals":"ignore"}`，只停止恢复该会话的终端，不动同目录其他 Codex 终端）并重新加载历史。
  - 同一目录下有运行中、会话未知的 Codex 终端（`new`、`resume-last`、`fork`）：发送返回 409 `terminal_conflict`（附终端列表），草稿保留，聊天显示 “Stop terminal / Continue anyway / Cancel”。“Stop terminal” 停止这些终端；“Continue anyway” 之后本标签的写请求带 `terminals: "ignore"`，不再询问。之后需再次发送。
  - 停止了终端且聊天运行时空闲时，重启运行时以读取终端写入的最新历史。
- 创建 `resume` 终端时：该会话正在归档/删除（`session_busy`）、聊天标签仍打开（`chat_input_owned`，需先关闭聊天）、聊天正在运行一轮或有审批（`session_busy`）时返回 409，不会中断聊天里正在跑的一轮；聊天空闲则先关闭聊天运行时再启动终端。聊天接管期间，`resume` 终端的输入被拒绝（`chat_input_owned`）。
- 归档或删除 Codex 会话时，整个过程持有删除锁：期间不能启动聊天运行时或创建 `resume` 终端（409 `session_busy`）。若聊天运行时非空闲或有终端正在恢复（`resume`）该会话，返回 409（`session_busy`），面板显示“先停止聊天或终端”；空闲的聊天运行时先关闭，关闭后再检查一次是否有新的写入者，再执行操作；对已归档的会话再次归档直接返回 409，不关闭运行时。
- Claude 会话：同一会话同一时间只允许一个 `resume` 终端；删除时的写入者判断见“Claude 会话目录”。
  - Claude Chat 与 `resume` 终端互斥：有 `resume` 终端在写该会话时，聊天显示 “This session is open in a Claude terminal” 和 “Stop terminal”，发送返回 409 `terminal_owns_session`；点击后调用 `claim`（先 Ctrl+C 再停止终端）并重新加载历史。
  - Claude Chat 与 pi-web 之外的 Claude 互斥（例如在电脑终端里用 `claude -c` / `claude --resume` 打开了同一会话）：两个进程各自只有启动时读到的上下文，并交替写同一个会话文件，对话会分叉。服务端读 Claude 自己的进程登记 `<Claude 配置目录>/sessions/<pid>.json`（含 `sessionId`、`status`），只算仍在运行、启动时间与登记的 `procStart` 一致（防 pid 复用）、且不是 pi-web 自己启动（不是服务进程的子孙进程）的进程。聊天没有运行中的进程时：读取会话返回 `external: [{pid, name, status, entrypoint}]`，聊天显示 “This session is open in Claude on this computer（and it is working）…” 和 “Close it and continue here”；发送（会启动 Claude 时）返回 409 `external_owns_session`（附 `external`）。点按钮先确认（“Close Claude on this computer and continue here? A reply it is writing there stops.”），再调用 `claim`（`{external: true}`），服务端向这些进程发 SIGTERM 并等待退出（最多 5 秒，未退出返回 409 `external_still_running`），然后重新加载历史。只能检测运行 pi-web 服务的这台电脑上的 Claude。反过来，pi-web 聊天运行中时在电脑上打开同一会话，Claude CLI 不会提示，需先在 pi-web 里等这一轮结束。
  - 创建 `resume` 终端时：聊天正在跑一轮或有审批返回 409 `session_busy`；聊天空闲则先停止聊天进程，聊天标签可稍后重新打开。
  - 删除 Claude 会话时，聊天进程存在或正在启动返回 409 `session_busy`（“Close the chat first”）。
  - 删除成功后，若该 Claude 会话的 Chat 标签仍打开，同时关闭该标签，不留下指向已删除会话的死页面。
  - 已知限制：只识别 pi-web 启动的 `resume` 终端。`new` / `fork` 终端里用 `/resume` 切到该会话、普通 Shell 里运行的 `claude`、pi-web 之外的 Claude 都无法检测；两个进程同时写同一会话文件会导致历史错乱。终端所在目录通过符号链接与聊天目录不同时也不会匹配（不做 realpath）。
- 只有 `resume` 终端算作其 `sourceSessionId` 会话的写入者；`fork` 终端记录的是父会话 id，但写的是新会话，不会被父会话的聊天停止，父会话也不会因此从列表隐藏。

## 验收标准

- 服务端进程缺失或 spawn 失败时返回可恢复错误，不导致 TianForge pi 崩溃。
- 终端重连不重复或丢失缓冲区输出。
- 切换标签后草稿、模型与权限配置不丢失。
- 审批卡片只针对真实协议审批请求显示；Codex 的每个请求要么显示卡片，要么立即被拒绝，不会让一轮一直等待。
- 一个 Chat 的消息和 Thinking 不重复渲染。
- 模板变量按项目填入；缺值的项目不启动并说明原因，其他项目照常启动。
- 用量统计只计时间窗口内的记录；Claude 同一条回复只计一次，Codex 按累计值的增量计。

## 后续计划

- 跨项目任务队列（任务模板、变量和批量启动已实现，见上）。
- Claude / Codex 的费用估算（运行时间、token、Pi 记录的费用和按天趋势已实现，见活动通知中的 “Usage”）。

## 依赖

- [多项目工作区](./multi-project-workspaces.md)
- [Session 可靠性](./session-reliability.md)
