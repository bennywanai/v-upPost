import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeFetch, bodyParams, noSleep } from './fakeFetch.js';
import { youtubeDriver } from '../src/platforms/youtube.js';
import { tiktokDriver } from '../src/platforms/tiktok.js';
import { facebookDriver, instagramDriver, threadsDriver } from '../src/platforms/meta.js';

const DAY = 86_400_000;
const fresh = { access_token: 't', expires_at: Date.now() + 30 * DAY, obtained_at: Date.now(), user_id: '42' };

test('youtube: statistics, comment threads with replies, reply', async () => {
  const API = 'https://www.googleapis.com/youtube/v3';
  const snip = (id, text, extra = {}) => ({ id, snippet: { textDisplay: text, authorDisplayName: `u${id}`, authorChannelId: { value: `ch${id}` }, publishedAt: '2026-12-01T00:00:00Z', likeCount: 2, ...extra } });
  const f = fakeFetch([
    ['GET', `${API}/videos?part=statistics&id=vid1`, { items: [{ statistics: { viewCount: '1500', likeCount: '90', commentCount: '12', favoriteCount: '0' } }] }],
    ['GET', `${API}/videos?part=statistics&id=gone`, { items: [] }],
    ['GET', `${API}/commentThreads`, {
      items: [{ snippet: { topLevelComment: snip('c1', 'nice'), totalReplyCount: 1 }, replies: { comments: [snip('c1.r1', 'thx')] } }],
      nextPageToken: 'NEXT',
    }],
    ['POST', `${API}/comments?part=snippet`, { id: 'c1.r2' }],
  ]);
  const d = youtubeDriver({ clientId: 'c', clientSecret: 's', fetch: f });
  const ctx = { credentials: fresh, saveCredentials: async () => {} };

  assert.deepEqual(await d.metrics({ ...ctx, platformPostId: 'vid1' }), {
    views: 1500, likes: 90, comments: 12, shares: null, saves: 0, reach: null,
    raw: { viewCount: '1500', likeCount: '90', commentCount: '12', favoriteCount: '0' },
  });
  await assert.rejects(d.metrics({ ...ctx, platformPostId: 'gone' }), /video not found/);

  const page = await d.listComments({ ...ctx, platformPostId: 'vid1', cursor: 'P2', limit: 5 });
  const url = new URL(f.find('GET', `${API}/commentThreads`)[0].url);
  assert.equal(url.searchParams.get('pageToken'), 'P2');
  assert.equal(url.searchParams.get('maxResults'), '5');
  assert.equal(page.next_cursor, 'NEXT');
  assert.deepEqual(page.comments[0], {
    id: 'c1', text: 'nice', author: 'uc1', author_id: 'chc1', created_at: '2026-12-01T00:00:00Z', like_count: 2, reply_count: 1,
    replies: [{ id: 'c1.r1', text: 'thx', author: 'uc1.r1', author_id: 'chc1.r1', created_at: '2026-12-01T00:00:00Z', like_count: 2 }],
  });

  assert.deepEqual(await d.replyComment({ ...ctx, commentId: 'c1', text: 'Thanks!' }), { id: 'c1.r2' });
  const sent = JSON.parse(f.find('POST', `${API}/comments`)[0].init.body);
  assert.deepEqual(sent, { snippet: { parentId: 'c1', textOriginal: 'Thanks!' } });
  assert.match(d.authorizeUrl({ redirectUri: 'r', state: 's', codeChallenge: 'c' }), /youtube\.force-ssl/);
});

