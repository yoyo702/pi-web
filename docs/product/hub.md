# Hub：一个地址管理多台机器

在多台机器上都装了 pi-web 时，用 hub 可以只开一个标签页：底部栏里同时放着各台机器的项目，点一下直达，并能看到每个项目是否在运行、是否在等你处理。

hub 是单独的进程（`pi-web hub`），自己不运行 Agent、终端或会话。它把每台机器的 pi-web 原样显示在自己的页面里，所以文件、Git、终端和聊天的用法与直接打开那台机器相同。直接打开各台机器仍然可以，行为不变。

部署到服务器（放在哪台机器、systemd 或容器、Tailscale Serve）见 [deploy/hub.md](../../deploy/hub.md)。

## 启动

```bash
PI_WEB_HUB_PASSWORD='请使用强密码' pi-web hub
```

然后打开 <http://127.0.0.1:30140>，用这个密码登录。开发 hub 代码时用 `npm run dev:hub`（密码同样通过 `PI_WEB_HUB_PASSWORD` 提供），它要占用几 GB 内存，不要同时开多个。

**在自己的 Mac 上同时跑 agent 和 hub**（内网自用）最省事的做法：

```bash
tianforge install        # 本机的 TianForge
tianforge hub install    # hub，并自动连上本机
```

两者都在后台运行、登录后自动启动，密码相同，内网设备用 `https://<本机 IP>:30140` 打开 hub。`tianforge hub status|logs|restart|stop|uninstall` 管理它；重启或停止 hub 不影响各台机器上的任务。本机的 agent 与 hub 使用同一个用户，能读到 hub 的授权，所以只连接你愿意让本机 agent 碰到的机器。

| 选项或变量 | 作用 |
| --- | --- |
| `-p`、`--port` | hub 页面的端口，默认 30140 |
| `-H`、`--hostname` | 监听地址，默认 `127.0.0.1` |
| `--no-open`、`PI_WEB_NO_OPEN=1` | 不自动打开浏览器 |
| `PI_WEB_HUB_PASSWORD` | hub 的登录密码，必填 |
| `PI_WEB_HUB_DIR` | 数据目录，默认 `~/.pi-web/hub` |
| `PI_WEB_HTTPS_CERT`、`PI_WEB_HTTPS_KEY` | 证书和私钥文件，两个都要设置 |
| `PI_WEB_HUB_ALLOW_HTTP=1` | 允许在非本机地址上使用明文 HTTP，仅用于网络本身已加密的情况（如 Tailscale） |
| `PI_WEB_ALLOWED_HOSTS` | 允许的访问域名，默认 `*.ts.net`，规则与 pi-web 相同 |
| `PI_WEB_INSTANCE_NAME` | hub 在各台机器的设备列表里显示的名称，默认是主机名 |

`PORT` 和 `PI_WEB_HOSTNAME` 只对普通的 pi-web 有效。监听非本机地址时必须有证书，否则 hub 不启动。

除了 30140，每台机器另占一个端口，从 30151 起依次分配。浏览器必须能访问这些端口。移除机器后端口不再使用，因为浏览器里的草稿按端口存放。

## 添加机器

1. 在目标机器上直接打开 pi-web，进入 Settings → Remote access → Connect to a hub，点按钮得到一个链接。它 5 分钟内有效，只能用一次。
2. 在 hub 的机器按钮（底部栏最左侧）里选择 Add machine…，粘贴链接。名称可以不填，默认用机器自己的名称。

链接里的地址是 hub 用来连接这台机器的地址，默认是当前页面的地址，也可以在 Address 里换一个。`/hub-link` 之前的部分可以手工改成同一台机器的其他地址，例如 hub 就在这台机器上时改成 `http://127.0.0.1:30141`。

连接时 hub 可能先问一句：

- **证书不是公认机构签发的**（自签或 mkcert）：显示指纹，与机器上的核对后再选 Trust and connect。以后指纹变了，hub 会停止连接并再次询问。
- **地址使用明文 HTTP**，而且不在本机或 Tailscale 内：确认后才连接，因为授权和终端内容会以明文传输。

