# v-upPost

一个统一的社交媒体发布 API：调用一次就能把视频、图片或文字发到多个平台。接口路径和参数对齐 [Upload-Post](https://www.upload-post.com/)，所以已有的 n8n、Make 或脚本工作流只要换掉 base URL 和 API Key 就能迁过来。

调研笔记见 [docs/RESEARCH.md](docs/RESEARCH.md)。

## 当前状态（MVP）

| 能力 | 状态 |
| --- | --- |
| API Key 鉴权、套餐配额（月上传数、profile 数、平台限制） | ✅ |
| Profile 管理，用 JWT 托管页连接社交账号（可白标） | ✅ |
| 视频、图片（含轮播）、文字发布，可传文件或 URL | ✅ |
| 同步、异步（`async_upload`）、定时（`scheduled_date`） | ✅ |
| 状态查询、历史、取消定时任务、重试失败的平台 | ✅ |
| 发布前按平台校验（标题必填、字数、图片数、内容类型） | ✅ |
| Webhook 回调，带 HMAC-SHA256 签名 | ✅ |
| 真实发布：**Telegram**、**Bluesky** | ✅ |
| 真实发布：TikTok、YouTube、Instagram、Facebook、X、LinkedIn 等 | 🚧 目前由 mock 驱动模拟。每个平台都要先申请开发者应用并通过审核 |

## 快速开始

需要 Node.js 22.13 或以上（使用内置的 `node:sqlite`，不依赖原生模块）。

```bash
npm install
```

```bash
JWT_SECRET=change-me npm run create-account -- "my company" pro
```

```bash
JWT_SECRET=change-me npm start
```

`create-account` 会打印一个 API Key，它只显示这一次。

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | 监听地址 |
| `PUBLIC_URL` | `http://localhost:$PORT` | 用来拼接账号连接链接 |
| `JWT_SECRET` | 随机生成 | 连接链接的签名密钥。生产环境必须设置 |
| `DATA_DIR` | `./data` | SQLite 数据库和上传媒体的存放目录 |
| `PUBLISH_MODE` | `mock` | `mock`：没有真实驱动的平台用模拟发布；`live`：只允许真实驱动 |
| `WORKER_INTERVAL_MS` | `2000` | 队列和定时任务的轮询间隔 |
| `MAX_UPLOAD_BYTES` | 2 GiB | 单个文件的大小上限 |

## 用法示例

```bash
curl -X POST localhost:3000/api/uploadposts/users -H "Authorization: Apikey $KEY" -H 'content-type: application/json' -d '{"username":"acme"}'
```

生成连接链接，然后把 `access_url` 发给终端用户，让他们自己连接账号：

```bash
curl -X POST localhost:3000/api/uploadposts/users/generate-jwt -H "Authorization: Apikey $KEY" -H 'content-type: application/json' -d '{"username":"acme","platforms":["youtube","tiktok","telegram"]}'
```

一次发布到多个平台：

```bash
curl -X POST localhost:3000/api/upload -H "Authorization: Apikey $KEY" -F user=acme -F 'platform[]=youtube' -F 'platform[]=tiktok' -F title='新品发布' -F description='#launch' -F video=@clip.mp4
```

## API

所有 `/api/*` 请求都要带请求头 `Authorization: Apikey <KEY>`。请求体可以是 JSON，也可以是 multipart。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/upload` | 发布视频：`video` 传文件或 URL |
| POST | `/api/upload_photos` | 发布图片或轮播：`photos[]` 传文件或 URL |
| POST | `/api/upload_text` | 发布文字：`title`，或用 `text` / `description` |
| GET | `/api/uploadposts/status?request_id=` | 查询状态，也接受 `job_id` |
| GET | `/api/uploadposts/history?page=&limit=&status=` | 发布历史 |
| GET | `/api/uploadposts/schedule` | 定时任务列表 |
| DELETE | `/api/uploadposts/schedule/:job_id` | 取消定时任务 |
| POST | `/api/uploadposts/retry/:request_id` | 只重试失败的平台 |
| POST/GET/DELETE | `/api/uploadposts/users[/:username]` | Profile 管理 |
| DELETE | `/api/uploadposts/users/:username/social/:platform` | 断开某个平台的账号 |
| POST | `/api/uploadposts/users/generate-jwt` | 生成连接链接（有效期 1 小时），可选 `platforms`、`redirect_url` |
| POST/DELETE | `/api/uploadposts/webhook` | 设置或删除 webhook，设置时返回签名密钥 |
| GET | `/api/uploadposts/me` | 账号信息和本月用量 |
| GET | `/api/platforms` | 平台列表和各自的限制（不需要鉴权） |

三个发布接口的公共参数：

- `user`：profile 名称。
- `platform[]`：目标平台，可以传多个。
- `title`、`description`：标题和正文。
- `scheduled_date`：ISO-8601 时间，传了就定时发布。
- `async_upload=true`：异步发布，立即返回。
- `<平台>_<选项>`：平台专属参数，原样传给该平台的驱动，例如 `youtube_privacy_status`。

返回的状态有：`processing`、`queued`、`scheduled`、`completed`、`partial`（部分平台失败）、`failed`、`cancelled`。每个平台的结果在 `results.<platform>` 里。

Webhook 在发布结束时以 `POST` 发出，请求体是 `{"event":"post.finished","data":{...}}`，请求头 `X-VUP-Signature: sha256=<hex>` 是用 webhook 密钥对请求体做的 HMAC-SHA256。

## 架构

```
src/
  app.js            HTTP 路由（Fastify）、鉴权、输入解析、配额、托管连接页
  db.js             SQLite schema 和数据访问层（所有 SQL 都在这里）
  publisher.js      把一个帖子并行发到各平台，汇总状态，发 webhook
  worker.js         轮询队列和到期的定时任务；用状态迁移做原子抢占
  platforms/
    rules.js        各平台的约束（类型、字数、标题、图片数）
    index.js        驱动注册表（真实驱动优先，mock 兜底）
    telegram.js     Telegram Bot API
    bluesky.js      AT Protocol
    mock.js         模拟驱动
```

新增一个平台只需要写一个驱动，实现 `{ name, connectFields, verify(credentials), publish({ post, caption, media, options, credentials }) }`，再到 `platforms/index.js` 里注册。需要 OAuth 的平台要再加授权回调路由，替换掉托管页上的表单。

## 路线图

1. 接入官方 OAuth：YouTube（Data API v3）、TikTok（Content Posting API，需要审核）、Meta（Instagram/Facebook/Threads Graph API）、LinkedIn、X。
2. 社交账号凭据加密存储。目前在 SQLite 里是明文。
3. 媒体存储换成 S3/R2，发布完成后清理；大文件分片上传。
4. 数据分析：拉取各平台的播放、点赞数据。
5. JS 和 Python SDK、MCP Server、n8n 节点。
6. 计费（Stripe）和控制台前端。
7. 多实例部署：把队列换成 Postgres `SKIP LOCKED` 或 Redis。

## 测试

```bash
npm test
```
