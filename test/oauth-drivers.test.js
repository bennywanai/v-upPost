import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fakeFetch, bodyParams, noSleep } from './fakeFetch.js';
import { youtubeDriver } from '../src/platforms/youtube.js';
import { tiktokDriver } from '../src/platforms/tiktok.js';
import { facebookDriver, instagramDriver, threadsDriver } from '../src/platforms/meta.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vup-drv-'));
const videoFile = path.join(tmp, 'v.mp4');
fs.writeFileSync(videoFile, Buffer.alloc(1234, 1));
const video = { kind: 'video', path: videoFile, mime: 'video/mp4', filename: 'v.mp4' };
const photo = (n) => ({ kind: 'photo', url: `https://cdn.example/${n}.jpg` });
const mediaUrl = (m) => m.url ?? `https://pub.example/media/${path.basename(m.path)}`;
const DAY = 86_400_000;

test('youtube: authorize with PKCE, exchange, refresh expired token, resumable upload', async () => {
  const f = fakeFetch([
    ['POST', 'https://oauth2.googleapis.com/token', (url, init) => {
      const p = bodyParams(init);
      return p.grant_type === 'authorization_code'
        ? { access_token: 'at1', refresh_token: 'rt', expires_in: 3600 }
        : { access_token: 'at2', expires_in: 3600 };
    }],
    ['GET', 'https://www.googleapis.com/youtube/v3/channels', { items: [{ id: 'UC1', snippet: { title: 'My Channel', customUrl: '@mychan' } }] }],
    ['POST', 'https://www.googleapis.com/upload/youtube/v3/videos', new Response('', { headers: { location: 'https://upload.example/session1' } })],
    ['PUT', 'https://upload.example/session1', { id: 'vid123' }],
  ]);
  const d = youtubeDriver({ clientId: 'cid', clientSecret: 'sec', fetch: f });

  const authUrl = new URL(d.authorizeUrl({ redirectUri: 'https://app/cb', state: 'st', codeChallenge: 'ch' }));
  assert.equal(authUrl.searchParams.get('access_type'), 'offline');
  assert.equal(authUrl.searchParams.get('code_challenge'), 'ch');
  assert.match(authUrl.searchParams.get('scope'), /youtube\.upload/);

  const { handle, credentials } = await d.exchange({ code: 'c', redirectUri: 'https://app/cb', codeVerifier: 'ver' });
  assert.equal(handle, '@mychan');
  assert.equal(bodyParams(f.calls[0].init).code_verifier, 'ver');
  assert.equal(credentials.refresh_token, 'rt');

  let saved;
  const out = await d.publish({
    post: { type: 'video', title: 'Hello', description: 'desc' },
    media: [video],
    options: { tags: 'a, b', privacy_status: 'unlisted' },
    credentials: { ...credentials, expires_at: Date.now() - 1 },
    saveCredentials: async (c) => (saved = c),
  });
  assert.deepEqual(out, { platformPostId: 'vid123', url: 'https://www.youtube.com/watch?v=vid123' });
  assert.equal(saved.access_token, 'at2');
  assert.equal(saved.refresh_token, 'rt', 'refresh token kept when Google omits it');

  const [init] = f.find('POST', 'https://www.googleapis.com/upload');
  assert.equal(init.init.headers.authorization, 'Bearer at2');
  assert.equal(init.init.headers['x-upload-content-length'], '1234');
  const meta = JSON.parse(init.init.body);
  assert.deepEqual(meta.snippet.tags, ['a', 'b']);
  assert.equal(meta.status.privacyStatus, 'unlisted');
  const [put] = f.find('PUT', 'https://upload.example');
  assert.equal(put.init.body.size, 1234);
});

test('youtube: exchange fails clearly without a refresh token', async () => {
  const f = fakeFetch([['POST', 'https://oauth2.googleapis.com/token', { access_token: 'a', expires_in: 1 }]]);
  const d = youtubeDriver({ clientId: 'c', clientSecret: 's', fetch: f });
  await assert.rejects(d.exchange({ code: 'c', redirectUri: 'r' }), /no refresh token/);
});

