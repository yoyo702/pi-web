# 2026-09-29 优化计划验收

范围：2026-09-27 至 2026-09-28 的六份产品优化计划，以及 Claude Chat 后续收尾。核对对象为当前工作区，不代表已部署到运行中的开发服务。

## 功能核对

| 计划 | 已实现任务 | 主要实现提交 | 验证入口 |
| --- | --- | --- | --- |
| [P0 可靠性](2026-09-27-p0-reliability-fixes.md) | 8/8 | `6fde61d`, `03bcb24`, `2130c47`, `3b00d7f` | `e2e/reliability.spec.ts`、队列与 Git 单元测试 |
| [静默失败](2026-09-27-silent-failures.md) | 9/9 | `cc7eeb0` | `e2e/reliability.spec.ts`、终端生命周期测试 |
| [后台审批入口](2026-09-27-background-approval-entry.md) | 6/6 | `19f04d8` | `e2e/background-approval.spec.ts`、通知与运行状态测试 |
| [聊天与标签导航](2026-09-28-chat-and-tab-navigation.md) | 9/9 | `216a47b` | `e2e/navigation.spec.ts`、面板 reducer、Claude 会话元数据测试 |
| [文件与 Git](2026-09-28-files-and-git.md) | 8/8 | `216a47b` | `e2e/files-git.spec.ts`、二进制检测、搜索、Git revert/pull 测试 |
| [移动端、性能和无障碍](2026-09-28-mobile-perf-a11y.md) | 9/9 | `216a47b` | `e2e/mobile-a11y.spec.ts`、分支树、代理鉴权、项目根目录测试 |

合计 49 项功能。原计划中的逐步 red/green、示例代码和每任务提交指令保留为历史方案，不追认这些过程步骤全部原样执行。

Claude 专项提交 `de25178` 已实现子代理进度、模型菜单的具体 ID、外部 Claude 占用检测、队列及活动展示；后续提交补充输入历史、最近会话和按最后消息时间排序。

## 本次收尾

- Claude 后台子代理在主回合结束、最后一个查看者离开后继续保活；更改模型等需要重启的发送返回 `agents_running`，避免终止后台任务。
- `runtime.agents` 保存仍在运行的子代理的完整最新进度；增量事件省略描述等字段时保留已有值。重新打开聊天不依赖已被淘汰的事件；进程停止后展示 stopped。
- 后台任务未结束时工作区继续显示 running，任务进度/结束推送状态；主回合已结束时明确点击 Stop 会停止后台进程并广播 `pi/stopped`。
- Codex 聊天重新打开时恢复正在运行的回合，加载完成前不把其队列当成过期队列暂停。
- 当前可见且有焦点的标签自动将对应通知标为已读；手机侧栏遮挡聊天时不标记。
- 中央标签支持锁定与持久化，锁定标签不受单项、批量、键盘和中键关闭影响。
- 修正 Claude 输入历史 E2E 的测试声明位置，补充队列恢复、后台进度、标签锁定和通知已读回归。
- 消除一个未使用类型导入；Pi 通知测试等待实际异步结果，Codex fork 测试持有查看者连接，避免负载下被 60 ms 空闲超时误伤。

## 验收

- `npm test`：746 passed，0 failed。
- `node_modules/.bin/tsc --noEmit`：通过。
- `npm run lint`：通过。
- `git diff --check`：通过。
- `node_modules/.bin/playwright test --workers=2`：217 passed，93 skipped，0 failed（桌面及移动 Chromium，2.7 分钟）。跳过项来自测试既有的平台/设备适用条件，不计为通过。

首次 E2E 运行期间修改了服务端模块，触发“Server code changed”横幅并遮挡点击，该次运行已中止；最终验收使用重新启动的独立 `.next-e2e` 服务。没有运行 `next build`，没有重启日常开发服务。
