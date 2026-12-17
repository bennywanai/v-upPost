# 平台接入配置指南

v-upPost 已经实现了 TikTok、YouTube、Facebook、Instagram、Threads 的真实 OAuth 发布。代码写好了，但**每个平台都需要你自己先在对方的开发者后台创建应用**，拿到 Client ID/Secret 填进环境变量。一部分权限还要通过平台审核，审核通过前只能在测试账号上使用。

## 通用前提

1. **`PUBLIC_URL` 必须是公网 HTTPS 地址**，例如 `https://api.example.com`。原因有两个：
   - OAuth 回调地址是 `${PUBLIC_URL}/oauth/<platform>/callback`，各平台都要求和后台登记的地址完全一致。
   - Instagram、Threads 和 TikTok 图片帖会由平台服务器来下载媒体文件。用户上传的文件通过 `${PUBLIC_URL}/media/<随机名>` 提供，如果直接传 URL 就用原 URL。`PUBLIC_URL` 是 localhost 时，这几个平台会直接报错。
2. **设置 `ENCRYPTION_KEY`**：一个足够长的随机字符串，用来加密数据库里的 access/refresh token。设置之后不要更换，否则已存的 token 解不开。
3. **设置固定的 `JWT_SECRET`**。
4. 正式环境建议设 `PUBLISH_MODE=live`，这样连接页不会再出现"模拟连接"按钮。

```bash
openssl rand -hex 32
```

上面的命令可以用来生成 `ENCRYPTION_KEY` 和 `JWT_SECRET`。

## YouTube

| 项目 | 值 |
| --- | --- |
| 环境变量 | `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET` |
| 回调地址 | `${PUBLIC_URL}/oauth/youtube/callback` |
| 权限范围 | `youtube.upload`、`youtube.readonly`、`youtube.force-ssl`（读取和回复评论） |

1. 在 Google Cloud Console 新建项目，启用 **YouTube Data API v3**。
2. 配置 OAuth consent screen，加入上面三个权限范围。
3. 创建 OAuth Client ID，类型选 *Web application*，填入回调地址。
4. **审核**：上传权限属于敏感权限。应用未验证时只有测试用户能授权，而且通过 API 上传的视频会被强制设为私有，要通过 Google 的 API 审计后才能公开发布。
5. **配额**：默认每天 10,000 单位。一次上传约消耗 1,600 单位，也就是每天约 6 个视频；查询数据或读取一页评论消耗 1 单位，回复一条评论消耗 50 单位。需要更多要向 Google 申请提额。

可选参数（以 `youtube_` 为前缀）：`privacy_status`（public/unlisted/private）、`tags`（逗号分隔）、`category_id`、`made_for_kids`、`publish_at`。

## TikTok

| 项目 | 值 |
| --- | --- |
| 环境变量 | `TIKTOK_CLIENT_KEY`、`TIKTOK_CLIENT_SECRET` |
| 回调地址 | `${PUBLIC_URL}/oauth/tiktok/callback` |
| 权限范围 | `user.info.basic`、`user.info.profile`、`video.publish`、`video.list`（数据统计） |

1. 在 TikTok for Developers 创建应用，添加 **Login Kit** 和 **Content Posting API**，并开启 *Direct Post*。
2. 在 Login Kit 里填写回调地址。
3. 在 URL properties 里**验证你的域名**（就是 `PUBLIC_URL` 的域名）。图片帖使用 `PULL_FROM_URL`，必须先完成这一步。
4. **审核**：审核通过前只能发 `SELF_ONLY`（仅自己可见）的帖子，而且只能用应用里登记的测试账号授权。v-upPost 会自动选择该账号允许的隐私级别：能公开就公开，否则私有。
5. 平台限制：每个创作者 24 小时内最多 5 个待处理的分享，单日发布数量也有上限。

可选参数（以 `tiktok_` 为前缀）：`privacy_level`、`disable_comment`、`disable_duet`、`disable_stitch`、`video_cover_timestamp_ms`、`auto_add_music`（图片帖）。

**评论**：TikTok 的公开 API（Login Kit 和 Content Posting）不提供读取或回复评论的接口，只有 TikTok for Business 的 Business API 有，需要单独申请，目前没有接入。**数据统计**需要 `video.list` 权限，而且只能查到有公开视频 ID 的帖子；以 SELF_ONLY 发布的帖子查不到数据。

视频按 TikTok 的分片规则上传：64 MB 以内一次传完，更大的文件按 10 MB 分片。上传后会轮询发布状态，最多等 5 分钟。超时时结果仍记为 success，`post_id` 返回 TikTok 的 `publish_id`，`url` 为空。

## Facebook 主页