function tiktokRoutes({ privacy = ['PUBLIC_TO_EVERYONE', 'SELF_ONLY'], statuses }) {
  const ok = (data) => ({ data, error: { code: 'ok', message: '' } });
  return [
    ['POST', 'https://open.tiktokapis.com/v2/oauth/token/', { access_token: 'tt', refresh_token: 'tr', expires_in: 86400, open_id: 'oid' }],
    ['GET', 'https://open.tiktokapis.com/v2/user/info/', ok({ user: { open_id: 'oid', display_name: 'Me', username: 'me_tt' } })],
    ['POST', 'https://open.tiktokapis.com/v2/post/publish/creator_info/query/', ok({ privacy_level_options: privacy, comment_disabled: false })],
    ['POST', 'https://open.tiktokapis.com/v2/post/publish/video/init/', ok({ publish_id: 'p1', upload_url: 'https://up.tiktok/u1' })],
    ['POST', 'https://open.tiktokapis.com/v2/post/publish/content/init/', ok({ publish_id: 'p2' })],
    ['PUT', 'https://up.tiktok/u1', new Response(null, { status: 201 })],
    ['POST', 'https://open.tiktokapis.com/v2/post/publish/status/fetch/', statuses.map((s) => ok(s))],
  ];
}

test('tiktok: exchange, chunked video upload, poll until published', async () => {
  const f = fakeFetch(tiktokRoutes({
    statuses: [{ status: 'PROCESSING_UPLOAD' }, { status: 'PUBLISH_COMPLETE', publicaly_available_post_id: [7001] }],
  }));
  const d = tiktokDriver({ clientKey: 'ck', clientSecret: 'cs', fetch: f, sleep: noSleep, pollIntervalMs: 1 });

  assert.match(d.authorizeUrl({ redirectUri: 'https://app/cb', state: 's' }), /client_key=ck.*scope=user\.info\.basic%2Cuser\.info\.profile%2Cvideo\.publish/);
  const { handle, credentials } = await d.exchange({ code: 'c', redirectUri: 'https://app/cb' });
  assert.equal(handle, '@me_tt');

  const out = await d.publish({
    post: { type: 'video' },
    caption: 'my caption #fyp',
    media: [video],
    options: {},
    credentials,
    saveCredentials: async () => assert.fail('token is fresh'),
    mediaUrl,
  });
  assert.deepEqual(out, { platformPostId: '7001', url: 'https://www.tiktok.com/@me_tt/video/7001' });
  const init = JSON.parse(f.find('POST', 'https://open.tiktokapis.com/v2/post/publish/video/init/')[0].init.body);
  assert.equal(init.post_info.privacy_level, 'PUBLIC_TO_EVERYONE');
  assert.equal(init.post_info.title, 'my caption #fyp');
  assert.deepEqual(init.source_info, { source: 'FILE_UPLOAD', video_size: 1234, chunk_size: 1234, total_chunk_count: 1 });
  const [put] = f.find('PUT', 'https://up.tiktok/u1');
  assert.equal(put.init.headers['content-range'], 'bytes 0-1233/1234');
  assert.equal(f.find('POST', 'https://open.tiktokapis.com/v2/post/publish/status/fetch/').length, 2);
});

test('tiktok: unaudited apps fall back to SELF_ONLY; photo posts pull from public URLs; failures surface', async () => {
  const f = fakeFetch(tiktokRoutes({ privacy: ['SELF_ONLY'], statuses: [{ status: 'PUBLISH_COMPLETE' }] }));
  const d = tiktokDriver({ clientKey: 'ck', clientSecret: 'cs', fetch: f, sleep: noSleep, pollIntervalMs: 1 });
  const creds = { access_token: 'tt', expires_at: Date.now() + DAY, username: 'me_tt' };

  const out = await d.publish({
    post: { type: 'photo', title: 'T' },
    caption: 'desc',
    media: [photo(1), photo(2)],
    options: {},
    credentials: creds,
    mediaUrl,
  });
  assert.deepEqual(out, { platformPostId: 'p2', url: null }, 'private posts have no public id');
  const body = JSON.parse(f.find('POST', 'https://open.tiktokapis.com/v2/post/publish/content/init/')[0].init.body);
  assert.equal(body.post_info.privacy_level, 'SELF_ONLY');
  assert.deepEqual(body.source_info.photo_images, ['https://cdn.example/1.jpg', 'https://cdn.example/2.jpg']);
  assert.equal(body.media_type, 'PHOTO');

  await assert.rejects(
    d.publish({ post: { type: 'video' }, caption: '', media: [video], options: { privacy_level: 'PUBLIC_TO_EVERYONE' }, credentials: creds, mediaUrl }),
    /not allowed/,
  );

  const failing = tiktokDriver({
    clientKey: 'ck', clientSecret: 'cs', sleep: noSleep, pollIntervalMs: 1,
    fetch: fakeFetch(tiktokRoutes({ statuses: [{ status: 'FAILED', fail_reason: 'duration_check' }] })),
  });
  await assert.rejects(
    failing.publish({ post: { type: 'video' }, caption: '', media: [video], options: {}, credentials: creds, mediaUrl }),
    /duration_check/,
  );
});