没有设置密码的机器也要用链接添加。通过 hub 打开的页面里没有创建链接的入口。

**每台机器都要先升级到支持 hub 的版本。** 旧版本在添加时会提示 “The pi-web on the machine is too old for this hub”。升级要重启那台机器的 pi-web，**正在运行的任务和终端会中断**，请等它们结束后再升级。

## 使用

### 电脑

- **加入底部栏**：在左侧项目栏右键项目，选 Add to bottom bar。最多 36 个，所有浏览器共用同一份列表。
- **切换**：点击标签，或按 `Ctrl+Alt+1`–`9`（Mac 上 Alt 就是 Option）。焦点在终端或输入框里时同样有效。拖动标签可以排序，中键或 × 移除。
- **标记**：圆点表示运行中、等待批准、失败或刚完成，数字是等你处理的数量，黄点表示有未提交的 Git 改动。没打开过的机器也有标记。
- **机器按钮**：列出所有机器及其状态，包括没放进底部栏的项目。点机器回到它上次的位置。Manage machines… 里可以改名、排序、重试、重新授权和移除。Sign out of the hub 退出登录。
- hub 保留最近 3 台机器的页面，切回来时草稿和滚动位置都在。有未保存内容的页面不会被丢弃。

### 手机

没有底部栏。点页面顶部的项目按钮，打开的面板里有底部栏的全部项目、所有机器，以及 “All projects on …”（那台机器自己的项目菜单）。返回键先关闭面板。手机上只保留当前机器的页面，有未保存内容的除外；**不能在手机上增减底部栏的项目**。

### 通知

嵌在 hub 里的页面不能申请通知权限，所以没有 Notify this device 开关。需要通知时，直接打开那台机器设置一次，之后照常收到。提示音不受影响。

## 机器离线时

标签变灰，页面上盖一张说明卡片，已加载的页面和草稿还在。其他机器不受影响。授权失效和端口被占用需要你处理，其他情况 hub 会按 1–30 秒的间隔自动重试，恢复后终端和实时内容自己接上，不用刷新。如果是那台机器的 pi-web 重启了，它上面的终端已经结束。

| 卡片上的说明 | 含义 | 怎么做 |
| --- | --- | --- |
| cannot be reached / The connection to the machine was lost | 关机、断网，或 pi-web 没有运行 | 检查那台机器；Try again 立即重试 |
| does not accept requests for this address | 机器不认识链接里的域名 | 在那台机器上把域名加入 `PI_WEB_ALLOWED_HOSTS` 并重启 |
| cannot open a session… / cannot report its status right now | 机器能连上，但暂时处理不了 | 稍后再试，并查看那台机器上 pi-web 的日志 |
| The machine's certificate has changed | 证书与记住的不同，hub 没有发送任何内容 | 确认是自己换的证书后，点 Check certificate… 比对并接受；不是的话，可能有人在中间截取 |
| The machine's certificate is not from a known authority | 原来由公认机构签发，现在不是 | 同上 |
| The machine no longer accepts this hub | 授权被撤销，或机器改了密码 | 在机器上新建链接，点 Connect again… 粘贴。底部栏的项目保留 |
| too old for this hub / do not work together | 版本不匹配 | 升级提示里说的一方 |
| Port … on the hub is used by another program | 分给这台机器的端口被占用 | 在 hub 所在的机器上停掉占用它的程序，再点 Try again |
| The page did not load within 15 seconds | hub 连得上机器，但浏览器打不开它的端口 | 确认浏览器能打开卡片里的地址。用 Tailscale Serve 时，多半是少了这个端口的条目 |

机器恢复时，还在加载的页面会继续加载，不从头开始，否则很忙的机器可能一直打不开页面。如果加载结束 5 秒后 pi-web 仍没有启动，或页面停在错误页，hub 会自动重新加载一次。

## 授权与登录

