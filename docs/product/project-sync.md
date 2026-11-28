# 项目列表跨设备同步

同一台 TianForge pi 服务器上的手机和 PC 共享项目目录与名称。在一个设备上添加或重命名项目，其他设备无需手动添加，也不依赖项目是否有 Pi 历史会话。

## 用户行为

- 入口仍是桌面项目栏与手机的项目切换器；不需要开启额外同步开关。
- 项目成员和名称保存在服务器，改变后通过现有工作区 SSE 推送。
- 当前选中的项目、当前工作树、Pi 会话、中央和右侧标签、面板布局、固定与排序保留在各设备浏览器中。远端推送不会替本机切换项目。
- 关闭项目会从共享列表移除；如果它仍是另一台设备的当前项目，该设备暂时保留，离开后移除。关闭不停止后台任务，也不删除文件。
- 归档项目不显示在共享普通列表，仍可从 Archived 恢复。
- 首次连接会将本设备原有列表合并到服务器，不覆盖服务器已有名称。已经关闭的项目不会被旧设备的迁移重新加入；明确重新打开仍可恢复。
- 同一服务器使用域名或 IP 访问，都读取同一份项目目录。不同服务器各自维护；未连接且尚未迁移的设备中独有的项目，要在该设备连接后才能进入服务器目录。

## 数据与实现

| 内容 | 位置 |
| --- | --- |
| 共享项目、关闭记录、服务器目录 ID、递增版本 | `~/.pi-web/projects.json`；可用 `PI_WEB_PROJECTS_FILE` 指定 |
| 当前设备工作区、选择与工作树 | localStorage `pi-web:project-workspaces:v1` |
| 迁移标记 | localStorage `pi-web:project-catalog-migrated:<目录 ID>` |
| 未同步的操作 | localStorage `pi-web:project-catalog-pending:v1` |
| 归档和收藏 | 原有 `~/.pi-web/archive.json` |

共享条目仅存 `{projectRoot, label}`，不存其他设备的 `cwd`、`sessionId` 或面板状态。目录文件以 0600 权限原子保存；损坏或不可写时返回错误，不静默覆盖为一个空目录。

### 主要代码

- `app/api/projects/route.ts`：GET 最新目录、PATCH 增量操作。
- `lib/project-catalog.ts`：读取最新落盘状态后批量应用操作，保留关闭记录，筛除归档项目；注册工作区状态提供器。
- `lib/project-catalog-sync.ts`：从本机编辑生成增量操作，将目录与本机 UI 状态合并。
- `lib/project-catalog-client.ts`：一次性迁移、顺序提交、版本排序、持久化待提交操作，防止慢响应覆盖较新的 SSE。
- `hooks/useProjectWorkspaces.ts`：本机状态、加载与恢复、监听 SSE，以及回到前台/联网时补拉目录。
- `app/api/agent/running/events/route.ts`、`server/workspace-status.cjs`：复用共享 SSE，推送 `{type:"projects", catalog}`。
- `app/api/archive/projects/route.ts`：归档和恢复时递增目录版本并推送，保证可见列表顺序一致。
- `components/AppShell.tsx`：同步失败提示及 Retry project sync；切换项目仍执行原有目录授权和未保存文件确认。

### API

```http
GET /api/projects
```

返回 `{id, revision, projects:[{projectRoot,label}]}`，禁止缓存。ID 识别服务器目录，revision 防止较旧的 HTTP 回复覆盖更新的推送。

```json
{
  "changes": [
    { "type": "add", "projectRoot": "/home/user/project", "label": "Project" },
    { "type": "rename", "projectRoot": "/home/user/project", "label": "New name" }
  ]
}
```

将上面的请求体 PATCH 到 `/api/projects`，返回最新目录。`remove` 只需 `projectRoot`；首次迁移使用 `merge` 和 `projects` 数组。验证整个批次后才写入，每批 1–500 个操作。迁移只补充不存在且未关闭、未归档的项目；普通 add 不覆盖已有名称，rename 只修改仍存在的项目。目录元数据不会授予文件访问权限，实际打开仍经过 `/api/cwd/validate`。

## 异常与维护

断网或保存失败时保留本机内容与待提交操作，界面显示同步失败。回到前台、网络恢复、SSE 重连收到目录或点击重试时重新提交，不用短周期轮询。不同项目的修改使用逐条操作合并，不用整份列表覆盖服务器。对同一名称的并发改动，以服务器最后处理的 rename 为准。

维护时重点检查：迁移不能覆盖名称或复活关闭条目；远端变更不能生成本机写回循环；本地工作树与会话不能进入共享文件；运行中的当前项目不能被远端关闭强制卸载；归档引起的可见列表变化也必须递增 revision。客户端请求使用 AbortController 与 10 秒计时器，保持 Safari/iOS 14 兼容，不依赖 AbortSignal.timeout。

## 自动化验证

```bash
node --require ./server/test-env.cjs --test lib/project-catalog.test.mjs lib/project-workspaces.test.mjs
node_modules/.bin/tsc --noEmit
npm run lint
```

预期：所有用例通过。新测试用两个独立客户端调用真实路由与临时目录，验证合并、改名、并发请求、旧响应、断网刷新恢复、SSE 重连重试、关闭记录、归档推送、本机状态隔离及缺少 AbortSignal.timeout 时仍能同步；读取保存后的 JSON 验证不含远端工作树和会话信息。测试预加载器为每个进程配置临时 `PI_WEB_PROJECTS_FILE` 和归档文件，不能使用真实用户目录。

无关的浏览器用例使用 `e2e/support/test.ts` 的每个浏览器上下文独立目录 mock，避免共享目录污染后续用例。需要验证真实服务器目录的浏览器测试应设置 `mockProjectCatalog: false`。Playwright 服务也指定临时目录文件。本次环境无法启动浏览器，实际手机/PC 页面尚未验收；核心同步行为由上述路由和双客户端测试覆盖。