test('instagram: exchange to long-lived token, carousel with container polling, refresh near expiry', async () => {
  const G = 'https://graph.instagram.com/v23.0';
  let n = 0;
  const f = fakeFetch([
    ['POST', 'https://api.instagram.com/oauth/access_token', { data: [{ access_token: 'short', user_id: 1 }] }],
    ['GET', 'https://graph.instagram.com/access_token', { access_token: 'long', expires_in: 5_184_000 }],
    ['GET', 'https://graph.instagram.com/refresh_access_token', { access_token: 'long2', expires_in: 5_184_000 }],
    ['GET', `${G}/me`, { user_id: '1789', username: 'brand' }],
    ['POST', `${G}/1789/media_publish`, { id: 'm900' }],
    ['POST', `${G}/1789/media`, () => ({ id: `c${++n}` })],
    ['GET', /\/c3\?/, [{ status_code: 'IN_PROGRESS' }, { status_code: 'FINISHED' }]],
    ['GET', /\/c\d\?/, { status_code: 'FINISHED' }],
    ['GET', `${G}/m900`, { permalink: 'https://www.instagram.com/p/abc/' }],
  ]);
  const d = instagramDriver({ appId: 'ig', appSecret: 's', fetch: f, sleep: noSleep, pollIntervalMs: 1 });

  const { handle, credentials } = await d.exchange({ code: 'c', redirectUri: 'https://app/cb' });
  assert.equal(handle, '@brand');
  assert.equal(credentials.user_id, '1789');
  assert.equal(credentials.access_token, 'long');

  let saved;
  const out = await d.publish({
    post: { type: 'photo' },
    caption: 'carousel!',
    media: [photo(1), photo(2)],
    options: {},
    credentials: { ...credentials, expires_at: Date.now() + 2 * DAY, obtained_at: Date.now() - 50 * DAY },
    saveCredentials: async (c) => (saved = c),
    mediaUrl,
  });
  assert.deepEqual(out, { platformPostId: 'm900', url: 'https://www.instagram.com/p/abc/' });
  assert.equal(saved.access_token, 'long2');

  const creates = f.find('POST', `${G}/1789/media`).filter((c) => !c.url.endsWith('media_publish')).map((c) => bodyParams(c.init));
  assert.deepEqual(creates.map((c) => c.image_url ?? c.media_type), ['https://cdn.example/1.jpg', 'https://cdn.example/2.jpg', 'CAROUSEL']);
  assert.equal(creates[0].is_carousel_item, 'true');
  assert.equal(creates[2].children, 'c1,c2');
  assert.equal(creates[2].caption, 'carousel!');
  assert.equal(creates[2].access_token, 'long2');
  assert.equal(bodyParams(f.find('POST', `${G}/1789/media_publish`)[0].init).creation_id, 'c3');
});

test('instagram: reels, and a processing error fails the post', async () => {
  const G = 'https://graph.instagram.com/v23.0';
  const f = fakeFetch([
    ['POST', `${G}/1/media`, { id: 'c1' }],
    ['GET', `${G}/c1`, { status_code: 'ERROR', error_message: 'unsupported codec' }],
  ]);
  const d = instagramDriver({ appId: 'ig', appSecret: 's', fetch: f, sleep: noSleep, pollIntervalMs: 1 });
  await assert.rejects(
    d.publish({
      post: { type: 'video' }, caption: 'reel', media: [video], options: {},
      credentials: { access_token: 't', user_id: '1', expires_at: Date.now() + 30 * DAY, obtained_at: Date.now() },
      mediaUrl,
    }),
    /unsupported codec/,
  );
  const create = bodyParams(f.find('POST', `${G}/1/media`)[0].init);
  assert.equal(create.media_type, 'REELS');
  assert.equal(create.share_to_feed, 'true');
  assert.match(create.video_url, /^https:\/\/pub\.example\/media\/v\.mp4$/);
});

