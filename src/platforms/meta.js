import { mediaBlob } from './media.js';
import { form, requestJson, truthy, poll, defaultSleep } from './http.js';

const DAY = 86_400_000;

/**
 * Instagram (Instagram API with Instagram Login) and Threads share the same
 * "create container -> wait until FINISHED -> publish" model and the same
 * 60-day long-lived token that can be refreshed once it is a day old.
 * Media must be at a public URL that Meta's servers can fetch.
 */
function containerPlatform({
  name,
  authUrl,
  scopes,
  shortTokenUrl,
  longTokenUrl,
  refreshUrl,
  exchangeGrant,
  refreshGrant,
  graph,
  meFields,
  createPath,
  publishPath,
  statusField,
  buildContainers,
  appId,
  appSecret,
  fetchImpl,
  sleep,
  pollIntervalMs,
  pollTimeoutMs,
}) {
  const get = async (url, label) => (await requestJson(fetchImpl, url, {}, label)).data;
  const post = async (url, body, label) => (await requestJson(fetchImpl, url, { method: 'POST', body: form(body) }, label)).data;

  async function fresh(credentials, saveCredentials) {
    const msLeft = credentials.expires_at - Date.now();
    const age = Date.now() - (credentials.obtained_at ?? 0);
    if (msLeft > 7 * DAY || age < DAY) {
      if (msLeft <= 0) throw new Error(`${name} token expired; reconnect the account`);
      return credentials.access_token;
    }
    const data = await get(
      `${refreshUrl}?${new URLSearchParams({ grant_type: refreshGrant, access_token: credentials.access_token })}`,
      `${name} token refresh`,
    );
    const next = {
      ...credentials,
      access_token: data.access_token,
      expires_at: Date.now() + data.expires_in * 1000,
      obtained_at: Date.now(),
    };
    await saveCredentials(next);
    return next.access_token;
  }

  async function waitReady(id, token) {
    const out = await poll(
      async () => {
        const s = await get(`${graph}/${id}?${new URLSearchParams({ fields: `${statusField},id`, access_token: token })}`, `${name} container status`);
        const status = s[statusField];
        if (status === 'FINISHED' || status === 'PUBLISHED') return true;
        if (status === 'ERROR' || status === 'EXPIRED') throw new Error(`${name} media processing ${status.toLowerCase()}${s.error_message ? `: ${s.error_message}` : ''}`);
        return undefined;
      },
      { intervalMs: pollIntervalMs, timeoutMs: pollTimeoutMs, sleep },
    );
    if (!out) throw new Error(`${name} media was still processing after ${pollTimeoutMs / 1000}s`);
  }

  return {
    name,
    oauth: true,
    usesPkce: false,
    connectFields: [],

    authorizeUrl({ redirectUri, state }) {
      const q = new URLSearchParams({ client_id: appId, redirect_uri: redirectUri, response_type: 'code', scope: scopes.join(','), state });
      return `${authUrl}?${q}`;
    },

    async exchange({ code, redirectUri }) {
      const short = await post(
        shortTokenUrl,
        { client_id: appId, client_secret: appSecret, grant_type: 'authorization_code', redirect_uri: redirectUri, code },
        `${name} token`,
      );
      const shortToken = short.access_token ?? short.data?.[0]?.access_token;
      const long = await get(
        `${longTokenUrl}?${new URLSearchParams({ grant_type: exchangeGrant, client_secret: appSecret, access_token: shortToken })}`,
        `${name} long-lived token`,
      );
      const me = await get(`${graph}/me?${new URLSearchParams({ fields: meFields, access_token: long.access_token })}`, `${name} profile`);
      return {
        handle: `@${me.username}`,
        credentials: {
          access_token: long.access_token,
          expires_at: Date.now() + long.expires_in * 1000,
          obtained_at: Date.now(),
          user_id: String(me.user_id ?? me.id),
          username: me.username,
        },
      };
    },

    async publish({ post: p, caption, media, options, credentials, saveCredentials, mediaUrl }) {
      const token = await fresh(credentials, saveCredentials);
      const uid = credentials.user_id;
      const create = (params) => post(`${graph}/${uid}/${createPath}`, { ...params, access_token: token }, `${name} create container`);

      const { children, main } = buildContainers({ post: p, caption, media, options, mediaUrl });
      const childIds = [];
      for (const c of children) {
        const { id } = await create(c);
        childIds.push(id);
      }
      for (const id of childIds) await waitReady(id, token);
      const container = await create(childIds.length ? { ...main, children: childIds.join(',') } : main);
      await waitReady(container.id, token);

      const published = await post(`${graph}/${uid}/${publishPath}`, { creation_id: container.id, access_token: token }, `${name} publish`);
      let url = null;
      try {
        url = (await get(`${graph}/${published.id}?${new URLSearchParams({ fields: 'permalink', access_token: token })}`, `${name} permalink`)).permalink ?? null;
      } catch {
        /* the post exists; a missing permalink is not a failure */
      }
      return { platformPostId: String(published.id), url };
    },
  };
}

