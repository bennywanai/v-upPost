# v-upPost

一个统一的社交媒体发布 API：调用一次就能把视频、图片或文字发到多个平台。接口路径和参数对齐 [Upload-Post](https://www.upload-post.com/)，所以已有的 n8n、Make 或脚本工作流只要换掉 base URL 和 API Key 就能迁过来。

调研笔记见 [docs/RESEARCH.md](docs/RESEARCH.md)，各平台的开发者应用怎么申请、怎么配置见 [docs/PLATFORM_SETUP.md](docs/PLATFORM_SETUP.md)。用真实账号测试的步骤见 [docs/REAL_TESTING.md](docs/REAL_TESTING.md)。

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
| 真实发布：**Telegram**、**Bluesky**（填写凭据即可连接） | ✅ |
| 真实发布：**YouTube**、**TikTok**、**Facebook 主页**、**Instagram**、**Threads**（OAuth 登录，token 自动续期） | ✅ 需要先在各平台创建应用并填好环境变量，见 [PLATFORM_SETUP](docs/PLATFORM_SETUP.md) |
| OAuth token 加密存储（AES-256-GCM） | ✅ 需要设置 `ENCRYPTION_KEY` |
| **数据统计**：播放、点赞、评论、分享、收藏数；每小时自动刷新，保留历史；可按 profile 或平台汇总 | ✅ YouTube、TikTok、Instagram、Facebook、Threads |
| **评论**：读取评论（含楼中楼回复），回复评论 | ✅ YouTube、Instagram、Facebook、Threads。TikTok 的公开 API 不提供评论接口 |
| 真实发布：X、LinkedIn、Pinterest、Reddit 等 | 🚧 目前由 mock 驱动模拟 |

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

配置写在 `.env` 里（从 `.env.example` 复制一份），所有 npm 命令都会自动读取。

| 命令 | 作用 |
| --- | --- |
| `npm run doctor [-- --network]` | 检查配置、各平台要登记的回调地址，以及能否访问各平台 API |
| `npm run connect -- start <platform> <profile>` / `finish '<url>'` | 在命令行完成 OAuth 连接，适用于浏览器访问不到服务的情况 |
| `npm run smoke -- --key K --user U --platform p1,p2` | 对正在运行的服务做一次真实发布测试，自动生成测试媒体 |
| `npm run test-media` | 用 ffmpeg 生成测试视频和图片 |
| `npm run engage -- --key K --request R [--comments p \| --platform p --reply ID --text T]` | 查看已发布帖子的数据，列出评论，回复评论 |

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
| `ENCRYPTION_KEY` | 无 | 用来加密数据库里的 OAuth token。接入真实账号后务必设置，设置后不要更换 |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | 无 | YouTube |
| `GOOGLE_CLIENT_AUTH` | `body` | 设为 `basic` 时以 HTTP Basic 方式发送 Secret；Secret 留空时由出站代理或网关添加 |
| `TIKTOK_CLIENT_KEY` / `TIKTOK_CLIENT_SECRET` | 无 | TikTok |
| `FACEBOOK_APP_ID` / `FACEBOOK_APP_SECRET` | 无 | Facebook 主页 |
| `INSTAGRAM_APP_ID` / `INSTAGRAM_APP_SECRET` | 无 | Instagram（使用 Instagram 登录） |
| `THREADS_APP_ID` / `THREADS_APP_SECRET` | 无 | Threads |
| `META_GRAPH_VERSION` | `v23.0` | Facebook 和 Instagram 使用的 Graph API 版本 |
| `METRICS_REFRESH_MINUTES` | `60` | 数据自动刷新间隔 |
| `METRICS_MAX_AGE_DAYS` | `30` | 只自动刷新这么多天内发布的帖子 |

某个平台的 ID 和 Secret 都填了，它的 OAuth 驱动才会启用。OAuth 回调地址固定为 `${PUBLIC_URL}/oauth/<platform>/callback`。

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
| GET | `/api/uploadposts/analytics/:request_id?refresh=true&history=true` | 单个帖子在各平台的数据。`refresh` 立即从平台拉取，`history` 附带历史快照 |
| GET | `/api/uploadposts/analytics?user=&platform=&days=30` | 汇总：总数、按平台分组，以及每个帖子的最新数据 |
| GET | `/api/uploadposts/comments/:request_id?platform=&cursor=&limit=` | 读取评论；返回 `next_cursor` 用于翻页 |
| POST | `/api/uploadposts/comments/:request_id/reply` | 回复评论：`{ platform, comment_id, text }` |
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
- `<平台>_<选项>`：平台专属参数，原样传给该平台的驱动，例如 `youtube_privacy_status`、`tiktok_privacy_level`、`facebook_page_id`。完整列表见 [PLATFORM_SETUP](docs/PLATFORM_SETUP.md)。

TikTok、Instagram 和 Threads 要等平台处理完媒体，同步请求可能要等几分钟，建议用 `async_upload=true` 加 webhook。

返回的状态有：`processing`、`queued`、`scheduled`、`completed`、`partial`（部分平台失败）、`failed`、`cancelled`。每个平台的结果在 `results.<platform>` 里。

### 数据统计和评论

- 发布成功后，服务每 `METRICS_REFRESH_MINUTES`（默认 60）分钟自动刷新一次数据，只刷新 `METRICS_MAX_AGE_DAYS`（默认 30）天内的帖子。每次刷新都保留一条快照，可以用来画趋势图。
- 字段统一为 `views`、`likes`、`comments`、`shares`、`saves`、`reach`，平台不提供的字段为 `null`。
- 拉取失败（例如额度用完）会记在 `last_error` 里，上一次成功的数据仍然保留，下一个刷新周期再重试。
- 平台不支持的操作返回 `501`，平台接口报错返回 `502` 并带上平台原始的错误信息。
- 评论统一格式为 `{ id, text, author, author_id, created_at, like_count, reply_count, replies[] }`。回复评论时传 `comment_id`；在 Threads 上，回复本身会作为一条新帖子发出。

Webhook 在发布结束时以 `POST` 发出，请求体是 `{"event":"post.finished","data":{...}}`，请求头 `X-VUP-Signature: sha256=<hex>` 是用 webhook 密钥对请求体做的 HMAC-SHA256。

## 架构

```
src/
  app.js            HTTP 路由（Fastify）、鉴权、输入解析、配额、托管连接页
  db.js             SQLite schema 和数据访问层（所有 SQL 都在这里）
  publisher.js      把一个帖子并行发到各平台，汇总状态，发 webhook
  engagement.js     已发布帖子的数据统计和评论（复用发布时的驱动和 token）
  worker.js         轮询队列和到期的定时任务；用状态迁移做原子抢占
  platforms/
    rules.js        各平台的约束（类型、字数、标题、图片数）
    index.js        驱动注册表（真实驱动优先，mock 兜底）
    youtube.js      YouTube Data API v3（Google OAuth + PKCE，resumable 上传）
    tiktok.js       TikTok Content Posting API（Direct Post，分片上传，轮询发布状态）
    meta.js         Facebook 主页、Instagram、Threads（Graph API，容器式发布）
    telegram.js     Telegram Bot API
    bluesky.js      AT Protocol
    mock.js         模拟驱动
    http.js         OAuth 和 HTTP 公共工具
  secretBox.js      token 加密
```

新增一个平台只需要写一个驱动，再到 `platforms/index.js` 里注册。驱动有两种：

- **凭据型**：实现 `{ name, connectFields, verify(credentials), publish(...) }`。托管页会显示一个表单让用户填凭据。
- **OAuth 型**：实现 `{ name, oauth: true, usesPkce, authorizeUrl(...), exchange(...), publish(...) }`。授权、回调、state 校验和 cookie 防 CSRF 都由 `app.js` 统一处理。

`publish` 收到的参数是 `{ post, caption, media, options, credentials, saveCredentials, mediaUrl }`。token 续期后调用 `saveCredentials` 保存；`mediaUrl(item)` 返回该媒体的公网 URL。

## 路线图

1. 接入 LinkedIn、X、Pinterest、Reddit 的 OAuth。
2. 用真实账号把 TikTok、YouTube、Meta 的驱动完整跑一遍。目前只用模拟的平台 API 测过，见下方测试说明。
3. 媒体存储换成 S3/R2，发布完成后清理；大文件分片上传。
4. 新评论推送：定时拉取评论，有新评论时发 webhook，便于自动回复。
5. JS 和 Python SDK、MCP Server、n8n 节点。
6. 计费（Stripe）和控制台前端。
7. 多实例部署：把队列换成 Postgres `SKIP LOCKED` 或 Redis。

## 测试

```bash
npm test
```

TikTok、YouTube、Meta 的驱动测试用的是脚本化的假平台 API（`test/fakeFetch.js`），请求和响应按各平台官方文档构造。没有连过真实平台，所以拿到开发者应用后，请先按 [PLATFORM_SETUP](docs/PLATFORM_SETUP.md) 末尾的自测步骤用测试账号实际跑一遍。