test('tiktok: video statistics; private posts without a public id are explained', async () => {
  const f = fakeFetch([
    ['POST', 'https://open.tiktokapis.com/v2/video/query/', (url, init) => {
      assert.match(url, /fields=id,view_count,like_count,comment_count,share_count/);
      assert.deepEqual(JSON.parse(init.body), { filters: { video_ids: ['7001'] } });
      return { data: { videos: [{ id: '7001', view_count: 900, like_count: 40, comment_count: 5, share_count: 3 }] }, error: { code: 'ok' } };
    }],
  ]);
  const d = tiktokDriver({ clientKey: 'k', clientSecret: 's', fetch: f });
  const m = await d.metrics({ platformPostId: '7001', credentials: fresh, saveCredentials: async () => {} });
  assert.deepEqual([m.views, m.likes, m.comments, m.shares], [900, 40, 5, 3]);
  await assert.rejects(d.metrics({ platformPostId: 'v_pub_file~abc', credentials: fresh }), /no public video id/);
  assert.equal(d.listComments, undefined, 'TikTok has no public comment API');
  assert.match(d.authorizeUrl({ redirectUri: 'r', state: 's' }), /video\.list/);
});

test('instagram: metrics with insights, insights failure tolerated, comments, reply', async () => {
  const G = 'https://graph.instagram.com/v23.0';
  const f = fakeFetch([
    ['GET', `${G}/m1/insights`, { data: [{ name: 'views', values: [{ value: 3000 }] }, { name: 'reach', values: [{ value: 2500 }] }, { name: 'saved', total_value: { value: 30 } }, { name: 'shares', values: [{ value: 12 }] }] }],
    ['GET', `${G}/m2/insights`, new Response(JSON.stringify({ error: { message: 'not enough data' } }), { status: 400 })],
    ['GET', /\/m[12]\?/, { like_count: 150, comments_count: 8, media_product_type: 'REELS' }],
    ['GET', `${G}/m1/comments`, {
      data: [{ id: 'k1', text: 'wow', username: 'fan', timestamp: '2026-12-01T00:00:00+0000', like_count: 1, replies: { data: [{ id: 'k1r', text: 'ty', username: 'brand', timestamp: '2026-12-01T01:00:00+0000' }] } }],
      paging: { cursors: { after: 'AFT' }, next: 'https://graph.instagram.com/next' },
    }],
    ['POST', `${G}/k1/replies`, { id: 'k1r2' }],
  ]);
  const d = instagramDriver({ appId: 'a', appSecret: 's', fetch: f, sleep: noSleep });
  const ctx = { credentials: fresh, saveCredentials: async () => {} };

  const m1 = await d.metrics({ ...ctx, platformPostId: 'm1' });
  assert.deepEqual([m1.views, m1.likes, m1.comments, m1.shares, m1.saves, m1.reach], [3000, 150, 8, 12, 30, 2500]);
  const m2 = await d.metrics({ ...ctx, platformPostId: 'm2' });
  assert.deepEqual([m2.views, m2.likes, m2.comments], [null, 150, 8]);

  const page = await d.listComments({ ...ctx, platformPostId: 'm1', limit: 10 });
  assert.equal(page.next_cursor, 'AFT');
  assert.equal(page.comments[0].author, 'fan');
  assert.equal(page.comments[0].reply_count, 1);
  assert.equal(page.comments[0].replies[0].text, 'ty');

  assert.deepEqual(await d.replyComment({ ...ctx, commentId: 'k1', text: 'Thank you!' }), { id: 'k1r2' });
  assert.equal(bodyParams(f.find('POST', `${G}/k1/replies`)[0].init).message, 'Thank you!');
});