test('threads: text post', async () => {
  const G = 'https://graph.threads.net/v1.0';
  const f = fakeFetch([
    ['POST', `${G}/42/threads_publish`, { id: 't1' }],
    ['POST', `${G}/42/threads`, { id: 'c1' }],
    ['GET', `${G}/c1`, { status: 'FINISHED' }],
    ['GET', `${G}/t1`, { permalink: 'https://www.threads.net/@me/post/x' }],
  ]);
  const d = threadsDriver({ appId: 'th', appSecret: 's', fetch: f, sleep: noSleep, pollIntervalMs: 1 });
  const out = await d.publish({
    post: { type: 'text' }, caption: 'hello threads', media: [], options: { reply_control: 'mentioned_only' },
    credentials: { access_token: 't', user_id: '42', expires_at: Date.now() + 30 * DAY, obtained_at: Date.now() },
    mediaUrl,
  });
  assert.equal(out.url, 'https://www.threads.net/@me/post/x');
  const create = bodyParams(f.find('POST', `${G}/42/threads`)[0].init);
  assert.deepEqual(create, { media_type: 'TEXT', text: 'hello threads', reply_control: 'mentioned_only', access_token: 't' });
});

test('facebook: exchange lists pages; multi-photo post and video use page tokens', async () => {
  const G = 'https://graph.facebook.com/v23.0';
  let photoN = 0;
  const f = fakeFetch([
    ['GET', `${G}/oauth/access_token?client_id`, { access_token: 'short' }],
    ['GET', `${G}/oauth/access_token?grant_type=fb_exchange_token`, { access_token: 'long' }],
    ['GET', `${G}/me/accounts`, { data: [{ id: 'P1', name: 'Shop', access_token: 'pt1' }, { id: 'P2', name: 'Blog', access_token: 'pt2' }] }],
    ['POST', `${G}/P2/photos`, () => ({ id: `ph${++photoN}` })],
    ['POST', `${G}/P2/feed`, { id: 'P2_99' }],
    ['POST', 'https://graph-video.facebook.com/v23.0/P1/videos', { id: 'v5' }],
  ]);
  const d = facebookDriver({ appId: 'fb', appSecret: 's', fetch: f });
  const { handle, credentials } = await d.exchange({ code: 'c', redirectUri: 'https://app/cb' });
  assert.equal(handle, 'Shop (+1 more)');

  const out = await d.publish({
    post: { type: 'photo' }, caption: 'two pics', media: [photo(1), photo(2)], options: { page_id: 'P2' }, credentials,
  });
  assert.deepEqual(out, { platformPostId: 'P2_99', url: 'https://www.facebook.com/P2_99' });
  const uploads = f.find('POST', `${G}/P2/photos`);
  assert.equal(uploads[0].init.body.get('published'), 'false');
  assert.equal(uploads[0].init.body.get('access_token'), 'pt2');
  const feed = f.find('POST', `${G}/P2/feed`)[0].init.body;
  assert.equal(feed.get('attached_media[1]'), '{"media_fbid":"ph2"}');

  const v = await d.publish({ post: { type: 'video', title: 'Clip' }, caption: 'watch', media: [video], options: {}, credentials });
  assert.equal(v.url, 'https://www.facebook.com/P1/videos/v5');
  const vb = f.find('POST', 'https://graph-video.facebook.com')[0].init.body;
  assert.equal(vb.get('source').size, 1234);
  assert.equal(vb.get('access_token'), 'pt1');

  await assert.rejects(
    d.publish({ post: { type: 'text' }, caption: 'x', media: [], options: { page_id: 'nope' }, credentials }),
    /not connected/,
  );
});

test('youtube: client_secret_basic, with the secret supplied or left to a proxy', async () => {
  for (const secret of ['s3cr:t', null]) {
    const f = fakeFetch([
      ['POST', 'https://oauth2.googleapis.com/token', { access_token: 'a', refresh_token: 'r', expires_in: 3600 }],
      ['GET', 'https://www.googleapis.com/youtube/v3/channels', { items: [{ id: 'UC', snippet: { title: 'T' } }] }],
    ]);
    const d = youtubeDriver({ clientId: 'id.apps', clientSecret: secret, clientAuth: 'basic', fetch: f });
    await d.exchange({ code: 'c', redirectUri: 'r', codeVerifier: 'v' });
    const { init } = f.calls[0];
    assert.equal(bodyParams(init).client_secret, undefined);
    assert.equal(bodyParams(init).client_id, 'id.apps');
    assert.equal(init.headers.authorization, secret ? `Basic ${Buffer.from('id.apps:s3cr%3At').toString('base64')}` : undefined);
  }
});
