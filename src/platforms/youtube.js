import { mediaBlob } from './media.js';
import { form, requestJson, truthy, num, UPLOAD_TIMEOUT_MS } from './http.js';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/youtube/v3';
const UPLOAD = 'https://www.googleapis.com/upload/youtube/v3/videos';
// force-ssl covers reading statistics and comments and replying to comments.
const SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
  'https://www.googleapis.com/auth/youtube.force-ssl',
];

/**
 * YouTube Data API v3 with Google OAuth (offline access + PKCE).
 * Upload uses the resumable protocol in one PUT; the file is streamed from disk.
 *
 * Options (youtube_<name>): privacy_status (public|unlisted|private, default public),
 * tags (comma list), category_id (default 22), made_for_kids, publish_at (ISO, needs privacy private).
 */
export function youtubeDriver({ clientId, clientSecret, clientAuth = 'body', fetch: fetchImpl = fetch }) {
  /** POST to Google's token endpoint with client_secret_post or client_secret_basic. */
  function tokenRequest(params, label) {
    const headers = {};
    const body = { client_id: clientId, ...params };
    if (clientAuth === 'basic') {
      if (clientSecret) {
        const enc = (s) => encodeURIComponent(s);
        headers.authorization = `Basic ${Buffer.from(`${enc(clientId)}:${enc(clientSecret)}`).toString('base64')}`;
      }
    } else {
      body.client_secret = clientSecret;
    }
    return requestJson(fetchImpl, TOKEN_URL, { method: 'POST', headers, body: form(body) }, label);
  }

  async function refresh(credentials, saveCredentials) {
    if (credentials.expires_at - 60_000 > Date.now()) return credentials.access_token;
    const { data } = await tokenRequest(
      { refresh_token: credentials.refresh_token, grant_type: 'refresh_token' },
      'google token refresh (reconnect the account if this persists)',
    );
    const next = {
      ...credentials,
      access_token: data.access_token,
      expires_at: Date.now() + data.expires_in * 1000,
      ...(data.refresh_token ? { refresh_token: data.refresh_token } : {}),
    };
    await saveCredentials(next);
    return next.access_token;
  }

  const authedGet = async (url, token, label) =>
    (await requestJson(fetchImpl, url, { headers: { authorization: `Bearer ${token}` } }, label)).data;
  const comment = (c, replyCount) => ({
    id: c.id,
    text: c.snippet.textDisplay ?? c.snippet.textOriginal,
    author: c.snippet.authorDisplayName,
    author_id: c.snippet.authorChannelId?.value ?? null,
    created_at: c.snippet.publishedAt,
    like_count: num(c.snippet.likeCount),
    ...(replyCount !== undefined ? { reply_count: replyCount } : {}),
  });

  return {
    name: 'youtube',
    oauth: true,
    usesPkce: true,
    connectFields: [],

    authorizeUrl({ redirectUri, state, codeChallenge }) {
      const q = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: SCOPES.join(' '),
        access_type: 'offline',
        prompt: 'consent',
        include_granted_scopes: 'true',
        state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      });
      return `${AUTH_URL}?${q}`;
    },

    async exchange({ code, redirectUri, codeVerifier }) {
      const { data: tok } = await tokenRequest(
        { code, redirect_uri: redirectUri, grant_type: 'authorization_code', code_verifier: codeVerifier },
        'google token',
      );
      if (!tok.refresh_token) throw new Error('Google returned no refresh token; please connect again');
      const { data: ch } = await requestJson(
        fetchImpl,
        `${API}/channels?part=snippet&mine=true`,
        { headers: { authorization: `Bearer ${tok.access_token}` } },
        'youtube channels',
      );
      const channel = ch.items?.[0];
      if (!channel) throw new Error('this Google account has no YouTube channel');
      return {
        handle: channel.snippet.customUrl ?? channel.snippet.title,
        credentials: {
          access_token: tok.access_token,
          refresh_token: tok.refresh_token,
          expires_at: Date.now() + tok.expires_in * 1000,
          channel_id: channel.id,
        },
      };
    },

    async metrics({ platformPostId, credentials, saveCredentials }) {
      const token = await refresh(credentials, saveCredentials);
      const data = await authedGet(`${API}/videos?part=statistics&id=${encodeURIComponent(platformPostId)}`, token, 'youtube statistics');
      const s = data.items?.[0]?.statistics;
      if (!s) throw new Error('video not found (deleted, or not visible to this account)');
      return { views: num(s.viewCount), likes: num(s.likeCount), comments: num(s.commentCount), shares: null, saves: num(s.favoriteCount), reach: null, raw: s };
    },

    async listComments({ platformPostId, cursor, limit = 20, credentials, saveCredentials }) {
      const token = await refresh(credentials, saveCredentials);
      const q = new URLSearchParams({
        part: 'snippet,replies',
        videoId: platformPostId,
        maxResults: String(Math.min(limit, 100)),
        order: 'time',
        textFormat: 'plainText',
        ...(cursor ? { pageToken: cursor } : {}),
      });
      const data = await authedGet(`${API}/commentThreads?${q}`, token, 'youtube comments');
      return {
        comments: (data.items ?? []).map((t) => ({
          ...comment(t.snippet.topLevelComment, num(t.snippet.totalReplyCount) ?? 0),
          replies: (t.replies?.comments ?? []).map((r) => comment(r)),
        })),
        next_cursor: data.nextPageToken ?? null,
      };
    },

    async replyComment({ commentId, text, credentials, saveCredentials }) {
      const token = await refresh(credentials, saveCredentials);
      const { data } = await requestJson(
        fetchImpl,
        `${API}/comments?part=snippet`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ snippet: { parentId: commentId, textOriginal: text } }),
        },
        'youtube reply',
      );
      return { id: data.id };
    },

    async publish({ post, media, options, credentials, saveCredentials }) {
      const token = await refresh(credentials, saveCredentials);
      const blob = await mediaBlob(media[0], fetchImpl);
      const tags = options.tags ? String(options.tags).split(',').map((t) => t.trim()).filter(Boolean) : undefined;
      const metadata = {
        snippet: {
          title: post.title,
          description: post.description ?? '',
          categoryId: String(options.category_id ?? '22'),
          ...(tags ? { tags } : {}),
        },
        status: {
          privacyStatus: options.privacy_status ?? (options.publish_at ? 'private' : 'public'),
          selfDeclaredMadeForKids: truthy(options.made_for_kids),
          ...(options.publish_at ? { publishAt: new Date(options.publish_at).toISOString() } : {}),
        },
      };
      const mime = blob.type || 'video/*';
      const { res } = await requestJson(
        fetchImpl,
        `${UPLOAD}?uploadType=resumable&part=snippet,status`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json; charset=UTF-8',
            'x-upload-content-type': mime,
            'x-upload-content-length': String(blob.size),
          },
          body: JSON.stringify(metadata),
        },
        'youtube upload init',
      );
      const location = res.headers.get('location');
      if (!location) throw new Error('youtube upload init: no upload URL returned');
      const { data: video } = await requestJson(
        fetchImpl,
        location,
        { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': mime }, body: blob, timeoutMs: UPLOAD_TIMEOUT_MS },
        'youtube upload',
      );
      return { platformPostId: video.id, url: `https://www.youtube.com/watch?v=${video.id}` };
    },
  };
}
