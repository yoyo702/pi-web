# 可阅读与复制的会话提示

错误和警告用多行提示完整显示，方便阅读诊断并复制给开发者，保留原有换行，长路径和连续字符也会折行。普通信息和成功结果（如扩展的例行通知）只占一行，点开看全文，避免在手机上挤占对话。

## 使用方式

- 错误和警告位于会话上方，单独占据布局空间，不覆盖消息或输入框；新会话中位于输入框上方。
- 信息和成功提示是浮在对话顶部的一行：显示最新一条的首行和其余条数，出现和消失都不移动正文。点这一行展开全部，每条可单独复制或关闭；× 关闭全部。展开后点到区外或收起，恢复计时。
- 每条提示可选中文字，用图标按钮复制完整原文或关闭；错误和警告多于一条时顶部提供 Copy all 和 Dismiss all。
- 多条或超长提示在列表内滚动，列表最多占视口高度的 30%（上限 300px），顶部批量操作始终可见。触摸设备的操作按钮至少 44px 高。
- 默认每条提示在 5 秒后自动移除。鼠标悬停、焦点在提示区内、选中提示文字或复制尚未完成时暂停整个提示区的计时；结束交互后重新计时 5 秒。手机触摸提示区时进入焦点，点到区外后恢复计时。完全相同的类型和正文合并为同一条，显示重复次数并移到最新位置，同时重新计时；其他新提示不会延长已有提示的计时。
- 保留当前会话组件最近 25 条不同提示，最新在前；达到上限显示 recent，继续出现新提示时淘汰最旧一条。不保存到磁盘、不跨设备同步；刷新、切换会话导致组件卸载后不会恢复旧提示。
- 压缩失败的错误也进入该列表，并另有持续显示、可复制与关闭的错误卡，避免五秒后看不到原因；不再使用按钮旁的短暂浮层。聊天内 Request failed 和会话加载失败提供 Copy error；Request failed 的复制保留原始响应字符串，包括未显示在简短正文中的响应元数据。压缩终态的跨刷新/实例释放恢复见 [上下文恢复](./context-recovery.md)。
- 服务端内存导致 503 时另在全局顶部持续显示用量、回收结果及回收/刷新/复制操作，直到压力解除；普通提示仍按五秒计时。该状态不属于单个会话，见 [服务端内存](./server-memory.md)。
- 复制成功显示 Copied；Clipboard API 不可用或拒绝时尝试原有 HTTP 兼容方案。仍失败则显示 Copy failed · select text，可手动选取正文复制。

## 实现入口与流程

| 文件 | 职责 |
| --- | --- |
| `lib/chat-notices.ts` | 类型、最新优先的有界 reducer、重复合并、整组复制文本、哪些完整显示（`isLoudNotice`）和单行摘要 |
| `hooks/useAgentSession.ts` | 收集发送、加载、工具/模型配置、扩展和压缩错误，移除或清空；无隐藏待发队列 |
| `components/NoticeShelf.tsx` | `NoticeShelf` 显示错误和警告，`NoticeLine` 是信息的一行；滚动区和单条/批量操作，每条独立的 5 秒计时与交互暂停 |
| `components/CopyTextButton.tsx` | 公共复制按钮与结果反馈，通过回调在异步复制期间暂停提示计时 |
| `lib/clipboard.ts` | 安全上下文 Clipboard API 与兼容复制回退 |
| `components/ChatWindow.tsx` | 正常布局中的提示区、加载错误复制；保留聊天滚动容器与 minimap 的关系 |
| `components/MessageView.tsx` | 模型错误正文及原始错误复制 |
| `components/ChatInput.tsx` | 压缩失败的简短指引 |
| `app/globals.css` | 自适应高度、长文本折行、文字选择、滚动区与移动端按钮 |

API 或扩展错误进入 hook 后先合并同类相同正文，超过数量上限才淘汰最旧提示。组件显示完整文本；单条复制传原始正文，整组复制按当前顺序添加类型与次数标题。错误内容以普通 React 文本渲染，不当作 HTML 执行。

维护时，错误和警告不要恢复固定 60px 高度的进出动画、`white-space: nowrap`、省略号或外层 `pointer-events: none`。保留默认 5 秒消失和阅读/复制时暂停的行为，计时器随卡片卸载清理；避免新提示到来时重置整组计时。新增错误入口应进入统一提示列表，复制应使用公共 helper；不要用清理提示的动作取消任务或回答问题。

## 自动化验证

```bash
node --require ./server/test-env.cjs --test lib/chat-notices.test.mjs lib/clipboard.test.mjs components/NoticeShelf.test.mjs components/MessageView.test.mjs components/ChatInput.test.mjs
node_modules/.bin/tsc --noEmit
npm run lint
node_modules/.bin/playwright test e2e/reliability.spec.ts --grep 'Pi notices|provider errors offer' --list
node_modules/.bin/playwright test e2e/reliability.spec.ts --grep 'Pi notices|provider errors offer'
```

单元与服务端渲染测试检查：长文本和换行完整、重复提示稳定 ID 和计数、不同严重度不错误合并、数量有界、移除/清空、事件 ID 重用、错误文本不会执行脚本、空正文模型错误保留复制入口，以及 HTTP/权限拒绝时的复制回退。

浏览器用例同时覆盖桌面与手机：长连续路径不会水平溢出，无交互时 5 秒后消失、其他提示不延长旧提示寿命、重复提示重新计时、悬停/焦点/选中文字时超过 5 秒仍可阅读、结束交互后恢复计时，点击复制得到逐字一致的全文，八条提示可滚动、重复合并与逐条/全部关闭正常，Copy error 保留响应中的错误码和 request_id。当前受限环境仅执行了单元/渲染验证、类型检查和浏览器用例发现；实际页面布局、触摸选择及真实剪贴板尚未在浏览器验收。
