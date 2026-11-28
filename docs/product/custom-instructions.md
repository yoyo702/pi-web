# 自定义指令

在 **Settings → Custom instructions** 编辑 Pi、Claude 或 Codex 的全局及当前项目规则。适合保存语言偏好、开发约定和产品文档维护规范。全局指当前服务器、所选工具的所有项目，不会同步到其他工具或服务器。

## 使用

1. 选择 Agent，再选择 Global 或 Current project。没有打开项目时不能选择后者。
2. 编辑器显示完整的现有文件；保留原文、在末尾添加规则，就是追加。删除原文后保存会替换该文件内容。
3. 点击 Save instructions。已有内容修改前自动备份；没有修改时不能保存。
4. Pi 在下一次空闲时发送消息前加载变更。Claude / Codex 需要新建会话或重启对应运行时。

界面分为工具与范围选择、文件标题与编辑器、底部固定操作栏。较长的文件路径会换行；正文在独立文本框内滚动，保存按钮不随页面滚动。加载状态、文件来源、符号链接的实际目标及工具差异放在默认收起的 **Instruction sources & loading details** 中。移动端按钮分行，编辑文字使用 16px，避免聚焦输入框时页面自动放大。

## 文件和生效范围

| 工具 | 全局文件目录 | 项目文件 |
| --- | --- | --- |
| Pi | `PI_CODING_AGENT_DIR`，默认 `~/.pi/agent` | 优先使用已有的 `AGENTS.override.md` / `AGENTS.md` 等原生候选文件 |
| Claude | `CLAUDE_CONFIG_DIR`，默认 `~/.claude` | `CLAUDE.md`，或已有 `.claude/CLAUDE.md` |
| Codex | `CODEX_HOME`，默认 `~/.codex` | 非空 `AGENTS.override.md` 优先于 `AGENTS.md` |

项目范围使用打开页面时的目录，包括工作树目录；不会在后台切换项目后改写另一个项目的文件。Pi 与 Codex 可能共用项目 `AGENTS.md`。页面编辑规则文件，不替换 Pi 的内置系统提示词；来源列表会标明另行存在的 `SYSTEM.md` / `APPEND_SYSTEM.md`。

## 实现入口与流程

- `components/SettingsPanel.tsx`：设置入口、未保存退出确认、保存期间禁止关闭和切换。
- `components/CustomInstructions.tsx` 与 `CustomInstructions.module.css`：两个范围各自的草稿及版本、保存状态、响应式布局。样式由组件显式导入。
- `app/globals.css`：设置外壳与指令面板尺寸；内容区允许组件管理滚动。
- `app/api/instructions/route.ts`：GET / PUT 接口，校验工具、范围和已授权的项目目录。
- `lib/instruction-files.ts`：原生文件发现、版本检查、备份、符号链接保留和原子写入。
- `lib/resource-config-fingerprint.ts`、`lib/rpc-manager.ts`：检查 Pi 资源变更并在下一次空闲发送前重新加载。

GET 返回 `engine`、`cwd`、`documents.global/project`、`sources` 以及已有运行时的加载状态。每份文档包含 `path`、`targetPath`、`exists`、`content`、`version`。PUT 提交 `{engine, scope, cwd, content, version, sessionId?}`，成功返回 `{snapshot, backupPath}`。客户端不选择任意写入路径。

## 设计约束和维护注意

- 保存全量文件内容，不自动合并段落。文件在其他设备修改后返回 409，并保留当前草稿。
- 备份在 Pi 全局目录的 `instruction-backups/` 下，位于项目 Git 目录之外。单个文件最多 256 KiB。
- 保存一个范围不能覆盖另一个范围的未保存文本或已加载版本。
- 清空 Codex override 后，原生规则可能回退到 `AGENTS.md`；界面必须同时采用返回的文件文本和版本。
- 阅读或保存设置不会启动、停止或中断 Agent。运行中和已排队的 Pi 请求保留原有规则；全部工具关闭时 Pi 系统指令为空。
- 来源列表是主要文件发现结果，不能宣称包含工具的全部导入、目录规则或当前模型上下文。Codex 自身的指令长度配置仍然适用。
- 改布局时保留底部操作栏、长路径换行、移动端字体和两个范围的草稿隔离；修改范围或文件优先级时同步检查 API 与文件层测试。

## 验证

优先运行自动化检查，测试使用临时配置目录，不读取或改写个人指令：

```bash
node --require ./server/test-env.cjs --test lib/instruction-files.test.mjs lib/instructions-api.test.mjs lib/resource-config-fingerprint.test.mjs lib/rpc-manager.test.mjs
node_modules/.bin/tsc --noEmit
npm run lint
```

预期：原生文件选择、追加式编辑后的全量保存、备份与符号链接、版本冲突、资源重载相关测试通过，类型和 lint 无错误。

布局和浏览器交互使用 Playwright：

```bash
node_modules/.bin/playwright test e2e/custom-instructions.spec.ts --project=chromium --project=mobile-chromium
```

预期：两个范围的草稿和保存互不覆盖；冲突保留草稿；长文本编辑框高度至少 220px；长路径不造成水平溢出；范围按钮有间隔；展开来源并滚动后保存按钮的位置不变；移动端编辑字体 16px。测试附带展开详情的截图，供检查视觉层次。

API 可通过已登录浏览器的 Network 检查 `GET /api/instructions?engine=pi`：响应必须包含全局文档、内容版本和来源。未打开项目时全局仍可编辑；不得为了验证而写入真实个人文件。

本次布局调整的真实浏览器验证受执行环境限制：浏览器启动被系统权限拒绝（`bootstrap_check_in … Permission denied`），原生浏览器工具也不可用，因此尚未确认实际截图与交互效果。
