# 中继

Hub 没有别人能直接连到的地址时（Tailscale 连不上、网络慢、在 NAT 后面），浏览器可以经过一台中继服务器打开它：`https://<hub 的 id>.<中继域名>`。做法学的是 Kettu 的中继（relay protocol 1）：Hub 主动连上中继并一直保持，中继每来一个浏览器就通知 Hub，Hub 再为它开一条连接，中继把两边接起来。

**中继看不到内容。** 浏览器和 Hub 之间是 TLS，证书和私钥只在 Hub 上（Hub 自己向 Let's Encrypt 申请）；中继只按浏览器要的名字（SNI）把加密字节转给对应的 Hub。Kettu 的设备是 App，用 Noise 加密；这里的设备是浏览器，所以用 TLS 代替 Noise。

## 用法

1. 在中继服务器上：域名 `relay.example.com` 和 `*.relay.example.com` 都指向它，开放 80 和 443，运行 `tianforge-relay run`（部署见 [deploy/relay.md](../../deploy/relay.md)）。
2. `tianforge-relay link` 打印链接 `https://relay.example.com#key=tfr_…`，里面是中继的访问密钥。
3. Hub → Manage machines → Hub devices & pairing → Relay，粘贴链接。Hub 登上中继后自己申请证书，显示 Connected 和地址。
4. 给每台设备装上 Hub 的设备证书（见下），之后在任何网络都能打开中继地址，用 Hub 密码登录。

离开中继（Leave）后 Hub 不再登上它。换一个中继会重新申请证书。

## 多个中继与自己的域名

一个 Hub 可以同时连几个中继（最多 8 个），比如国内一台、香港一台。每个中继各有一个地址 `<id>.<中继域名>`，都能用。

要一个地址走最近的中继，就给 Hub 一个自己的域名（Relays → Name of your own，比如 `hub.example.com`）：

1. 在域名服务商那里加 TXT 记录 `_tianforge.hub.example.com`，值 `tianforge-hub=<Hub 的 id>`（设置页面上有，可复制）。中继只有看到这条记录才会把这个名字交给这个 Hub，别的 Hub 冒领不了。
2. `hub.example.com` 用智能解析按线路指向中继：境内线路 CNAME 到国内中继的域名，境外线路 CNAME 到香港中继的域名。阿里云 DNS、DNSPod 的免费版都支持境内/境外。
3. Hub 发给每个中继这个名字，中继查 TXT 后接受；Hub 为它申请一张证书（Let's Encrypt 从哪台中继进来都行，都会转给 Hub）。页面显示证书有效期后，设备扫码、登录都用这个地址，换地方自动走近的中继，登录和主屏幕图标只有一个。

中继登录时查一次 TXT，之后每 30 分钟再查一次（有被拒的名字时每 2 分钟）；记录没了就不再转这个名字，DNS 暂时查不到则保持原样。中继查 DNS 用系统的解析，`TIANFORGE_RELAY_RESOLVER=1.1.1.1:53` 可以换。被拒的原因（没有记录、记录写的是别的 Hub、中继版本太旧等）显示在每个中继下面。

国内服务器对外开 80/443 需要域名备案；不备案的话可以两台都放境外（香港、日本），国内访问也过得去。

## 设备证书

经中继来的连接，没有 Hub 发的设备证书就什么都拿不到，连登录页都没有（403）；走 Tailscale、局域网直连的不受影响。有了证书还要 Hub 密码，是两道门。

1. Hub devices & pairing → Relay → Device certificates，输入设备名，点 Add device。
2. 页面显示一个二维码和一次性密码（`abcd-efgh-jkmn` 这种，没有 0/o/1/l/i）。手机扫码下载 `tianforge-hub.p12`，安装时输入密码；页面上有 iPhone、安卓、电脑各自的步骤。
3. 设备第一次带着证书连上，Hub 就记为已安装，链接随即失效；没装的话 10 分钟后失效。
4. Remove 吊销一台设备，它正开着的中继连接也立刻断开。所有中继离线时，可通过局域网等直连方式访问 Hub，查看设备列表和吊销证书。添加新设备需要至少一个持有有效证书的中继在线。

做法（`server/relay/device-certs.cjs`）：Hub 第一次添加设备时生成自己的设备证书颁发机构（RSA 2048，20 年），私钥只在 `device-certs.json`（0600）。每台设备一张证书（825 天，只能用于客户端认证），连同私钥打成 PKCS#12（3DES，iOS 和安卓都能装），只放在内存里等待下载；Hub 不保存设备私钥。TLS 向浏览器要证书但不强制（`requestCert`），这样没有证书的手机还能取自己的文件：没有证书时 Hub 只回答 `/device-cert/<令牌>`（256 位随机令牌），其他一律 403，WebSocket 也拒绝。认设备时比对的是 Hub 发出的那一张证书本身（指纹），TLS 握手已证明浏览器持有它的私钥；过期、吊销、别人签的证书都不算。最多 50 台设备。