| 项目 | 值 |
| --- | --- |
| 环境变量 | `FACEBOOK_APP_ID`、`FACEBOOK_APP_SECRET`，可选 `META_GRAPH_VERSION`（默认 `v23.0`） |
| 回调地址 | `${PUBLIC_URL}/oauth/facebook/callback` |
| 权限范围 | `pages_show_list`、`pages_read_engagement`、`pages_manage_posts`，以及 `pages_manage_engagement`（回复评论）、`pages_read_user_content`（读取用户评论）、`read_insights`（视频播放量） |

1. 在 Meta for Developers 创建一个 *Business* 类型的应用，添加 **Facebook Login for Business**。
2. 在 Valid OAuth Redirect URIs 里填写回调地址。
3. **审核**：要通过 App Review 拿到上面这些权限的 Advanced Access，用户才能授权。通过前只有应用的管理员、开发者和测试员可以用。
4. 用户授权时会选择要授权的主页。默认发到第一个主页，可以用 `facebook_page_id` 指定别的主页。主页 token 不会过期。

## Instagram（使用 Instagram 登录）

| 项目 | 值 |
| --- | --- |
| 环境变量 | `INSTAGRAM_APP_ID`、`INSTAGRAM_APP_SECRET`（在 Meta 应用的 Instagram 产品页里，和 Facebook App ID 不是同一个） |
| 回调地址 | `${PUBLIC_URL}/oauth/instagram/callback` |
| 权限范围 | `instagram_business_basic`、`instagram_business_content_publish`、`instagram_business_manage_comments`（评论）、`instagram_business_manage_insights`（数据统计） |

1. 在 Meta 应用里添加 **Instagram → API setup with Instagram login**，填写回调地址。
2. 只支持**专业账号**（商家或创作者账号），不需要绑定 Facebook 主页。
3. **审核**：上线需要通过 App Review。
4. 图片只支持 JPEG；视频要求 MP4 或 MOV（H.264/AAC）。平台会从 URL 拉取媒体，所以必须配置公网可访问的 `PUBLIC_URL`。
5. 每个账号 24 小时内最多通过 API 发 100 条。
6. token 有效期 60 天，剩余不足 7 天时 v-upPost 会在发布前自动续期。账号超过 60 天没有发布的话，需要重新连接。

可选参数（以 `instagram_` 为前缀）：`share_to_feed`（Reels，默认 true）、`media_type=STORIES`、`cover_url`、`thumb_offset`。视频默认按 Reels 发布。

## Threads

| 项目 | 值 |
| --- | --- |
| 环境变量 | `THREADS_APP_ID`、`THREADS_APP_SECRET` |
| 回调地址 | `${PUBLIC_URL}/oauth/threads/callback` |
| 权限范围 | `threads_basic`、`threads_content_publish`、`threads_manage_insights`（数据统计）、`threads_read_replies`、`threads_manage_replies`（评论） |

1. 在 Meta 开发者后台创建应用，用例选 **Access the Threads API**，填写回调地址。
2. **审核**：通过前只有添加到应用里的测试用户可以用。
3. token 的处理方式和 Instagram 一样：有效期 60 天，自动续期。

可选参数：`threads_reply_control`（everyone/accounts_you_follow/mentioned_only）。

## 权限变化后要重新连接

数据统计和评论用到的权限是在授权时申请的。**在加入这些权限之前就连接好的账号，需要在连接页点 "Reconnect" 重新授权一次**，否则查询数据或评论时平台会返回权限不足。在后台为应用申请审核时，也要把上面列出的所有权限都加进去。

## 自测步骤

1. 用 `npm run create-account` 创建账号，再调用 `POST /api/uploadposts/users` 创建 profile。
2. 调用 `POST /api/uploadposts/users/generate-jwt` 拿到 `access_url`，在浏览器里打开，点击 "Connect with YouTube" 等按钮完成授权。
3. 调用 `POST /api/upload`，并带上 `async_upload=true`。TikTok、Instagram 和 Threads 需要等平台处理，同步调用可能要等几分钟，建议一律用异步加 webhook。
4. 用 `GET /api/uploadposts/status?request_id=...` 查看各平台的结果。

## 已知限制

- 通过 URL 提供的媒体会先整个下载到内存，再上传到 YouTube、TikTok 或 Facebook。大文件建议直接上传文件，文件会从磁盘流式读取。
- Facebook 视频走的是一次性上传接口，大小上限约 1 GB。更大的文件需要改用分片的 resumable 上传，目前还没有实现。
- Facebook 的播放量来自视频的 `video_insights`；文字和图片帖没有播放量，只有点赞、评论和分享数。
- Instagram 刚发布或很旧的帖子，insights 可能拿不到，这时 `views`、`reach` 等为 `null`，点赞和评论数仍然正常返回。