- hub 的登录有效期是 24 小时，过期后重新输入 hub 的密码。**已经打开的终端和实时内容在过期后继续工作，主动退出登录则立即断开。**
- **登录过 hub 的设备丢失或被盗时，修改 hub 的密码并重启 hub。** 这会结束所有设备的登录，并断开它们打开的终端和实时内容；机器的授权不受影响。只重启不改密码没有用，24 小时内也不要改回旧密码，否则旧的登录又会生效。hub 目前没有已登录设备的列表，不能只退出某一台。之后到各台机器的 Settings → Devices 看看有没有不认识的设备：通过 hub 可以在机器上生成手机登录码，那样的登录不会随 hub 一起结束。
- hub 对机器的授权长期有效，与 hub 的登录无关。它在机器的 Settings → Devices 里显示为 “Hub: 名称”，点 Disconnect 后立即断开 hub 的所有连接。
- 修改机器密码会使授权失效。在别的设备上执行 Sign out all other devices 会同时断开 hub。
- 在 hub 里移除机器时，hub 会通知它撤销授权。机器离线时通知不到，hub 会提醒你到那台机器的 Devices 里手动断开。

## 风险

- **控制 hub 就是控制所有机器。** hub 的密码要足够强，也不要把 hub 直接暴露到互联网。
- **与 hub 使用同一个系统用户的程序能读到全部授权。** 如果 hub 和 pi-web 用同一用户运行，那台机器上的 Agent 就能借此操作其他所有机器。给 hub 单独的系统用户能挡住读文件，但还不够，见下一条。hub 启动时发现同一用户用过 pi-web，会在日志里提醒，但不阻止。
- **同一个主机名下的其他服务能拿到 hub 的登录 cookie。** 浏览器会把 cookie 发给一个主机的所有端口，所以只要打开过同名地址上的其他程序（那台机器自己的 pi-web、Agent 启动的开发服务器），运行它的用户就能用这个 cookie 控制所有机器，最长 24 小时。自己不去打开也不够，因为 hub 里的机器页面可以让浏览器去加载。最简单可靠的做法是把 hub 放在不运行 Agent 的机器上；必须和 Agent 同机时，让 hub 使用单独的 Tailscale 名称和网络，部署说明里有做法。**后一种做法只在 Agent 拿不到 root 权限时有效**：它们能改写其文件的那个用户不能有 sudo 权限，也不能使用 Docker。按 deploy/README.md 部署的机器很可能不满足，先按部署说明检查。
- **打开 hub 的那台电脑也要可信。** 在那里以你的用户运行的 Agent 可能读到浏览器的数据，从而使用 hub。
- **没人监听的 hub 端口可以被同机的其他程序占用。** hub 停止时，或 Tailscale Serve 的条目对应的机器还没添加、已经移除时，那台机器上的任何程序都能监听这个端口，以 hub 的名义显示页面并拿到 cookie。机器连接后再加条目，移除机器时一起删除。
- **hub 的密码留在进程的初始环境变量里**，同一系统用户（以及管理员）可以通过进程列表看到。单独的系统用户能挡住没有管理员权限的其他用户。
- **在本机和 Tailscale 之外使用明文 HTTP 时，途中的人能看到一切**：密码、会话和终端内容。
- **用明文 HTTP 地址打开 hub 时（`127.0.0.1` 和 `localhost` 除外），浏览器不发送 Sec-Fetch 请求头**，16.4 之前的 Safari 则始终不发送。这时 hub 只能靠 Referer 识别来自其他机器页面的读取请求，而页面可以隐藏它。所以一台被入侵的机器仍能让浏览器向另一台机器发出读取请求，但除了能当作脚本或图片加载的内容，读不到结果；修改操作仍会被拒绝。用 HTTPS 和较新的浏览器就没有这个问题。
- **被入侵的机器可以在自己的页面区域里显示误导内容**，例如假的登录框。它只能增减自己在底部栏里的项目，碰不到其他机器，它发起的确认弹窗也总是以机器名开头。但你点过它的页面后，浏览器允许它把整个标签页带到别的地址。输入 hub 密码前看清地址栏，**包括端口**：hub 只在自己的端口（默认 30140）询问密码。

## 限制

