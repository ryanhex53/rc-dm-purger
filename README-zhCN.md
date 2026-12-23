# Rocket.Chat DM 阅后即焚外挂(不改源码)

外挂程序,定时检查 DM 双方是否都已读,已读的消息立即删除(远快于 5 分钟要求)。
Rocket.Chat 本体(Docker 部署)零改动。

## 原理

| 环节 | 做法 | 为什么 |
|---|---|---|
| 已读判定 | **只读** MongoDB:取 `rocketchat_subscription` 里 DM 双方的 `ls`(最后已读时间),凡是 `ts <= min(双方ls)` 的消息即"双方已读" | CE 的 REST API 只能查自己订阅,没有查他人已读的管理接口(`read_receipts` 逐条回执是 EE/license 功能);本地测试环境直连库最可靠 |
| 删除 | REST `POST /v1/chat.delete`(管理员凭据,`asUser=true` 以作者身份删) | RC 8.x 起 `canDeleteMessage` 要求删除者能访问房间,非参与者的管理员删他人 DM 会被拒;`asUser` 路径只校验调用者的 `force-delete-message` 权限(管理员默认有)。走 API 删除服务端会广播 `notify.deleteMessage`,双方在线时消息**实时**从 UI 消失;直接删库则要等对方刷新 |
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

`RC_DELAY_MINUTES` 的宽限期从**后读到的一方**(max `ls`)时刻起算——双方都读完,
完成时刻取决于补读的一方。任意一方最后阅读后 N 分钟内都不会删:无论是一方持续
在读,还是一方回来补读对方早已读过的历史消息,删除都会一直顺延,直到房间静默
满 N 分钟才清场。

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
