# Rocket.Chat DM 阅后即焚外挂(不改源码)

外挂程序,定时检查 DM 双方是否都已读,已读的消息立即删除(远快于 5 分钟要求)。
Rocket.Chat 本体(Docker 部署)零改动。
另附一个可选的客户端自定义脚本(同样零改动),处理后台/断线中的客户端漏收删除事件的情况,见[下文](#补充客户端切回对账脚本可选)。

## 原理

| 环节 | 做法 | 为什么 |
|---|---|---|
| 已读判定 | **只读** MongoDB:取 `rocketchat_subscription` 里 DM 双方的 `ls`(最后已读时间),凡是 `ts <= min(双方ls)` 的消息即"双方已读" | CE 的 REST API 只能查自己订阅,没有查他人已读的管理接口(`read_receipts` 逐条回执是 EE/license 功能);本地测试环境直连库最可靠 |
| 删除 | REST `POST /v1/chat.delete`(管理员凭据,`asUser=true` 以作者身份删) | RC 8.x 起 `canDeleteMessage` 要求删除者能访问房间,非参与者的管理员删他人 DM 会被拒;`asUser` 路径只校验调用者的 `force-delete-message` 权限(管理员默认有)。走 API 删除服务端会广播 `notify.deleteMessage`,双方在线时消息**实时**从 UI 消失(处于后台/断线中的客户端会错过该事件,见[客户端切回对账脚本](#补充客户端切回对账脚本可选));直接删库则要等对方刷新 |
| 调度 | 本地轮询,默认 30 秒一轮 | 已读后下一轮轮询即删,满足"5 分钟内";轮询失败自动下轮重试 |

幂等性天然成立:已删的消息从 Mongo 查询结果里消失,不会重复处理;
对已不存在消息的删除请求会被当作成功跳过。

## 使用

```bash
cd /path/to/rc-dm-purger
pip3 install -r requirements.txt

# 把 .env.example 复制为 .env 填好配置(脚本会自动加载同目录 .env)
python3 purger.py          # 常驻轮询模式
python3 purger.py --once   # 单次执行后退出(配合 crontab)
```

### crontab + venv(Ubuntu)

```bash
cd /path/to/rc-dm-purger
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
cp .env.example .env   # 填好配置
```

cron 直接调用 venv 里的 python(无需 source activate),最小粒度 1 分钟,
已读后最迟约 1 分钟删除,满足"5 分钟内":

```
* * * * * cd /path/to/rc-dm-purger && .venv/bin/python3 purger.py --once >> purger.log 2>&1
```

(脚本自动读取同目录 `.env`,cron 无需另配环境变量;`RC_POLL_SECONDS` 仅常驻模式有效。)

配置项(环境变量,或写入 `.env`):| 变量 | 说明 | 默认 |
|---|---|---|
| `RC_URL` | Rocket.Chat 地址 | `http://localhost:3000` |
| `MONGO_URL` / `MONGO_DB` | 只读连接的 Mongo 及库名 | `mongodb://localhost:27017` / `rocketchat` |
| `RC_ADMIN_USER` / `RC_ADMIN_PASS` | 管理员账号(必填) | — |
| `RC_DM_USERNAMES` | DM 双方用户名,逗号分隔(推荐) | — |
| `RC_ROOM_ID` | 或直接给房间 `_id`(与上者二选一) | — |
| `RC_POLL_SECONDS` | 轮询间隔(秒) | `30` |
| `RC_DELAY_MINUTES` | 双方都已读后延迟多少分钟再删(0=已读即删;支持小数,如 `0.5`=30 秒) | `0` |
| `RC_BATCH` | 每轮最多删多少条 | `200` |
| `RC_LOG_LEVEL` | 日志级别；默认 `INFO` 只记录警告和错误，设为 `DEBUG` 可查看详细运行过程 | `INFO` |

`RC_DELAY_MINUTES` 的宽限期从较慢一方读到该消息(min `ls`)时刻起算;
若双方持续互读,读位不断前移,删除会一直顺延,直到对话静默满 N 分钟
—— 通常这正是期望的行为(相当于"对话安静 N 分钟后才清场")。

**不删除的消息**:置顶(pinned)的消息、被任意一方加星标(starred)的消息,
查询条件里直接排除(`pinned: {$ne: true}`、`starred.0: {$exists: false}`)。
星标数据在消息文档上是 `starred: [{_id: 用户ID, ...}]` 数组,任意一方加星即保留。

`MONGO_URL` 怎么找:看 docker-compose 里 rocketchat 服务的 `MONGO_URL`
环境变量;如果 mongo 容器端口映射到了宿主机,用 `mongodb://127.0.0.1:<端口>`。
注意:RocketChat 的 Mongo 以副本集方式运行,副本集成员通告的是容器内部
主机名(如 `mongodb:27017`),pymongo 拿到后会去做服务发现,宿主机解析不了
该名字,所以宿主机直连必须加 `?directConnection=true` 跳过副本集发现。
(另:RocketChat 8.x 集合名为单数,`rocketchat_room` / `rocketchat_message` /
`rocketchat_subscription`,脚本已按此查询。)

## 补充:客户端切回对账脚本(可选)

`chat.delete` 广播的 `notify.deleteMessage` 是即发即弃的流事件,不落库、不回放。
客户端处于后台(桌面最小化/失焦,手机切后台)时如果恰好断线,就会错过这条事件;
Rocket.Chat 重连后只补拉新消息(`loadMissedMessages`),不回放删除,
被删的消息会一直留在页面上,直到整页刷新。

[`custom-script.js`](custom-script.js) 用 Rocket.Chat 自带的 Custom Script 机制(同样零改动)补这个缺口:
用户切回前台时,把当前 `/direct/` 房间页面上已渲染的消息与服务端最新消息对账,
本地有、服务端没有的,复用客户端原有的删除处理原地移除。

| 项 | 说明 |
|---|---|
| 安装 | 管理后台 → 设置 → Layout → Custom Scripts → **Custom Script for Logged In Users**,把 `custom-script.js` 全部内容粘贴进去保存;客户端**整页刷新**一次后生效(脚本在页面加载时注入)。该设置里若已有其它脚本,把文件末尾的 IIFE 追加在后面即可(服务端会把它们包进同一个处理函数) |
| 触发 | `visibilitychange` / 窗口 `focus`;离开(隐藏或失焦)≥30s 才检查,两次检查间隔 ≥30s;切回时若尚未重连,先等连接恢复(最长 60s) |
| 对账范围 | 仅 URL 为 `/direct/…` 的房间;最新 ≤200 条普通消息(不含系统消息、发送中的临时消息) |
| 前提 | `Message_ShowDeletedStatus` 关闭(与注意事项 1 一致)。开启时删除变成消息更新事件,脚本不处理 |
| 调试 | 把文件顶部 `DEBUG` 改为 `true`,切回后页面左下角显示一行对账结果(手机上不用连 devtools 也能看) |

实测环境:Rocket.Chat 8.5.5,桌面 Chrome、Android Chrome 159(legacy DDP 传输,即 `SDK_DDP_Transport_Enabled` 关闭)。
脚本依赖客户端内部结构(`Meteor.connection._stream` 的帧派发、消息 DOM 的 `data-mid`/`data-own`),升级后可能失效;
失效时的表现是"无操作",不会误删服务端数据(注入的事件只在本地生效,不会发给服务器)。

## 注意事项

1. **墓碑设置**:确认管理后台 `Message_KeepHistory` 与 `Message_ShowDeletedStatus`
   均为关闭(CE 默认关闭)。若开启,删除会留下"消息已删除"占位,不符合阅后即焚预期。
2. **已读语义**:用的是房间级 `ls`(对方打开房间、读到最新即更新),不是"眼睛真正
   看过某一条"的逐条回执 —— 和 Rocket.Chat 原生已读回执的派生逻辑一致。
   对方一直不打开房间,消息就一直保留,这是正确行为。
3. **权限**:删除依赖管理员角色的 `force-delete-message`;别用被裁剪过权限的账号。
4. **房间类型校验**:无论用 `RC_ROOM_ID` 还是 `RC_DM_USERNAMES`,启动时都会校验
   目标房间确为 DM(`t: 'd'`),填成频道/群组 ID 会直接拒绝运行。
5. Mongo 连接仅做读查询,脚本不会写库。
6. **关闭线程功能**(可选,避免线程消息在未点开时被删):管理后台 → Threads →
   关闭 Enable(即 `Threads_enabled` 设置,默认开启),整个工作区禁用线程。
