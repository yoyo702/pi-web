# 手机恢复连接与会话历史同步

手机锁屏、切换应用或更换网络后，已经打开的 Pi 会话应补齐断开期间的消息及当前任务、压缩和询问状态，无需重新激活会话。桌面标签恢复时使用同一套逻辑。

## 用户行为

- 返回可见页面、恢复网络、页面从浏览器缓存恢复或窗口重新获得焦点时，重新建立实时连接并读取当前会话历史与状态。
- Pi SSE 没有历史回放。每次重新连接后补读分页历史，填上漏掉的消息；只重连不足以恢复这些内容。
- 全局运行状态与当前页面不一致时，核对所选 Pi 会话，恢复另一台设备启动的任务。全局状态流也在页面恢复时重建并获取快照。
- 空闲页面继续使用原有 15 秒文件时间探测；文件变化后同时读取历史和任务状态。自动恢复位置沿唯一后继推进，空闲时显式固定的历史节点仍保持原位置。
- 不重发用户消息，不回答或取消询问，也不因为浏览器断开而终止后台任务。

## 实现入口

| 文件 | 职责 |
| --- | --- |
| `lib/page-resume.ts` | 监听 `visibilitychange`、`focus`、`online`、`pageshow`，仅在可见页面触发，500 毫秒内合并重复事件；卸载移除监听 |
| `lib/session-read.ts` | 会话历史、恢复状态与 meta 读取使用 `cache: no-store`，10 秒超时覆盖响应头及 JSON 正文；取消或超时后即使旧传输不配合也结束等待 |
| `hooks/useAgentSession.ts` | SSE `connected` 重连补读、手机恢复校准、全局运行差异校准、空闲探测；历史请求可被更新请求替代，忽略旧会话、旧分支与旧本地运行的迟到结果 |
| `hooks/useWorkspaceStatus.ts` | 共享状态连接在页面恢复时关闭旧流、取消旧快照请求、清理退避并重连；忽略旧流后续帧，最后一个订阅者离开后移除恢复监听 |
| `/api/sessions/[id]`、`/state`、`/meta` | 现有分页历史、只读任务状态及文件时间探测，无需新接口或依赖 |

历史读取完成后恢复运行、压缩、排队消息和扩展询问。读取期间到达的生命周期事件优先于旧状态响应；完整新消息越过待返回的历史请求时，用更新读取替代旧读取，避免旧响应擦掉刚显示的消息。只读状态同步不会主动创建 Pi runtime；已存在的会话事件连接按原有规则连接或重连。

## 验证与维护

```bash
node --require ./server/test-env.cjs --test lib/page-resume.test.mjs lib/session-read.test.mjs lib/workspace-status-refresh.test.mjs lib/session-tree.test.mjs lib/session-background-sync.test.mjs components/ReplyReminder.test.mjs
node_modules/.bin/tsc --noEmit
npm run lint
node_modules/.bin/playwright test e2e/reliability.spec.ts --grep 'fills missed history|idle phone restores' --project=mobile-chromium
```

单元测试验证隐藏页面不触发、恢复事件合并与监听清理、请求禁用缓存、响应头/正文挂起超时、取消非协作读取后可再次同步，以及原有全局快照和分支跟随逻辑。浏览器用例检查保持会话打开时的重连、`pageshow`、`online` 补齐消息，以及恢复另一设备的运行和询问界面；应看到新消息/询问，已结束任务不再显示运行状态。

当前环境单元测试、类型和 lint 可执行；浏览器测试服务因本地端口 `listen EPERM` 无法启动，真实手机恢复和浏览器布局尚未验收。验证应使用测试夹具，不读取真实用户会话。网络不可达时无法取得新数据，后续恢复事件和原有低频核对会重试。

维护时保留分页与历史分支语义、请求取消和迟到响应检查。不要仅凭 `EventSource.OPEN` 判断手机连接仍有效，不要把全局状态连接重建改成高频轮询；此修复针对 Pi 历史恢复，Claude/Codex 的专用历史协议继续由各自聊天组件处理。
