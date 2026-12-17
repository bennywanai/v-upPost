# v-upPost

一个统一的社交媒体发布 API。调用一次，就能把视频、图片或文字发到 YouTube、TikTok、Instagram、Facebook、Threads 等多个平台，并且可以定时发布、查看数据、读取和回复评论。

接口路径和参数对齐 [Upload-Post](https://www.upload-post.com/)，已有的 n8n、Make 或脚本工作流只要换掉 base URL 和 API Key 就能迁过来。

> **项目状态**：功能代码完整，自动化测试全部通过。YouTube、TikTok、Meta 的驱动目前只在按官方文档模拟的平台接口上测过，还没有用真实账号验证，步骤见 [真实账号测试手册](docs/REAL_TESTING.md)。

## 目录

- [功能](#功能)
- [平台支持](#平台支持)
- [快速开始：不需要任何平台凭据，本地体验完整流程](#快速开始不需要任何平台凭据本地体验完整流程)
- [使用流程](#使用流程)
- [API 参考](#api-参考)
- [配置](#配置)
- [命令行工具](#命令行工具)
- [部署](#部署)
- [安全](#安全)
- [项目结构](#项目结构)
- [测试](#测试)
- [已知限制与路线图](#已知限制与路线图)
- [文档索引](#文档索引)

## 功能

- **一次发布到多个平台**：支持视频、图片（含轮播）和文字，媒体可以上传文件，也可以传 URL。发布前按各平台的规则校验，例如 YouTube 标题必填、X 限 280 字、图片数量上限。
- **绑定账号**：每个 API Key 下可以建多个 profile（发布身份），每个 profile 挂多个平台账号。服务提供托管的连接页，终端用户在页面上自己用 OAuth 授权，所以适合 SaaS 多租户和白标。
- **定时发布**：传 `scheduled_date` 就会到点自动发布。定时任务可以查看、取消；失败的平台可以单独重试。
- **数据统计**：自动拉取每个平台的播放、点赞、评论、分享、收藏数，每小时刷新一次并保留历史，可以按 profile 或平台汇总。
- **评论管理**：读取评论（含楼中楼回复），回复评论。
- **Webhook**：发布完成后回调通知，请求带 HMAC 签名。
- **套餐配额**：按套餐限制每月上传次数、profile 数量和可用平台。

## 平台支持

| 平台 | 发布 | 数据统计 | 读取评论 | 回复评论 | 连接方式 |
| --- | --- | --- | --- | --- | --- |
| YouTube | ✅ 视频（Shorts 自动识别） | ✅ | ✅ | ✅ | Google OAuth |
| TikTok | ✅ 视频、图片 | ✅ 仅公开视频 | ❌ | ❌ | TikTok OAuth |
| Instagram | ✅ Reels、图片、轮播、快拍 | ✅ | ✅ | ✅ | Instagram 登录 |
| Facebook 主页 | ✅ 视频、图片、文字 | ✅ | ✅ | ✅ | Facebook 登录 |
| Threads | ✅ 文字、图片、视频、轮播 | ✅ | ✅ | ✅ | Threads OAuth |
| Telegram | ✅ 全部类型 | — | — | — | Bot Token |
| Bluesky | ✅ 文字、图片 | — | — | — | App Password |
| X、LinkedIn、Pinterest、Reddit、Discord、Mastodon、Google Business | 🚧 模拟 | 🚧 模拟 | 🚧 模拟 | 🚧 模拟 | — |

- TikTok 的公开 API 没有评论接口，只有 TikTok for Business 的 Business API 有，需要单独申请，目前没有接入。
- 使用 OAuth 的平台都要先在平台后台创建开发者应用，并通过审核后才能给普通用户使用。具体步骤见 [平台接入指南](docs/PLATFORM_SETUP.md)。
- 标为"模拟"的平台在 `PUBLISH_MODE=mock`（默认）下由模拟驱动处理：发布、数据和评论都能走通，但不会真的发到平台上，方便开发和演示。

## 快速开始：不需要任何平台凭据，本地体验完整流程

需要 Node.js 22.13 或以上。数据库用 Node 内置的 SQLite，不需要另外安装。

```bash
git clone https://github.com/bennywanai/v-upPost.git && cd v-upPost
```

```bash
npm install && cp .env.example .env
```

在 `.env` 里填好 `JWT_SECRET` 和 `ENCRYPTION_KEY`，用 `openssl rand -hex 32` 生成。然后创建账号，它会打印一个 API Key，只显示这一次：

```bash
npm run create-account -- demo pro
```

```bash
npm start
```

另开一个终端，先把 Key 存进变量：

```bash
export KEY=<上面打印的 API Key>
```

创建 profile：

```bash
curl -X POST localhost:3000/api/uploadposts/users -H "Authorization: Apikey $KEY" -H 'content-type: application/json' -d '{"username":"acme"}'
```

生成连接链接：

```bash
curl -X POST localhost:3000/api/uploadposts/users/generate-jwt -H "Authorization: Apikey $KEY" -H 'content-type: application/json' -d '{"username":"acme"}'
```

在浏览器打开返回的 `access_url`，点 YouTube 和 TikTok 的 "Connect (simulated)"。然后发一条测试视频，命令会自动生成测试视频，需要 ffmpeg：

```bash
npm run smoke -- --key $KEY --user acme --platform youtube,tiktok
```

用输出里的 `request_id` 查看数据：

```bash
npm run engage -- --key $KEY --request <request_id>
```

列出评论：

```bash
npm run engage -- --key $KEY --request <request_id> --comments youtube
```

要接真实平台：在 `.env` 里填入对应平台的 ID 和 Secret，运行 `npm run doctor -- --network` 检查配置，然后按 [真实账号测试手册](docs/REAL_TESTING.md) 操作。

## 使用流程

### 1. 创建 profile，让用户连接账号

```bash
curl -X POST localhost:3000/api/uploadposts/users/generate-jwt \
  -H "Authorization: Apikey $KEY" -H 'content-type: application/json' \
  -d '{"username":"acme","platforms":["youtube","tiktok","instagram"],"redirect_url":"https://your.app/done"}'
```

返回的 `access_url` 有效期 1 小时，把它发给终端用户。用户在页面上逐个平台授权，完成后可以点链接回到 `redirect_url`。

### 2. 发布，可以定时

```bash
curl -X POST localhost:3000/api/upload -H "Authorization: Apikey $KEY" \
  -F user=acme -F 'platform[]=youtube' -F 'platform[]=tiktok' \
  -F title='新品发布' -F description='#launch' \
  -F scheduled_date='2026-12-20T09:00:00+08:00' \
  -F youtube_privacy_status=public \
  -F video=@clip.mp4
```

- 不传 `scheduled_date`、也不传 `async_upload=true` 时，请求会等所有平台都发布完才返回。
- 传 `async_upload=true` 时立即返回 `request_id`。
- 传 `scheduled_date` 时返回 `job_id`，到点后自动发布。

### 3. 查看结果

```bash
curl "localhost:3000/api/uploadposts/status?request_id=<id>" -H "Authorization: Apikey $KEY"
```

也可以先注册 webhook，发布结束时服务会主动通知你：

```bash
curl -X POST localhost:3000/api/uploadposts/webhook -H "Authorization: Apikey $KEY" -H 'content-type: application/json' -d '{"url":"https://your.app/hooks/vup"}'
```

### 4. 查看数据，管理评论

```bash
curl "localhost:3000/api/uploadposts/analytics/<request_id>?refresh=true" -H "Authorization: Apikey $KEY"
```

```bash
curl "localhost:3000/api/uploadposts/comments/<request_id>?platform=youtube" -H "Authorization: Apikey $KEY"
```

```bash
curl -X POST localhost:3000/api/uploadposts/comments/<request_id>/reply -H "Authorization: Apikey $KEY" -H 'content-type: application/json' -d '{"platform":"youtube","comment_id":"<评论ID>","text":"谢谢支持！"}'
```

## API 参考

所有 `/api/*` 请求都要带请求头 `Authorization: Apikey <KEY>`（也接受 `Bearer`）。请求体可以是 JSON，也可以是 `multipart/form-data`。

### 发布

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/upload` | 发布视频：`video` 传文件或 URL |
| POST | `/api/upload_photos` | 发布图片或轮播：`photos[]` 传文件或 URL，可以传多个 |
| POST | `/api/upload_text` | 发布文字：用 `title`，或 `text` / `description` |

公共参数：

| 参数 | 说明 |
| --- | --- |
| `user` | profile 名称，必填 |
| `platform[]` | 目标平台，可以传多个，也可以用逗号分隔 |
| `title`、`description` | 标题和正文。YouTube、Reddit、Pinterest 的标题是单独的字段，其他平台用 `description` 作为正文，没有时用 `title` |
| `scheduled_date` | ISO-8601 时间，必须带时区（`Z` 或 `+08:00`），传了就定时发布。`youtube_publish_at` 同样要带时区 |
| `async_upload` | 为 `true` 时异步发布，立即返回 |
| `<平台>_<选项>` | 平台专属参数，例如 `youtube_privacy_status`、`youtube_tags`、`tiktok_privacy_level`、`facebook_page_id`、`instagram_share_to_feed`。完整列表见 [平台接入指南](docs/PLATFORM_SETUP.md) |

### 任务与历史

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/uploadposts/status?request_id=` | 查询状态，也接受 `job_id` |
| GET | `/api/uploadposts/history?page=&limit=&status=` | 发布历史 |
| GET | `/api/uploadposts/schedule` | 定时任务列表 |
| DELETE | `/api/uploadposts/schedule/:job_id` | 取消定时任务 |
| POST | `/api/uploadposts/retry/:request_id` | 只重试失败的平台 |

发布前会按各平台规则校验，不通过返回 400 并在 `details` 里列出原因。主要规则：YouTube 描述不超过 5000 字节（一个汉字 3 字节），标题和描述不能有 `<` `>`；TikTok 文案按 UTF-16 计 2200（一个 emoji 算 2）；Instagram 图片只接受 JPEG，TikTok 图片接受 JPEG 和 WebP；图片帖里只有 Instagram 和 Threads 允许混入视频。

帖子的状态有：`processing`、`queued`、`scheduled`、`completed`、`partial`（部分平台失败）、`failed`、`cancelled`。每个平台的结果在 `results.<platform>` 里，包括 `status`、`post_id`、`url`、`error`。

### 数据统计

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/uploadposts/analytics/:request_id` | 单个帖子在各平台的最新数据。加 `refresh=true` 立即从平台拉取，加 `history=true` 附带历史快照 |
| GET | `/api/uploadposts/analytics?user=&platform=&days=30` | 汇总：总计、按平台分组，以及每个帖子的最新数据 |

- 字段统一为 `views`、`likes`、`comments`、`shares`、`saves`、`reach`，平台不提供的字段为 `null`。
- 服务每 `METRICS_REFRESH_MINUTES` 分钟自动刷新 `METRICS_MAX_AGE_DAYS` 天内发布的帖子，每次刷新都保留一条快照。
- 拉取失败时，错误记在 `last_error` 里，上一次成功的数据仍然保留。

### 评论

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/uploadposts/comments/:request_id?platform=&cursor=&limit=` | 读取评论，用返回的 `next_cursor` 翻页 |
| POST | `/api/uploadposts/comments/:request_id/reply` | 回复评论，请求体为 `{ "platform", "comment_id", "text" }` |

评论的格式统一为 `{ id, text, author, author_id, created_at, like_count, reply_count, replies[] }`。在 Threads 上，回复本身会作为一条新帖子发出。

### 账号与 profile

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/uploadposts/users` | 创建 profile：`{ "username" }` |
| GET | `/api/uploadposts/users[/:username]` | 列出 profile 及其已连接的账号 |
| DELETE | `/api/uploadposts/users/:username` | 删除 profile |
| DELETE | `/api/uploadposts/users/:username/social/:platform` | 断开某个平台的账号 |
| POST | `/api/uploadposts/users/generate-jwt` | 生成连接链接：`{ username, platforms?, redirect_url? }` |
| POST / DELETE | `/api/uploadposts/webhook` | 设置或删除 webhook，设置时返回签名密钥 |
| GET | `/api/uploadposts/me` | 账号信息和本月用量 |
| GET | `/api/platforms` | 平台列表、各平台限制，以及支持哪些功能（不需要鉴权） |

### Webhook

发布结束时，服务向你的 URL 发送 `POST`，请求体为 `{"event":"post.finished","data":{...帖子状态...}}`。请求头 `X-VUP-Signature: sha256=<hex>` 是用 webhook 密钥对原始请求体计算的 HMAC-SHA256，收到后请先校验签名。投递失败会重试 3 次。

### 错误码

错误响应的格式为 `{ "success": false, "error": "...", "details": [...] }`。

| 状态码 | 含义 |
| --- | --- |
| 400 | 参数错误或校验失败，`details` 里列出每个平台的问题 |
| 401 | API Key 无效 |
| 403 | 套餐不包含该平台，或 profile 数量已达上限 |
| 404 | 资源不存在，或不属于当前账号 |
| 409 | 状态不允许该操作，例如取消一个已发布的任务 |
| 413 | 文件太大 |
| 429 | 本月上传次数已用完 |
| 501 | 该平台不支持这个操作，例如 TikTok 的评论 |
| 502 | 平台接口报错，`error` 里带平台返回的原始信息 |

## 配置

配置写在 `.env` 里，所有 npm 命令都会自动读取。完整模板见 [`.env.example`](.env.example)。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | 监听地址 |
| `PUBLIC_URL` | `http://localhost:$PORT` | 服务的对外地址，用来拼接连接链接、OAuth 回调地址和媒体文件地址 |
| `JWT_SECRET` | 每次启动随机生成 | 连接链接的签名密钥，**必须设置** |
| `ENCRYPTION_KEY` | 无 | 用来加密数据库里的平台 token，**必须设置**，设置后不能更换 |
| `DATA_DIR` | `./data` | 数据库和上传文件的存放目录 |
| `PUBLISH_MODE` | `mock` | `mock`：未配置的平台用模拟驱动；`live`：只用真实驱动，生产环境请设为 `live` |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | 无 | YouTube。另有 `GOOGLE_CLIENT_AUTH=basic`，会以 HTTP Basic 方式发送 Secret |
| `TIKTOK_CLIENT_KEY` / `TIKTOK_CLIENT_SECRET` | 无 | TikTok |
| `FACEBOOK_APP_ID` / `FACEBOOK_APP_SECRET` | 无 | Facebook 主页 |
| `INSTAGRAM_APP_ID` / `INSTAGRAM_APP_SECRET` | 无 | Instagram，和 Facebook 的不是同一组 |
| `THREADS_APP_ID` / `THREADS_APP_SECRET` | 无 | Threads |
| `META_GRAPH_VERSION` | `v23.0` | Facebook 和 Instagram 使用的 Graph API 版本 |
| `METRICS_REFRESH_MINUTES` | `60` | 数据自动刷新间隔 |
| `METRICS_MAX_AGE_DAYS` | `30` | 只自动刷新这么多天内发布的帖子 |
| `MEDIA_RETENTION_HOURS` | `24` | 发布成功或取消后，上传的文件保留多久再删除 |
| `MEDIA_RETENTION_DAYS` | `7` | 发布失败或部分失败的帖子，文件保留多久（这段时间内可以重试） |
| `MAX_UPLOAD_BYTES` | 2 GiB | 单个文件的大小上限 |
| `WORKER_INTERVAL_MS` | `2000` | 队列和定时任务的检查间隔 |
| `WORKER_CONCURRENCY` | `4` | 同时发布的帖子数，一个平台卡住不会拖住整个队列 |
| `ALLOW_PRIVATE_URLS` | `false` | 仅用于开发：允许媒体和 webhook 使用内网地址 |

- 某个平台的 ID 和 Secret 都填了，它的真实驱动才会启用。
- OAuth 回调地址固定为 `${PUBLIC_URL}/oauth/<platform>/callback`，要在各平台后台登记。

## 命令行工具

| 命令 | 作用 |
| --- | --- |
| `npm run create-account -- <名称> [free\|basic\|pro\|business]` | 创建 API 账号，打印 API Key |
| `npm run doctor [-- --network]` | 检查配置，列出要登记的回调地址，检测能否访问各平台 API |
| `npm run connect -- start <平台> <profile>` / `finish '<网址>'` | 在命令行完成 OAuth 连接，适用于浏览器访问不到服务的情况 |
| `npm run smoke -- --key K --user U --platform p1,p2 [--type video\|photo\|text]` | 对运行中的服务做一次真实发布测试，没有指定媒体时自动生成 |
| `npm run engage -- --key K --request R [--comments p \| --platform p --reply ID --text T]` | 查看数据、列出评论、回复评论 |
| `npm run test-media` | 用 ffmpeg 生成测试视频（1080×1920）和图片 |

## 部署

```bash
docker build -t v-uppost .
```

```bash
docker run -d -p 3000:3000 -v vup-data:/data --env-file .env v-uppost
```

```bash
docker exec <容器> node scripts/create-account.js <名称> pro
```

上线前请确认：

- **公网 HTTPS**：`PUBLIC_URL` 必须是公网 HTTPS 地址。OAuth 回调需要它；Instagram、Threads 和 TikTok 图片帖会从这个地址下载媒体文件。
- **持久化**：`/data` 里有数据库和上传文件，要挂载持久卷并定期备份。
- **密钥**：`JWT_SECRET` 和 `ENCRYPTION_KEY` 要固定不变，并妥善保存。
- **模式**：设置 `PUBLISH_MODE=live`。
- **单实例**：目前只能跑一个实例，队列和定时任务依赖单个 SQLite 数据库。

## 安全

- **API Key**：数据库里只存哈希值。
- **平台 token**：用 AES-256-GCM 加密存储，需要设置 `ENCRYPTION_KEY`。
- **OAuth 登录**：用一次性 state 加浏览器 cookie 绑定，防止跨站伪造登录；Google 额外使用 PKCE。
- **内网访问防护**：媒体 URL 和 webhook URL 如果指向内网或本机地址，会被拒绝。
- **日志**：不记录网址里的参数，避免泄露连接链接和授权 code。
- **媒体文件**：以随机文件名对外提供，过了保留期自动删除。
- **账号隔离**：每个账号只能看到和操作自己的帖子、profile 和评论。

## 项目结构

```
src/
  server.js         启动入口
  app.js            HTTP 路由、鉴权、输入解析、配额、托管连接页
  db.js             SQLite schema、迁移和全部 SQL
  publisher.js      把一个帖子并行发到各平台，汇总状态，发 webhook
  worker.js         后台任务：发布队列、定时任务、数据刷新、文件清理
  engagement.js     已发布帖子的数据统计和评论
  oauthFlow.js      OAuth 连接流程（网页和命令行共用）
  netGuard.js       内网地址拦截
  secretBox.js      token 加密
  platforms/
    rules.js        各平台的约束（内容类型、字数、标题、图片数）
    index.js        驱动注册表
    youtube.js      YouTube Data API v3
    tiktok.js       TikTok Content Posting API
    meta.js         Facebook 主页、Instagram、Threads（Graph API）
    telegram.js、bluesky.js、mock.js
scripts/            命令行工具
test/               自动化测试
docs/               调研、平台接入、真实账号测试文档
```

**新增一个平台**：写一个驱动，在 `platforms/index.js` 里注册，再在 `rules.js` 里加上该平台的约束。驱动接口如下：

```js
{
  name, oauth: true, usesPkce,          // OAuth 型；凭据型改为 connectFields + verify()
  authorizeUrl({ redirectUri, state, codeChallenge }),
  async exchange({ code, redirectUri, codeVerifier }),   // 返回 { handle, credentials }
  async publish({ post, caption, media, options, credentials, saveCredentials, mediaUrl }),
  async metrics(ctx), async listComments(ctx), async replyComment(ctx),  // 可选
}
```

## 测试

```bash
npm test
```

测试覆盖：

- API 的各个接口
- 鉴权与账号隔离
- 定时发布、重试、webhook 签名
- OAuth 流程，包括 state、cookie 和 PKCE
- token 加密和续期（Instagram、Threads 的长期 token 每 6 小时检查一次，剩不到 30 天自动续期）
- 数据统计与评论
- 内网地址拦截、文件清理、数据库迁移

各平台驱动的测试用的是模拟的平台接口（`test/fakeFetch.js`），请求和响应按官方文档构造。每次推送代码时，GitHub Actions 会自动运行全部测试。

## 已知限制与路线图

已知限制：

- 还没有用真实账号验证 YouTube、TikTok 和 Meta 的驱动。
- 只能单实例部署；上传的文件存在本地磁盘。
- Facebook 视频上限约 1 GB；通过 URL 提供的媒体会先整个下载到内存，再上传到平台。
- TikTok 在 30 分钟内没处理完时记为失败（错误里带 publish_id），视频可能之后仍会出现在账号里。
- 每个平台请求都有超时：普通 API 60 秒，上传 2 小时，下载媒体 30 分钟。

路线图：

1. 用真实账号把各平台跑通，提交平台审核。
2. 新评论推送：有新评论时发 webhook，方便做自动回复。
3. 接入 X、LinkedIn、Pinterest、Reddit 的真实驱动。
4. 媒体存储改用 S3/R2；支持多实例部署（Postgres 或 Redis 队列）。
5. 控制台前端、JS/Python SDK、MCP Server、n8n 节点、计费。

## 文档索引

- [docs/RESEARCH.md](docs/RESEARCH.md)：Upload-Post 产品调研
- [docs/PLATFORM_SETUP.md](docs/PLATFORM_SETUP.md)：各平台开发者应用的申请、权限和审核
- [docs/REAL_TESTING.md](docs/REAL_TESTING.md)：真实账号测试手册
