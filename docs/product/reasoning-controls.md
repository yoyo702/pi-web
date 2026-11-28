# Pi 思考强度切换

Pi 会话输入框的思考强度选择器用于调整模型推理预算。运行中的长任务也能调整，从后续模型请求开始使用新值，无需停止任务或重新发送问题。

## 使用方式与生效范围

- 桌面端点击输入框右侧的思考强度按钮；手机端先展开 **More**。
- 运行中按钮保留可用，菜单和按钮提示说明 **next model request**。选中后显示新值，并通过普通提示确认生效范围。
- 已发出的请求继续使用原强度，修改不会取消、重试该请求，也不会重发任务。当前任务还有工具调用或后续请求时，新强度用于这些请求；若当前回复已结束，则用于下一轮提问。
- 可用选项仍按当前模型的能力及映射过滤。`auto` 保持原有语义：不向已有 runtime 发送强度覆盖；选明确等级（如 `medium`）才会修改运行中的会话。
- 请求失败显示错误并回滚到此前选项；较早请求的失败不能覆盖较新的选择。该设置属于当前会话，不改全局默认。

## 实现入口与流程

| 入口 | 职责 |
| --- | --- |
| `components/ChatInput.tsx` | 桌面及手机思考选择器；运行中仍展示、可操作，菜单解释生效边界 |
| `hooks/useAgentSession.ts` | 乐观更新、发送 `set_thinking_level`、运行中确认提示及失败回滚 |
| `lib/rpc-manager.ts` | 调用当前 session 的 `setThinkingLevel()`；无需创建新会话或中止任务 |
| Pi SDK 0.87.1 | 保存会话强度变化；每个后续请求准备阶段读取最新 `agent.state.thinkingLevel`，当前请求已捕获的参数不变 |

`POST /api/agent/<sessionId>`，JSON 内容为 `{"type":"set_thinking_level","level":"medium"}`。该命令不是重型新任务，不触发内存准入拒绝；回答、取消和其他运行状态语义保持原有行为。真正能力钳制由 SDK 负责，DeepSeek 的兼容映射仍走现有后端逻辑。

## 验证与维护

```bash
node --require ./server/test-env.cjs --test lib/reasoning-controls.test.mjs components/ChatInput.test.mjs lib/rpc-manager.test.mjs
node_modules/.bin/playwright test e2e/reliability.spec.ts --grep 'reasoning.*change|reasoning-level' --list
npm run lint
```

- 真实 Pi SDK 加本地 faux provider：暂停首个 `high` 请求，通过 RPC 改成 `medium`，确认首个请求不取消且参数仍是 `high`，工具正常执行一次，第二个请求使用 `medium`，同一会话完成并保存强度变化。不使用真实认证、个人会话或联网模型。
- SSR 验证运行时按钮仍存在且未禁用、Stop 入口保留，提示说明下一次请求才生效。
- 浏览器用例覆盖桌面与手机：运行时选择 `low`、显示确认、只发送 `set_thinking_level`，没有 `abort` 或重新 `prompt`；原有用例继续验证失败回滚和较早失败不覆盖新选择。本环境无法连接本机服务，浏览器用例完成发现检查，未实跑交互。

维护时不可只改前端标签而不调用 SDK，也不能通过 abort/重新 prompt 来伪装热切换。升级 SDK 后应继续执行真实 SDK 回归，确认请求准备阶段仍会读取最新强度。
