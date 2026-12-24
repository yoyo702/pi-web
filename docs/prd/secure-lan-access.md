# 安全局域网访问 PRD

## 背景与目标

TianForge pi 会暴露本机项目文件、Session 和 Terminal。局域网访问必须默认安全，同时尽量减少开发时重复输入配置的成本。

## 已实现范围

- `npm run dev` 默认仅通过 `127.0.0.1` 提供 HTTP 服务，不触发证书流程。
- 局域网 HTTPS 是显式模式，通过 `npm run dev:https` 启动。
- Loopback 模式可在无密码时通过 HTTP 运行。
- 非 Loopback 监听必须配置密码。
- 开发脚本生成并复用本地 HTTPS 证书。
- 启动时列出可访问的局域网 IPv4 HTTPS 地址。
- 开发密码持久化到用户目录并限制文件权限。
- 登录使用 POST，密码不进入 URL、历史记录或 Referer。
- 已登录电脑通过同源 `POST /api/auth/pair` 签发 5 分钟有效、仅能兑换一次的手机配对链接；配对 URL 只携带随机令牌，不携带密码。
- 配对二维码过期后对话框切换为 "Expired — Refresh" 状态，其刷新按钮在请求进行中禁用，防止重复点击铸造多个配对令牌；标签页从后台切回前台（`visibilitychange`）时会重新核对过期时间，避免后台节流的定时器导致过期后仍展示已死的二维码。
- 手机端始终提供 PWA 安装入口；Android 使用可用的浏览器安装事件，iOS 引导“分享 → 添加到主屏幕”。标签页全屏作为独立的可选操作，不覆盖安装入口。
- Web App Manifest、图标和空缓存 Service Worker 可在未登录时读取，但不暴露 API、项目或会话数据。
- Tailscale 长期访问推荐用 `tailscale serve --bg https+insecure://127.0.0.1:30141` 暴露受信任的 `*.ts.net` 地址；Serve 配置持久化，TianForge 后端仍独立启停。
- 登录 Session 使用安全 Cookie，并设置有效期。经本机的 HTTPS 代理（如 Tailscale Serve）访问时，Cookie 同样带 `Secure`：仅当直连对端是 loopback、`X-Forwarded-Proto` 为 `https`，且浏览器的 Origin/Referer 不是 `http:`。同一主机名用 HTTPS 登录后，再用明文 HTTP 打开会登录不上，直到在 HTTPS 那边退出或会话过期。
- API 未认证返回 401，页面请求跳转登录页。
- 修改请求执行同源校验；Terminal WebSocket 同样校验认证与 Origin。
- Next.js 自带的 upgrade listener 只处理 HMR；TianForge 的 listener 只处理 Terminal WebSocket。不要再把 HMR 手工转发给 `app.getUpgradeHandler()`，否则同一握手会被处理两次并在 Tailscale Serve 下表现为 502。
- 所有 HTTP 请求和 WebSocket 升级都校验 `Host`，只接受本机名称、本机网卡地址和 `PI_WEB_ALLOWED_HOSTS`（默认 `*.ts.net`），其他返回 421，防御 DNS rebinding。
- 密码和内部 Terminal 令牌启动后即从 `process.env` 移除，Agent 的 bash 工具和子进程读不到；会话 Cookie 使用由密码派生的独立签名密钥。
- 登出记录（仅存 Token 哈希，权限 0600）持久化到 `~/.pi-web/revoked-sessions.json`，服务重启后已登出的 Cookie 仍然无效。
- Settings → Devices 列出已登录的设备（浏览器与系统名称、最近活动时间、地址、密码或二维码登录方式），标出当前设备；可单独登出某台设备，或“Sign out all other devices”一次登出其他全部设备（当前浏览器换发新 Cookie 保持登录）。设备记录只存 Token 哈希，持久化到 `~/.pi-web/auth-devices.json`（权限 0600，可用 `PI_WEB_AUTH_DEVICES_FILE` 覆盖），重启后登出依然有效；最近活动时间最多每分钟写一次。未设置密码时该页说明无登录可管理。登出时该设备已经打开的 Terminal WebSocket、终端请求和事件流会立即断开（“Sign out all other devices”保留当前浏览器的连接）；iPadOS Safari 默认上报 Mac 的 User-Agent，所以 iPad 通常显示为 “Safari on macOS”。
- 登录限流默认按直连的 Socket 地址计数；仅当运维显式设置 `PI_WEB_TRUST_PROXY=1` 且直连对端是 loopback 地址时，才改为按 `X-Forwarded-For` 最右侧一跳计数（假设本地只有一个会追加而非替换该请求头的可信反向代理，客户端伪造的左侧条目会被忽略）；认证前的请求体有大小上限。
- 未登录时只开放 `/_next/static/`；绑定到非本机地址且未启用 TLS 时启动日志给出警告。
- `/api/models-config` 返回前隐藏 API Key；工作区文件和会话导出页以 CSP sandbox 返回，恶意 SVG/HTML 无法在应用源内执行脚本。
- `models.json` 加载失败（如文件损坏）时，设置面板的 Models 页展示错误信息并提供 Retry，Save 按钮禁用，避免用空配置覆盖已有文件。
- 设置面板的 Models 页有未保存的改动时，切换到其他设置分区或关闭面板前会先确认，避免静默丢弃改动。
- 设置面板删除 Provider、移除已保存的 API Key 或卸载插件前都需二次确认。
- Next.js 开发来源使用 `**.ts.net` 匹配 `<设备名>.<tailnet>.ts.net`。`*.ts.net` 只匹配单层子域，不能覆盖实际的两层 Tailscale Serve 主机名。
- 登录过期后，任何 API 返回 401 都会先向 /api/auth/session 确认，确认已登出后弹出"Signed out"提示，并把焦点移入对话框；"Sign in"在新标签页打开登录页，原标签页回到前台时自动检测，恢复登录后提示自动消失，草稿不丢失。