## 组成

| 文件 | 作用 |
|---|---|
| `server/relay/protocol.cjs` | Hub 一侧的协议：Hub id（Ed25519 公钥 SHA-256 前 16 字节，base32）、签名内容、链接格式、WebSocket 与字节流互转；必须和 `relay/relay.go` 一致 |
| `relay/`（Go） | 中继本身（`dns_test.go` 测自己的域名的 TXT 检查），编译成一个文件 `tianforge-relay`，跑在服务器上，不需要 Node：`main.go` 命令 `run|link|new-key|version` 和设置，`relay.go` 443 上自己的名字走 `/v1`、`/v1/hosts/<id>`（登录）、`/v1/hosts/<id>/accept/<token>`（设备连接）；`<id>.<域名>` 转给该 Hub；80 上回答自己的证书检查，`<id>.<域名>` 的检查原样转给 Hub；`sniff.go` 读 ClientHello 里的 SNI 和端口 80 请求的 Host。自己的证书用 `golang.org/x/crypto/acme/autocert` |
| `server/relay/relay-link.cjs` | Hub 一侧：每个中继一条连接，登录（挑战 + Ed25519 签名 + 访问密钥，带上自己的域名）、断线重连（1 s 起，最多 60 s；密钥被拒后 5 min，被顶替后等用户点 Connect again）、为每个设备开连接、在 Hub 上结束 TLS（按 SNI 选证书）、每个名字一张证书，剩 30 天时续期 |
| `server/relay/acme.cjs` | Hub 的 Let's Encrypt 证书（http-01，经中继的 80 端口） |
| `server/relay/device-certs.cjs` | 设备证书：颁发、一次性下载、认设备、吊销 |

Hub 把中继来的连接交给和主端口同一套处理（`hub-server.cjs` 的 `handlers`），所以登录、同源检查、Cookie 都一样；`Secure` 因为连接是 TLS。中继来的连接标记 `relayed`，对方地址是中继看到的浏览器地址；中继不能冒充回环地址（会被当作本机代理）。Hub 在中继上的名字算 Hub 自己的 Host。

限制（与 Kettu 相同，另加每个地址同时最多 64 个连接、中继自己的 HTTPS 空闲 60 s 断开）：每个 WebSocket 消息最多 64 KiB，每个 Hub 最多 32 个设备连接，每个地址每分钟 240 个设备连接、30 次登录，10 s 内没有登录/ClientHello/请求头就断开。同一身份再次登录时，旧的被顶替（4409），它不再自动重连（否则两个会轮流顶替），设置里点 Connect again 才重新登上。中继停止时通知 Hub（drain），Hub 重新登录。

## 安全

- 中继没有 Hub 的私钥，读不到也改不了内容；访问密钥只决定谁能把 Hub 挂到中继上，不能打开 Hub。打开 Hub 要设备证书，再加 Hub 的密码或配对。
- **中继的运营者同时掌握域名和 80 端口，可以给 `<id>.<域名>` 另外申请一张证书，从而冒充 Hub。** 所以中继要自己运营（这是设计前提），或者只用信任的。这样申请的证书会出现在公开的证书透明日志里，可以查到。App 可以像 Kettu 那样固定对方公钥，浏览器不能。
- 中继只给自己的 Hub 用，不要给不信任的人：同一个中继下的 `<id>.<域名>` 在浏览器看来是同一站点（SameSite 挡不住它们之间的请求）。Hub 仍检查每个接口请求的 Origin，所以目前不会被利用，但别让陌生人的 Hub 和你的挂在一起。
- 设备证书文件里只有设备自己的证书，不含 Hub 的颁发机构证书；颁发机构证书也只能用于设备登录（extKeyUsage clientAuth），即使有人把它设为信任，它也不能给网站作保。
- Hub 的中继地址会出现在证书透明日志里；没有设备证书的人知道它也什么都看不到。
- `relay.json`（Hub 目录，0600）保存链接、身份私钥、Let's Encrypt 账户和证书；API 和界面从不返回访问密钥。

## 测试

`relay/*_test.go`：SNI、Host、登录签名、设置和访问密钥。`server/relay/relay.test.cjs`：先编译 Go 中继（没装 Go 就跳过），再让真实的中继和 Hub 一侧在本机端口上跑，证书由 openssl 现做，Let's Encrypt 由一个走中继 80 端口取回检查答案的替身代替；另有一条经中继访问真实 Hub 进程（`run-hub.cjs`）的测试：没有证书一律 403，用链接取证书文件、错密码打不开、装上后能登录、别人签的证书不行、吊销后开着的连接也断开。`e2e/hub-mobile.spec.ts` 检查设置界面。没有在真实服务器、真实 Let's Encrypt 和真实手机上试过。
