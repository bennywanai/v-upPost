import { mediaBlob } from './media.js';
import { form, requestJson, truthy, poll, defaultSleep, num, timeout, UPLOAD_TIMEOUT_MS } from './http.js';

const AUTH_URL = 'https://www.tiktok.com/v2/auth/authorize/';
const API = 'https://open.tiktokapis.com/v2';
// video.list is needed for statistics. TikTok's public API has no comment endpoints.
const SCOPES = ['user.info.basic', 'user.info.profile', 'video.publish', 'video.list'];
const MB = 1024 * 1024;

/**
 * TikTok Content Posting API, Direct Post. Videos are pushed with FILE_UPLOAD in
 * chunks; photo posts use PULL_FROM_URL, so the media host (PUBLIC_URL) must be a
 * domain verified in the TikTok developer portal.
 *
 * Until the app passes TikTok's audit, posts can only be SELF_ONLY (private).
 * Options (tiktok_<name>): privacy_level, disable_comment, disable_duet,
 * disable_stitch, video_cover_timestamp_ms, auto_add_music (photos).
 */
export function tiktokDriver({
  clientKey,
  clientSecret,
  fetch: fetchImpl = fetch,
  sleep = defaultSleep,
  pollIntervalMs = 5000,
  pollTimeoutMs = 30 * 60_000,
}) {
  async function call(path, token, body) {
    const res = await fetchImpl(`${API}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=UTF-8' },
      body: JSON.stringify(body ?? {}),
      signal: timeout(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || (data.error && data.error.code !== 'ok')) {
      throw new Error(`tiktok ${path}: ${data.error?.message || data.error?.code || `HTTP ${res.status}`}`);
    }
    return data.data ?? {};
  }

  async function token(grant) {
    const { data } = await requestJson(
      fetchImpl,
      `${API}/oauth/token/`,
      { method: 'POST', body: form({ client_key: clientKey, client_secret: clientSecret, ...grant }) },
      'tiktok token',
    );
    if (!data.access_token) throw new Error(`tiktok token: ${data.error_description ?? data.error ?? 'no access token'}`);
    return {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: Date.now() + data.expires_in * 1000,
      open_id: data.open_id,
    };
  }

  async function fresh(credentials, saveCredentials) {
    if (credentials.expires_at - 60_000 > Date.now()) return credentials.access_token;
    const next = { ...credentials, ...(await token({ grant_type: 'refresh_token', refresh_token: credentials.refresh_token })) };
    await saveCredentials(next);
    return next.access_token;
  }

  /** TikTok requires chunks of 5–64 MB; the last chunk absorbs the remainder (up to 128 MB). */
  function chunking(size) {
    if (size <= 64 * MB) return { chunkSize: size, count: 1 };
    const chunkSize = 10 * MB;
    return { chunkSize, count: Math.floor(size / chunkSize) };
  }

  return {
    name: 'tiktok',
    oauth: true,
    usesPkce: false,
    connectFields: [],

    authorizeUrl({ redirectUri, state }) {
      const q = new URLSearchParams({
        client_key: clientKey,
        response_type: 'code',
        scope: SCOPES.join(','),
        redirect_uri: redirectUri,
        state,
      });
      return `${AUTH_URL}?${q}`;
    },

    async exchange({ code, redirectUri }) {
      const creds = await token({ code, grant_type: 'authorization_code', redirect_uri: redirectUri });
      const { data } = await requestJson(
        fetchImpl,
        `${API}/user/info/?fields=open_id,display_name,username`,
        { headers: { authorization: `Bearer ${creds.access_token}` } },
        'tiktok user info',
      );
      const user = data.data?.user ?? {};
      return {
        handle: user.username ? `@${user.username}` : user.display_name ?? creds.open_id,
        credentials: { ...creds, username: user.username ?? null },
      };
    },

    async metrics({ platformPostId, credentials, saveCredentials }) {
      if (!/^\d+$/.test(String(platformPostId))) {
        throw new Error('TikTok gave no public video id for this post (e.g. a SELF_ONLY post), so statistics are unavailable');
      }
      const accessToken = await fresh(credentials, saveCredentials);
      const data = await call('/video/query/?fields=id,view_count,like_count,comment_count,share_count,share_url', accessToken, {
        filters: { video_ids: [String(platformPostId)] },
      });
      const v = data.videos?.[0];
      if (!v) throw new Error('video not found (deleted, private, or the account lacks the video.list scope)');
      return { views: num(v.view_count), likes: num(v.like_count), comments: num(v.comment_count), shares: num(v.share_count), saves: null, reach: null, raw: v };
    },

    async publish({ post, caption, media, options, credentials, saveCredentials, mediaUrl }) {
      const accessToken = await fresh(credentials, saveCredentials);
      const creator = await call('/post/publish/creator_info/query/', accessToken);
      const allowed = creator.privacy_level_options ?? [];
      const privacy =
        options.privacy_level ?? (allowed.includes('PUBLIC_TO_EVERYONE') ? 'PUBLIC_TO_EVERYONE' : allowed[0]);
      if (!allowed.includes(privacy)) {
        throw new Error(`privacy_level "${privacy}" not allowed for this account (allowed: ${allowed.join(', ')})`);
      }
      const common = {
        privacy_level: privacy,
        disable_comment: truthy(options.disable_comment) || !!creator.comment_disabled,
      };

      let publishId;
      if (post.type === 'video') {
        const blob = await mediaBlob(media[0], fetchImpl);
        const { chunkSize, count } = chunking(blob.size);
        const init = await call('/post/publish/video/init/', accessToken, {
          post_info: {
            ...common,
            title: caption,
            disable_duet: truthy(options.disable_duet) || !!creator.duet_disabled,
            disable_stitch: truthy(options.disable_stitch) || !!creator.stitch_disabled,
            ...(options.video_cover_timestamp_ms ? { video_cover_timestamp_ms: Number(options.video_cover_timestamp_ms) } : {}),
          },
          source_info: { source: 'FILE_UPLOAD', video_size: blob.size, chunk_size: chunkSize, total_chunk_count: count },
        });
        publishId = init.publish_id;
        for (let i = 0; i < count; i++) {
          const start = i * chunkSize;
          const end = i === count - 1 ? blob.size : start + chunkSize;
          const res = await fetchImpl(init.upload_url, {
            method: 'PUT',
            headers: {
              'content-type': blob.type || 'video/mp4',
              'content-range': `bytes ${start}-${end - 1}/${blob.size}`,
            },
            body: blob.slice(start, end),
            signal: timeout(UPLOAD_TIMEOUT_MS),
          });
          if (!res.ok) throw new Error(`tiktok chunk ${i + 1}/${count}: HTTP ${res.status}`);
        }
      } else {
        const init = await call('/post/publish/content/init/', accessToken, {
          post_info: {
            ...common,
            title: (post.title ?? '').slice(0, 90),
            description: caption,
            auto_add_music: truthy(options.auto_add_music),
          },
          source_info: { source: 'PULL_FROM_URL', photo_cover_index: 0, photo_images: media.map(mediaUrl) },
          post_mode: 'DIRECT_POST',
          media_type: 'PHOTO',
        });
        publishId = init.publish_id;
      }

      const final = await poll(
        async () => {
          const s = await call('/post/publish/status/fetch/', accessToken, { publish_id: publishId });
          if (s.status === 'FAILED') throw new Error(`tiktok publish failed: ${s.fail_reason ?? 'unknown reason'}`);
          if (s.status === 'PUBLISH_COMPLETE') return s;
          return undefined;
        },
        { intervalMs: pollIntervalMs, timeoutMs: pollTimeoutMs, sleep },
      );
      if (!final) {
        // Not a success: it may still fail. Reported as failed with the publish_id, so
        // nobody is told it is live; check the TikTok app before retrying (duplicate risk).
        throw new Error(
          `TikTok was still processing after ${Math.round(pollTimeoutMs / 60_000)} min (publish_id ${publishId}); check the TikTok app before retrying`,
        );
      }
      // TikTok's field name really is misspelled ("publicaly"). Private (SELF_ONLY) posts have none.
      const postId = final.publicaly_available_post_id?.[0];
      if (!postId) return { platformPostId: publishId, url: null };
      const kind = post.type === 'video' ? 'video' : 'photo';
      return {
        platformPostId: String(postId),
        url: credentials.username ? `https://www.tiktok.com/@${credentials.username}/${kind}/${postId}` : null,
      };
    },
  };
}