## 安全原则

- 密码、API Key 和 OAuth Token 不返回给状态接口。
- 登录失败限流，错误信息不泄露内部配置。
- HTTPS 证书必须覆盖当前局域网 IP；设备端需要信任对应根证书。
- 认证只授予当前 TianForge pi 实例能力，不扩大文件访问白名单。文件访问白名单只用于让文件和 Git 视图聚焦项目，不是隔离边界：登录后已可通过终端和 Agent 以服务用户权限执行任意操作。
- 通过未登记的地址（自定义域名、反向代理）访问时，必须显式配置 `PI_WEB_ALLOWED_HOSTS`。
- 不因开发便利而允许无密码绑定 `0.0.0.0`。

## 验收标准

- 手机通过可信 HTTPS 地址可以登录并加载完整 JS 应用。
- 手机扫描电脑端二维码可直接登录，无需手工输入服务器密码；二维码过期或已使用时必须重新生成。
- 支持 Fullscreen API 的手机可一键隐藏标签页浏览器栏；不支持时可从主屏幕图标以无地址栏模式启动。
- 未登录设备不能直接读取页面数据或连接 Terminal。
- 密码不会出现在 GET 请求、URL 或服务日志中。
- 伪造 `Host` 的请求返回 421；服务重启后已登出的 Cookie 返回 401。
- 在 Devices 中登出的设备下一次请求即返回 401，即使其会话仍在服务端缓存中。
- 登出设备时，它正在打开的事件流和 Terminal WebSocket 立即断开；登出其他设备不会断开当前浏览器的连接。
- HMR 失败不会造成生产模式问题；开发模式下页面可正常 Hydration。

## Tailscale Serve 排障记录

- `https://100.x.y.z:30141` 虽在 Tailscale 加密网络内，浏览器看到的仍是 TianForge 的本地 `mkcert` 证书；Android 未安装该根 CA 时会提示连接不私密，PWA 只能退化为普通桌面快捷方式。
- `https://<设备名>.<tailnet>.ts.net/` 由 Tailscale Serve 终止 TLS，并使用浏览器信任的证书，适合作为移动端 PWA 的稳定入口。
- 页面能返回但一直停在 `Loading...`、控制台反复出现 `/_next/webpack-hmr` 失败时，应先检查 HMR WebSocket。Next 开发客户端在握手失败时可能无法完成 hydration，因此不会请求 `/api/sessions`，看起来像“所有数据消失”，但磁盘 Session 并未删除。
- 验证顺序：`tailscale serve status` → 后端 `127.0.0.1:30141` 是否监听 → `.ts.net` 普通 HTTPS → HMR WebSocket → 登录后的 `/api/sessions`。不要用浏览器空白状态推断 Session 文件已丢失。

## 后续计划

- 可配置认证有效期和受信任网络段。
- 对高风险 Terminal 模式增加二次认证选项。
