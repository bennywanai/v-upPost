# 真实账号测试手册

代码和工具都已准备好。下面每一步都标明了是谁来做：**你**指只有账号持有人能做的事，**命令**指可以直接复制运行的命令。

## 0. 先选在哪里测

| | 在 Claude 云端会话里测 | 在你自己的电脑或服务器上测 |
| --- | --- | --- |
| YouTube | ✅ 能访问 Google API；登录后要把跳转后的网址贴回来 | ✅ |
| TikTok、Facebook、Instagram、Threads | ❌ 这个环境的网络不能访问 TikTok 和 Meta 的域名，也没有公网入口 | ✅ Instagram、Threads 和 TikTok 图片帖还需要一个公网 HTTPS 地址（见第 4 步） |

## 1. 准备配置（两种方式都要做）

```bash
cp .env.example .env
```

```bash
openssl rand -hex 32
```

运行两次上面的命令，把结果分别填进 `.env` 的 `JWT_SECRET` 和 `ENCRYPTION_KEY`。然后把各平台的 ID 和 Secret 填进去，申请方法见 [PLATFORM_SETUP.md](PLATFORM_SETUP.md)。

```bash
npm run doctor -- --network
```

这条命令会列出哪些平台已经配置、每个平台要在后台登记的回调地址，以及当前机器能否访问各平台的 API。

## 2. 创建账号和 profile

```bash
npm run create-account -- tester pro
```

记下打印出来的 API Key，然后启动服务：

```bash
npm start
```

另开一个终端，创建 profile：

```bash
curl -X POST localhost:3000/api/uploadposts/users -H "Authorization: Apikey <KEY>" -H 'content-type: application/json' -d '{"username":"acme"}'
```

## 3. 连接账号

### 方式 A：浏览器能直接打开服务（本机、服务器、隧道）

```bash
curl -X POST localhost:3000/api/uploadposts/users/generate-jwt -H "Authorization: Apikey <KEY>" -H 'content-type: application/json' -d '{"username":"acme"}'
```

**你**在浏览器打开返回的 `access_url`，点击 "Connect with YouTube"（或其他平台），完成授权。

### 方式 B：浏览器打不开服务（Claude 云端会话）

```bash
npm run connect -- start youtube acme
```

**你**打开打印出来的 Google 登录链接并授权。授权后浏览器会跳到 `http://localhost:3000/oauth/youtube/callback?...`，这个页面打不开是正常的。复制地址栏里的完整网址，然后运行：

```bash
npm run connect -- finish '<粘贴的完整网址>'
```

网址里的 code 只能用一次，几分钟内就会过期，而且没有 Client Secret 也换不到 token。

在云端会话里，Client Secret 不要贴进聊天：在 `.env` 里设 `GOOGLE_CLIENT_AUTH=basic`，`GOOGLE_CLIENT_SECRET` 留空，Secret 通过 Claude 弹出的安全表单保存，由出站代理以 HTTP Basic 方式加到发往 `oauth2.googleapis.com` 的请求上。

## 4. 公网 HTTPS（只有 Instagram、Threads 和 TikTok 图片帖需要）

这几个平台会自己从网址下载媒体，所以服务必须能从公网访问。在本机可以用 Cloudflare Tunnel 之类的工具：

```bash
cloudflared tunnel --url http://localhost:3000
```

1. 把 `.env` 里的 `PUBLIC_URL` 改成隧道给出的 `https://xxx.trycloudflare.com`，然后重启服务。
2. 在各平台后台把回调地址改成 `https://xxx.trycloudflare.com/oauth/<platform>/callback`。
3. TikTok 还要在 URL properties 里验证这个域名。临时隧道的域名每次都会变，长期测试建议用固定域名。

## 5. 发布测试

```bash
npm run smoke -- --key <KEY> --user acme --platform youtube
```

- 不指定媒体时，会用 ffmpeg 生成一个 6 秒的 1080×1920 测试视频，YouTube Shorts、TikTok 和 Reels 都能用。也可以用 `--video 文件` 指定。
- 图片帖加 `--type photo`，会生成两张 JPEG，可用 `--photo a.jpg --photo b.jpg` 指定。纯文字加 `--type text`。
- 平台专属参数用 `--option youtube_privacy_status=private` 这样的形式传。
- 发布是异步的，命令会每 3 秒查一次状态，最多等 15 分钟，最后打印每个平台的结果和链接。全部成功时退出码为 0。

建议按以下顺序测：

| 平台 | 命令参数 | 预期结果 |
| --- | --- | --- |
| YouTube | `--platform youtube --option youtube_privacy_status=private` | 频道里出现一个私有视频。应用未通过审核时，视频本来就会被强制设为私有 |
| TikTok | `--platform tiktok` | 应用未通过审核时会以 SELF_ONLY 发布，结果里 `url` 为空是正常的。到 TikTok App 的个人主页查看 |
| Facebook | `--platform facebook --type text`，然后试 `--type photo` | 主页上出现帖子 |
| Instagram | `--platform instagram --type photo`，然后试默认的视频（Reels） | 需要第 4 步的公网地址 |
| Threads | `--platform threads --type text` | 需要第 4 步的公网地址（文字帖除外） |

## 6. 数据统计和评论

smoke 输出里有 `request_id`。发布成功后，过几分钟（等平台的数据开始累积），运行：

```bash
npm run engage -- --key <KEY> --request <request_id>
```

这条命令会立即从各平台拉取数据，并打印播放、点赞、评论、分享数。服务本身也会每小时自动刷新一次。

列出评论（先用别的账号在视频下留一条评论）：

```bash
npm run engage -- --key <KEY> --request <request_id> --comments youtube
```

回复其中一条：

```bash
npm run engage -- --key <KEY> --request <request_id> --platform youtube --reply <评论ID> --text "谢谢观看！"
```

| 平台 | 数据统计 | 读取 / 回复评论 |
| --- | --- | --- |
| YouTube | ✅ 私有视频也能查 | ✅ 视频要允许评论。私有视频别人看不到也就没法评论，测试评论时请用 `--option youtube_privacy_status=unlisted` 发布，再用另一个账号打开链接留言 |
| TikTok | ✅ 只有公开视频才有数据 | ❌ 公开 API 不支持 |
| Instagram、Facebook、Threads | ✅ | ✅ |

## 7. 出问题时

- 先看 smoke 打印的错误，再看服务日志。日志里已经去掉了网址参数，不会记录 token 和授权 code。
- `redirect_uri_mismatch`：后台登记的回调地址和 `PUBLIC_URL` 拼出来的地址不完全一致，包括端口和 http/https。
- `access_denied` 或 `unauthorized`：授权的账号没有加到应用的测试用户里。
- Instagram 报 `media processing error`：通常是媒体格式问题（图片必须是 JPEG），或者平台下载不到 `PUBLIC_URL`。
- 修正后可以用 `POST /api/uploadposts/retry/<request_id>` 只重试失败的平台。
- 查数据或评论时报权限不足（`insufficient permissions`、`#10`、`#200` 等）：账号是在加入新权限之前连接的，到连接页点 Reconnect 重新授权。