test('threads: insights, replies, and replying publishes a reply_to_id container', async () => {
  const G = 'https://graph.threads.net/v1.0';
  const f = fakeFetch([
    ['GET', `${G}/t1/insights`, { data: ['views:400', 'likes:20', 'replies:4', 'reposts:2', 'quotes:1'].map((x) => ({ name: x.split(':')[0], values: [{ value: Number(x.split(':')[1]) }] })) }],
    ['GET', `${G}/t1/replies`, { data: [{ id: 'r1', text: 'agree', username: 'pal', timestamp: '2026-12-01T00:00:00+0000', has_replies: false }], paging: { cursors: { after: 'X' } } }],
    ['POST', `${G}/42/threads_publish`, { id: 'mine1' }],
    ['POST', `${G}/42/threads`, { id: 'cont1' }],
    ['GET', `${G}/cont1`, { status: 'FINISHED' }],
    ['GET', `${G}/mine1`, { permalink: 'https://threads.net/x' }],
  ]);
  const d = threadsDriver({ appId: 'a', appSecret: 's', fetch: f, sleep: noSleep, pollIntervalMs: 1 });
  const ctx = { credentials: fresh, saveCredentials: async () => {} };

  const m = await d.metrics({ ...ctx, platformPostId: 't1' });
  assert.deepEqual([m.views, m.likes, m.comments, m.shares], [400, 20, 4, 3]);
  const page = await d.listComments({ ...ctx, platformPostId: 't1' });
  assert.equal(page.comments[0].text, 'agree');
  assert.equal(page.next_cursor, null, 'no next link means no more pages');
  assert.deepEqual(await d.replyComment({ ...ctx, commentId: 'r1', text: 'yes!' }), { id: 'mine1' });
  const create = bodyParams(f.find('POST', `${G}/42/threads`)[0].init);
  assert.deepEqual([create.media_type, create.text, create.reply_to_id], ['TEXT', 'yes!', 'r1']);
});

test('facebook: video and post counts, comments with replies, reply as the page', async () => {
  const G = 'https://graph.facebook.com/v23.0';
  const creds = { pages: [{ id: 'P1', name: 'Shop', access_token: 'pt1' }, { id: 'P2', name: 'Blog', access_token: 'pt2' }] };
  const f = fakeFetch([
    ['GET', `${G}/v5/video_insights`, { data: [{ name: 'total_video_views', values: [{ value: 777 }] }] }],
    ['GET', `${G}/v5?`, { comments: { summary: { total_count: 4 } }, reactions: { summary: { total_count: 50 } } }],
    ['GET', `${G}/P2_9?`, { comments: { summary: { total_count: 2 } }, reactions: { summary: { total_count: 9 } }, shares: { count: 1 } }],
    ['GET', `${G}/v5/comments`, {
      data: [{ id: 'fc1', message: 'cool', from: { id: 'u1', name: 'Ann' }, created_time: '2026-12-01T00:00:00+0000', like_count: 0, comment_count: 1, comments: { data: [{ id: 'fc1r', message: 'thanks', from: { id: 'P1', name: 'Shop' }, created_time: '2026-12-01T01:00:00+0000' }] } }],
      paging: { cursors: { after: 'A2' }, next: 'x' },
    }],
    ['POST', `${G}/fc1/comments`, { id: 'fc1r2' }],
  ]);
  const d = facebookDriver({ appId: 'a', appSecret: 's', fetch: f });

  const video = { type: 'video', options: {} };
  const vm = await d.metrics({ post: video, platformPostId: 'v5', credentials: creds });
  assert.deepEqual([vm.views, vm.likes, vm.comments, vm.shares], [777, 50, 4, null]);
  assert.match(f.find('GET', `${G}/v5?`)[0].url, /access_token=pt1/);

  const pm = await d.metrics({ post: { type: 'photo', options: { facebook: { page_id: 'P2' } } }, platformPostId: 'P2_9', credentials: creds });
  assert.deepEqual([pm.views, pm.likes, pm.comments, pm.shares], [null, 9, 2, 1]);
  assert.match(f.find('GET', `${G}/P2_9?`)[0].url, /access_token=pt2/);

  const page = await d.listComments({ post: video, platformPostId: 'v5', credentials: creds });
  assert.deepEqual([page.comments[0].author, page.comments[0].reply_count, page.comments[0].replies[0].text, page.next_cursor], ['Ann', 1, 'thanks', 'A2']);

  assert.deepEqual(await d.replyComment({ post: video, commentId: 'fc1', text: 'Glad you like it', credentials: creds }), { id: 'fc1r2' });
  const body = f.find('POST', `${G}/fc1/comments`)[0].init.body;
  assert.equal(body.get('message'), 'Glad you like it');
  assert.equal(body.get('access_token'), 'pt1');
});
