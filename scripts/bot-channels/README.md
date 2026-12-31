# Bot 外部消息桥

每个进程连接一个 Bot。渠道平台只接触桥的回调，桥用独立的 Webhook 密钥连接运行 Bot 的机器。发送者必须在允许名单内。收到消息后，先在 **Bot 设置 → Channels → Webhook** 同意执行，再核对回复和目标，点击 **Share result** 才会发回原渠道。群组里的回复对该群或话题内的其他成员可见。

## 配置

1. 在 Bot 的 Channels 页启用 Webhook。取该页的 Bot ID 和一次性显示的密钥，分别设置为 `BOT_ID` 和 `BOT_KEY`。设置 `BOT_HOOK` 为机器的完整接口地址，如 `https://example.com/api/bot-webhook`。同机也可以使用回环 HTTP。请使用进程管理器的私密环境变量，勿将凭据写入仓库。
2. 设置 `ALLOW_SENDERS`，用英文逗号分隔，格式如 `telegram:123456,feishu:ou_example,wecom:member`。分别使用 Telegram 数字用户 ID、飞书 open_id 和企业微信 UserID。只配置准备启用的渠道。
3. 在仓库根目录执行以下命令。测试在本机用样例回调和模拟的发送接口运行。

```sh
cd scripts/bot-channels
npm ci --ignore-scripts
npm test
npm start
```

默认监听 `127.0.0.1:30148`，用 `PORT` 改端口。通过 HTTPS 反向代理只公开所需回调路径，保留请求头和查询参数。避免在访问日志中记录密钥或消息正文。同一个 Bot 和 Webhook 密钥只运行一个桥实例。

| 渠道 | 环境变量 | 平台端配置 |
| --- | --- | --- |
| [Telegram Bot API](https://core.telegram.org/bots/api#setwebhook) | `TG_TOKEN`、`TG_SECRET` | 用 setWebhook 注册 `/telegram`，secret_token 对应 TG_SECRET，订阅 message。忽略 Bot 和匿名群管理身份。 |
| [飞书应用](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive) | `FS_APP`、`FS_SECRET`、`FS_VERIFY` | 自建应用的 App ID、App Secret、Verification Token。使用明文事件和 HTTPS，将 `/feishu` 配为回调，订阅 im.message.receive_v1。授予收消息、回复及所需文件权限。暂不支持 Encrypt Key 模式或国际版 API 域名。 |
| [企业微信自建应用](https://developer.work.weixin.qq.com/document/path/90238) | `WX_CORP`、`WX_AGENT`、`WX_SECRET`、`WX_TOKEN`、`WX_AES` | 依次为企业 ID、应用 AgentId、应用 Secret、回调 Token、43 位 EncodingAESKey。回调路径 `/wecom` 支持 GET 校验和 POST 消息。使用 [@wecom/crypto](https://www.npmjs.com/package/%40wecom/crypto) 验签、解密并核对企业及应用。 |

## 消息、留存与重试

- 每条请求最多 4,000 个字符，可附一个不超过 8 KiB 的 UTF-8 文本文件（txt、md、json、log）。不执行附件。图片、音视频、文件夹和其他消息类型暂不转发。
- 同一渠道、应用、发送者、会话或话题的最近五条已发布问答以截短文本供下一轮参考。每条请求在新的执行会话处理。旧附件、未发布草稿和本机对话不会自动拼入下一轮。Bot 使用自身已有的项目权限，审批前请阅读请求和附件。
- 桥按渠道事件 ID 去重。轮询间隔为每轮结束后 5 秒。待处理记录在用户私有目录 `~/.pi-web/bridge/<scope>/pending.json`，只保存路由和状态。停止桥后可查看其中的记录。消息正文和审核历史保存在 Bot 收件箱。每代密钥最多 200 条，轮换前先处理在途消息。
- 发出前持久化 `uncertain`。网络断开、超过平台消息长度限制或发送失败时，检查原渠道的送达情况。桥不会自动重发状态不确定的消息。变更账号或移除允许名单成员后不会向旧目标发送。轮换密钥或更换 Bot 后使用独立队列。
- 实际上线需在目标平台完成应用授权、回调验证与测试账号收发。本仓库的自动测试不使用平台账号。
