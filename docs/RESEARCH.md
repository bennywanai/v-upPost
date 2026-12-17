# Upload-Post 调研笔记

> 调研日期：2026-12-17。数据来自官方文档/定价页的搜索摘要与第三方对比文章；本次环境无法直连 upload-post.com，部分细节（如精确价格、响应字段）请以官网为准。

## 1. 产品定位

Upload-Post 是一个 **"统一社交媒体发布 API"**：开发者 / 自动化工具（n8n、Make、Zapier、AI Agent）只需调用一次 API，就能把视频、图片、文字同时发布到多个社交平台，无需各自去申请 TikTok、Meta、Google 等平台的开发者应用、做审核、处理 OAuth 与各平台上传协议。

最初只支持 TikTok，现已扩展到 20+ 平台。

## 2. 支持平台

TikTok、Instagram、YouTube、LinkedIn、Facebook、X (Twitter)、Threads、Pinterest、Reddit、Bluesky、Discord、Telegram、Google Business Profile、Mastodon、WordPress 等。

各平台限制由上游决定，例如：
- TikTok：24 小时内最多 5 个 pending share；免费版不含 TikTok。
- YouTube / Reddit：`title` 必填。
- Instagram / Threads：支持图片+视频混合轮播。

## 3. 核心概念

| 概念 | 说明 |
| --- | --- |
| API Key | 请求头 `Authorization: Apikey <KEY>` |
| Profile（user） | 一个"发布身份"，下面挂多个已连接的社交账号。所有上传接口用 `user` 参数指定 profile |
| 连接链接（JWT） | `POST /api/uploadposts/users/generate-jwt` 生成一个带 JWT 的托管页面链接，终端用户在该页面上自行 OAuth 连接社交账号 → 天然支持白标 / SaaS 多租户 |
| request_id / job_id | 异步上传与定时任务的追踪 ID |

## 4. 主要接口（基础 URL `https://api.upload-post.com/api`）

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| POST | `/upload` | 上传视频（文件或 URL），`platform[]` 多选 |
| POST | `/upload_photos` | 上传图片 / 轮播，`photos[]` |
| POST | `/upload_text` | 纯文本帖子 |
| GET | `/uploadposts/status?request_id=` | 查询异步上传或定时任务状态（也接受 `job_id`） |
| GET | `/uploadposts/history` | 上传历史 |
| GET/DELETE | `/uploadposts/schedule` | 定时任务列表 / 取消 |
| POST/GET/DELETE | `/uploadposts/users` | Profile 管理 |
| POST | `/uploadposts/users/generate-jwt` | 生成账号连接链接 |

常用参数：`user`、`platform[]`、`title`、`description`、`video` / `photos[]`、`scheduled_date`（ISO-8601）、`async_upload`、各平台专属参数（如 `tiktok_privacy_level`、`youtube_category_id` 等）。

## 5. 商业模式

- 免费：每月 10 次上传、2 个 profile、完整 API（不含 TikTok），无需信用卡。
- 付费：约 $24 / $50 / $147 / $438 每月（第三方数据），年付更便宜；按套餐收费，不按用户/频道/帖子计费。
- 附加：X 外链附加包（约 $19/月，来自竞品披露）。
- 所有套餐包含：REST API、Python/JS SDK、n8n/Make 集成、开源 MCP Server、定时与队列、数据分析。
- 白标方案面向 SaaS。

## 6. 竞品

Ayrshare、Blotato、Zernio、bundle.social、Post for Me、Postiz（开源）。差异点主要在价格模型（按 profile vs 按套餐）、平台覆盖、白标能力。

## 7. 对 v-upPost 的启示（MVP 范围）

1. **API 兼容**：路径与参数尽量对齐 Upload-Post，降低用户迁移成本（n8n/Make 工作流只需换 base URL 和 key）。
2. **适配器架构**：每个平台一个 adapter（校验 + 发布），新增平台不影响核心。
3. **任务模型**：一次请求 → 一个 post → N 个平台结果，统一走队列；同步模式只是"等待队列跑完"。
4. **定时发布**：`scheduled_date` 写库，后台 worker 到点执行。
5. **托管连接页 + JWT**：多租户 / 白标的基础。
6. **Webhook**：发布完成后回调，取代轮询。
7. **配额**：按套餐限制月上传次数与 profile 数。

后续路线：真实 OAuth 适配器（TikTok/YouTube/Meta 需各自过审）、对象存储（S3/R2）、分析数据拉取、SDK、MCP Server、计费。

## 来源

- [Upload-Post API 文档](https://docs.upload-post.com/)
- [Upload Video](https://docs.upload-post.com/api/upload-video)
- [Upload Photos](https://docs.upload-post.com/api/upload-photo)
- [Pricing & Limits](https://docs.upload-post.com/resources/pricing-and-limits)
- [Upload-Post pricing](https://www.upload-post.com/pricing/)
- [Whitelabel](https://www.upload-post.com/whitelabel)
- [apis.io Users API](https://apis.io/apis/upload-post/upload-post-users-api/)
- [Blotato: Upload-Post pricing](https://www.blotato.com/blog/upload-post-pricing)
- [Ayrshare 对比](https://www.ayrshare.com/compare/upload-post-api-alternative/)