export function instagramDriver({ appId, appSecret, graphVersion = 'v23.0', fetch: fetchImpl = fetch, sleep = defaultSleep, pollIntervalMs = 5000, pollTimeoutMs = 5 * 60_000 }) {
  return containerPlatform({
    name: 'instagram',
    authUrl: 'https://www.instagram.com/oauth/authorize',
    scopes: ['instagram_business_basic', 'instagram_business_content_publish'],
    shortTokenUrl: 'https://api.instagram.com/oauth/access_token',
    longTokenUrl: 'https://graph.instagram.com/access_token',
    refreshUrl: 'https://graph.instagram.com/refresh_access_token',
    exchangeGrant: 'ig_exchange_token',
    refreshGrant: 'ig_refresh_token',
    graph: `https://graph.instagram.com/${graphVersion}`,
    meFields: 'user_id,username',
    createPath: 'media',
    publishPath: 'media_publish',
    statusField: 'status_code',
    // Options (instagram_<name>): share_to_feed (reels, default true), media_type=STORIES, cover_url, thumb_offset.
    buildContainers({ post, caption, media, options, mediaUrl }) {
      if (options.media_type === 'STORIES') {
        const m = media[0];
        return { children: [], main: { media_type: 'STORIES', [m.kind === 'video' ? 'video_url' : 'image_url']: mediaUrl(m) } };
      }
      if (post.type === 'video') {
        return {
          children: [],
          main: {
            media_type: 'REELS',
            video_url: mediaUrl(media[0]),
            caption,
            share_to_feed: options.share_to_feed === undefined ? 'true' : String(truthy(options.share_to_feed)),
            cover_url: options.cover_url,
            thumb_offset: options.thumb_offset,
          },
        };
      }
      if (media.length === 1) return { children: [], main: { image_url: mediaUrl(media[0]), caption } };
      return {
        children: media.map((m) =>
          m.kind === 'video'
            ? { media_type: 'VIDEO', video_url: mediaUrl(m), is_carousel_item: 'true' }
            : { image_url: mediaUrl(m), is_carousel_item: 'true' },
        ),
        main: { media_type: 'CAROUSEL', caption },
      };
    },
    appId,
    appSecret,
    fetchImpl,
    sleep,
    pollIntervalMs,
    pollTimeoutMs,
  });
}

export function threadsDriver({ appId, appSecret, fetch: fetchImpl = fetch, sleep = defaultSleep, pollIntervalMs = 3000, pollTimeoutMs = 5 * 60_000 }) {
  return containerPlatform({
    name: 'threads',
    authUrl: 'https://threads.net/oauth/authorize',
    scopes: ['threads_basic', 'threads_content_publish'],
    shortTokenUrl: 'https://graph.threads.net/oauth/access_token',
    longTokenUrl: 'https://graph.threads.net/access_token',
    refreshUrl: 'https://graph.threads.net/refresh_access_token',
    exchangeGrant: 'th_exchange_token',
    refreshGrant: 'th_refresh_token',
    graph: 'https://graph.threads.net/v1.0',
    meFields: 'id,username',
    createPath: 'threads',
    publishPath: 'threads_publish',
    statusField: 'status',
    // Options (threads_<name>): reply_control (everyone|accounts_you_follow|mentioned_only).
    buildContainers({ post, caption, media, options, mediaUrl }) {
      const extra = { reply_control: options.reply_control };
      if (post.type === 'text') return { children: [], main: { media_type: 'TEXT', text: caption, ...extra } };
      const item = (m) => (m.kind === 'video' ? { media_type: 'VIDEO', video_url: mediaUrl(m) } : { media_type: 'IMAGE', image_url: mediaUrl(m) });
      if (media.length === 1) return { children: [], main: { ...item(media[0]), text: caption, ...extra } };
      return {
        children: media.map((m) => ({ ...item(m), is_carousel_item: 'true' })),
        main: { media_type: 'CAROUSEL', text: caption, ...extra },
      };
    },
    appId,
    appSecret,
    fetchImpl,
    sleep,
    pollIntervalMs,
    pollTimeoutMs,
  });
}

