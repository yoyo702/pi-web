# 待回复提醒与最新内容恢复

Pi 在普通最终回复里提出“要我继续吗？”时，模型已经结束这一轮，但用户还有问题要回答。本功能让这类问题持续可见，避免用户切换工作区后误以为任务中断。它不代替正式权限审批，也不自动发送回答。

进度说明和以后才会提出的请求（例如“检查完再请你确认合并”）按普通完成处理。明确说明“现在不需要你操作”也会撤销本条消息前面推断出的待回复提示。同一条消息后面如果又明确提出当前需要回答的问题，会保留该问题。实际的权限审批、合并确认仍由各自的操作流程处理。

## 如何使用

- 其他会话有待回复问题时，页面顶部显示项目、会话、问题摘要和 **Open conversation**；多个问题可从 **View all** 进入工作区活动。
- 会话列表显示 **Reply requested**；工作区等待标识和活动中心保留该会话，问题不会随 30 秒的“刚完成”窗口消失。通知标成已读也不会清除待回复状态。
- 当前会话的输入框上方显示同样的提示，**View question** 重新加载最新内容并滚到底部。旧会话没有通知元数据时，也会从已加载的最后回复识别问题。
- 发送新的普通消息、收到更新的任务结果或使用 **Dismiss reminder** 后清除提醒；关闭提醒不回答问题、不取消任务。Notices 提示的五秒关闭规则不适用于此持续状态。
- 编号、加粗和行内代码按 Markdown 渲染，换行保留；旧摘要中压平的编号列表做有限兼容。摘要可滚动、选取文本，预览中的链接和媒体不激活。

## 实现与限制

| 入口 | 责任 |
| --- | --- |
| `lib/pi-notification.ts` | 在最终 `stop` 回复末尾三段中保守识别明确的确认/选择/提供信息请求；跳过代码块、引用、否定表达，限制扫描 4,000 字符、摘要 800 字符 |
| `lib/rpc-manager.ts` | 任务稳定结束后发布提示；普通 prompt 接受时清除，异步记录通过 prompt 序号避免旧结果盖过新任务 |
| `server/notifications.cjs`、`notifications-api.cjs` | `replyPending` 与 `read` 分离，沿用七天/200 条持久化和 SSE 快照；POST `/api/notifications/read` 的 `{ids,resolveReplies:true}` 只关闭指定提醒 |
| `lib/rail-activity.ts`、`hooks/useWorkspaceActivity.ts` | 把未解决的 Pi 问题归到项目等待项，支持新设备和已关闭项目；不把它加入实际运行实例，不因此拦截关闭工作区 |
| `components/ReplyReminder.tsx`、`ReplyQuestion.tsx` | 跨会话提醒、当前会话提示、安全 Markdown 摘要与显式定位操作 |
| `components/SessionSidebar.tsx`、`ActivityCenter.tsx`、`RecentNotifications.tsx` | 列表标识、工作区归属、问题摘要和既有的跨项目打开流程 |
| `server/web-push.cjs` | 已订阅设备的“需要输入”事件选项接收新问题提醒；系统通知使用“needs your reply”标题 |

识别是保守的文本启发式，可能漏掉不明确的问句，也可能误判；用户可关闭提醒。它不会创建 `extension_ui_response`，不会执行方案或维持模型运行。原有通知不会在更新时批量扫描历史或重新推送；打开旧会话时的本地识别可补上当前问题提示，跨设备持久提醒来自更新后的任务结果。

## 为什么切回会话可能看不到最后回复

过去会记住每次浏览的 leaf，并在后台任务结束后恢复这个旧 leaf：即使磁盘已经有最终答复，页面仍只加载旧节点之前的内容，还会记住新的文件时间，后续探测也不再刷新。

现在自动恢复请求携带 `followLeaf=1`，`lib/session-tree.ts` 的 `followSessionLeaf()` 沿唯一后继走到最新节点；遇到分支点不擅自选择。`hooks/useAgentSession.ts` 用本地 `pi-web:active-leaf:mode:<sessionId>` 区分自动位置和显式 `pinned` 历史浏览。显式上下文请求保持原有精确节点语义。**View question** 是用户主动回到最新位置的操作。

## 验证

```bash
node --require ./server/test-env.cjs --test components/ReplyReminder.test.mjs lib/activity-notifications.test.mjs lib/rail-activity.test.mjs lib/activity-center.test.mjs lib/session-tree.test.mjs server/agents/notifications.test.cjs server/agents/web-push.test.cjs lib/rpc-manager.test.mjs
node_modules/.bin/tsc --noEmit
npm run lint
node_modules/.bin/playwright test e2e/reliability.spec.ts e2e/background-approval.spec.ts --grep 'finished background Pi question|read Pi question' --list
```

自动化检查问题与普通完成的区分、代码/引用和取消结果、已读后仍待回复、重启后的元数据、按目标/显式 ID 清除、Markdown 编号/加粗/代码、链接和媒体不激活、工作区等待项、唯一后继和循环/分叉。测试使用临时通知文件，不修改真实会话或指令。

浏览器用例覆盖桌面/手机的自动旧 leaf、显式历史节点、查看最新问题和其他工作区的已读问题。当前环境执行单元/SSR、类型与 lint；浏览器用例仅做发现，尚未实跑真实页面、滚动定位和移动端触摸。正式部署需确认服务已加载新的通知逻辑；刷新页面不能替代服务器模块重启。