- 两个 hub 不能共用一个数据目录，启动时不检查这一点。文件被另一个 hub 改过之后，这个 hub 会拒绝保存并在日志里说明原因，不会覆盖对方的机器列表；关掉多余的 hub，再重启留下的那个。
- hub 必须能主动连到每台机器，不支持 NAT 后面的机器反向连接。
- 没有跨机器的通知、搜索和用量汇总。最多 32 台机器。
- 项目不在机器自己的项目列表里时，它的失败不计入机器按钮的状态。
- **Safari 只用 Playwright 的 WebKit 测过**，没有在真正的 Safari 里试过；iPhone 上的返回手势、键盘和安全区也没有在真机上试过。
- 通过 HTTPS 登录后，cookie 只在 HTTPS 下发送。同一个主机名再用明文 HTTP 打开会登录不上，直到在 HTTPS 那边退出，或 24 小时后。
- hub 自己使用浏览器不信任的证书时，每个机器端口都要单独接受一次，否则那台机器的页面打不开。建议用受信任的证书或 Tailscale Serve。

## 实现

数据在 `~/.pi-web/hub/`，文件权限 0600：`hub.json` 是机器（含授权和证书指纹）、下一个端口与底部栏，`auth-devices.json` 和 `revoked-sessions.json` 是 hub 自己的登录。文件损坏时 hub 不启动，也不改动它。机器端的授权只保存哈希，在 `~/.pi-web/hub-grants.json`。

| 位置 | 内容 |
| --- | --- |
| `server/hub/hub-server.cjs`、`api.cjs`、`machine-ports.cjs` | hub 进程：只放行外壳页面、静态资源和 `/api/hub/*`，其余 404；每台机器一个端口 |
| `server/hub/proxy.cjs`、`upstream.cjs` | 转发与检查来源；证书、授权与会话 |
| `server/hub/status.cjs`、`lib/hub-status.ts` | 汇总状态；机器端按项目栏相同的规则计算 |
| `server/hub/store.cjs` | `hub.json` |
| `server/hub-grants.cjs`、`hub-link-api.cjs` | 机器端：一次性链接、授权与撤销 |
| `components/hub/`、`lib/hub-shell.ts` | 外壳页面，以及“当前显示什么”的规则 |
| `lib/hub-protocol.ts`、`lib/hub-embed.ts` | 外壳与机器页面之间的消息；pi-web 嵌在 hub 里时的行为 |

设计与取舍见 [Hub 模式设计](../superpowers/specs/2026-12-24-hub-mode-design.md)，修改代码前先看 `AGENTS.md` 的 “Hub” 一节。

## 验证

```bash
node --require ./server/test-env.cjs --test server/hub/*.test.cjs lib/hub-*.test.mjs server/agents/hub-*.test.cjs
npx playwright test e2e/hub-shell.spec.ts e2e/hub-embed.spec.ts e2e/hub-link.spec.ts e2e/hub-mobile.spec.ts
npm run test:e2e:hub-real
```

`test:e2e:hub-real` 启动两个真实的 pi-web 和一个 hub，像用户一样添加和使用：切换、终端、上传下载、Git、确认弹窗、重启、断网、25 小时后、撤销授权、手机面板。它约需三分钟，每次重新编译（要能访问 Google Fonts），所以不在 `npm run test:e2e` 里。它只用临时的目录、端口和示例项目，不启动 Agent 或模型。Pi、Claude、Codex 聊天因此没有在真实链路里发过消息，由流式转发的单元测试覆盖。

**正式构建。** 2026-12-25 用 `npm run build` 的产物跑过同样的真实链路，全部通过。日常的测试都用开发模式。

**Safari。** 装好 Playwright 的 WebKit 后，一条命令就能跑外壳、嵌入页面和上面的真实链路：

```bash
npx playwright install webkit
npm run test:e2e:webkit
```

2026-12-25 用 WebKit 26.0 全部通过。它不能完全代替 Safari，另外手工检查：

1. 在 Safari 里通过 hub 丢弃一处 Git 改动并推送：确认框以机器名开头，取消时什么都不发生，确认后才执行。
2. 切换两台机器后直接在终端里打字，再按 `Ctrl+Option+1`。
3. 在 iPhone 上：打开面板后用返回手势关闭；打开终端键盘，Esc、Ctrl 等按键仍在键盘上方；添加到主屏幕后顶部和底部没有被遮住。