/**
 * Facebook Pages via Facebook Login. Page access tokens obtained from a
 * long-lived user token do not expire, so no refresh is needed.
 * Options (facebook_<name>): page_id (defaults to the first page connected).
 */
export function facebookDriver({ appId, appSecret, graphVersion = 'v23.0', fetch: fetchImpl = fetch }) {
  const graph = `https://graph.facebook.com/${graphVersion}`;
  const videoGraph = `https://graph-video.facebook.com/${graphVersion}`;
  const get = async (url, label) => (await requestJson(fetchImpl, url, {}, label)).data;
  const postForm = async (url, fd, label) => (await requestJson(fetchImpl, url, { method: 'POST', body: fd }, label)).data;

  async function attach(fd, field, urlField, item) {
    if (item.url) fd.set(urlField, item.url);
    else fd.set(field, await mediaBlob(item, fetchImpl), item.filename ?? field);
  }

  return {
    name: 'facebook',
    oauth: true,
    usesPkce: false,
    connectFields: [],

    authorizeUrl({ redirectUri, state }) {
      const q = new URLSearchParams({
        client_id: appId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'].join(','),
        state,
      });
      return `https://www.facebook.com/${graphVersion}/dialog/oauth?${q}`;
    },

    async exchange({ code, redirectUri }) {
      const short = await get(
        `${graph}/oauth/access_token?${new URLSearchParams({ client_id: appId, client_secret: appSecret, redirect_uri: redirectUri, code })}`,
        'facebook token',
      );
      const long = await get(
        `${graph}/oauth/access_token?${new URLSearchParams({ grant_type: 'fb_exchange_token', client_id: appId, client_secret: appSecret, fb_exchange_token: short.access_token })}`,
        'facebook long-lived token',
      );
      const pages = await get(
        `${graph}/me/accounts?${new URLSearchParams({ fields: 'id,name,access_token', limit: '100', access_token: long.access_token })}`,
        'facebook pages',
      );
      const list = (pages.data ?? []).map(({ id, name, access_token }) => ({ id, name, access_token }));
      if (!list.length) throw new Error('no Facebook Pages were granted; pick at least one Page when connecting');
      return {
        handle: list.length > 1 ? `${list[0].name} (+${list.length - 1} more)` : list[0].name,
        credentials: { pages: list },
      };
    },

    async publish({ post, caption, media, options, credentials }) {
      const page = options.page_id ? credentials.pages.find((p) => p.id === String(options.page_id)) : credentials.pages[0];
      if (!page) throw new Error(`page ${options.page_id} is not connected`);
      const withToken = () => {
        const fd = new FormData();
        fd.set('access_token', page.access_token);
        return fd;
      };

      if (post.type === 'text') {
        const fd = withToken();
        fd.set('message', caption);
        const { id } = await postForm(`${graph}/${page.id}/feed`, fd, 'facebook post');
        return { platformPostId: id, url: `https://www.facebook.com/${id}` };
      }

      if (post.type === 'video') {
        const fd = withToken();
        await attach(fd, 'source', 'file_url', media[0]);
        fd.set('description', caption);
        if (post.title) fd.set('title', post.title);
        const { id } = await postForm(`${videoGraph}/${page.id}/videos`, fd, 'facebook video');
        return { platformPostId: id, url: `https://www.facebook.com/${page.id}/videos/${id}` };
      }

      if (media.length === 1) {
        const fd = withToken();
        await attach(fd, 'source', 'url', media[0]);
        fd.set('caption', caption);
        const out = await postForm(`${graph}/${page.id}/photos`, fd, 'facebook photo');
        const id = out.post_id ?? out.id;
        return { platformPostId: id, url: `https://www.facebook.com/${id}` };
      }

      const fd = withToken();
      fd.set('message', caption);
      for (const [i, item] of media.entries()) {
        const up = withToken();
        await attach(up, 'source', 'url', item);
        up.set('published', 'false');
        const { id } = await postForm(`${graph}/${page.id}/photos`, up, 'facebook photo upload');
        fd.set(`attached_media[${i}]`, JSON.stringify({ media_fbid: id }));
      }
      const { id } = await postForm(`${graph}/${page.id}/feed`, fd, 'facebook post');
      return { platformPostId: id, url: `https://www.facebook.com/${id}` };
    },
  };
}
