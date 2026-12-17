import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.js';

async function published(s, platforms) {
  await s.profileWith('me', platforms);
  const res = (await s.api('POST', '/api/upload', { user: 'me', platform: platforms, title: 'Clip', video: 'https://cdn.example/v.mp4' })).json();
  assert.equal(res.status, 'completed');
  return res;
}

test('analytics: refresh on demand, history, and account summary', async (t) => {
  const s = await setup();
  t.after(s.close);
  const post = await published(s, ['youtube', 'tiktok']);

  const before = (await s.api('GET', `/api/uploadposts/analytics/${post.request_id}`)).json();
  assert.equal(before.platforms.youtube.metrics, null, 'nothing fetched yet');

  const a = (await s.api('GET', `/api/uploadposts/analytics/${post.request_id}?refresh=true&history=true`)).json();
  const yt = a.platforms.youtube;
  assert.ok(yt.metrics.views > 0);
  assert.equal(typeof yt.metrics.likes, 'number');
  assert.equal(yt.history.length, 1);
  assert.equal(yt.last_error, null);

  await s.api('GET', `/api/uploadposts/analytics/${post.request_id}?refresh=1`);
  const h = (await s.api('GET', `/api/uploadposts/analytics/${post.request_id}?history=1`)).json();
  assert.equal(h.platforms.tiktok.history.length, 2);

  const sum = (await s.api('GET', '/api/uploadposts/analytics?user=me&days=7')).json();
  assert.equal(sum.totals.posts, 1);
  assert.equal(sum.totals.views, a.platforms.youtube.metrics.views + a.platforms.tiktok.metrics.views);
  assert.deepEqual(Object.keys(sum.by_platform).sort(), ['tiktok', 'youtube']);
  assert.equal(sum.posts[0].platforms.youtube.url, post.results.youtube.url);

  const onlyYt = (await s.api('GET', '/api/uploadposts/analytics?platform=youtube')).json();
  assert.deepEqual(Object.keys(onlyYt.by_platform), ['youtube']);
  assert.equal((await s.api('GET', '/api/uploadposts/analytics/nope')).statusCode, 404);
});

test('comments: list, reply, and the reply shows up', async (t) => {
  const s = await setup();
  t.after(s.close);
  const post = await published(s, ['instagram']);

  const list = (await s.api('GET', `/api/uploadposts/comments/${post.request_id}?platform=instagram`)).json();
  assert.equal(list.comments.length, 3);
  const first = list.comments[0];
  assert.ok(first.id && first.text && first.author);

  const r = await s.api('POST', `/api/uploadposts/comments/${post.request_id}/reply`, { platform: 'instagram', comment_id: first.id, text: 'Thanks!' });
  assert.equal(r.statusCode, 200, r.body);
  assert.ok(r.json().reply_id);

  const again = (await s.api('GET', `/api/uploadposts/comments/${post.request_id}?platform=instagram`)).json();
  assert.deepEqual(again.comments[0].replies.map((x) => x.text), ['Thanks!']);

  assert.equal((await s.api('POST', `/api/uploadposts/comments/${post.request_id}/reply`, { platform: 'instagram', comment_id: first.id, text: ' ' })).statusCode, 400);
  assert.equal((await s.api('GET', `/api/uploadposts/comments/${post.request_id}`)).statusCode, 400, 'platform required');
  assert.equal((await s.api('GET', `/api/uploadposts/comments/${post.request_id}?platform=youtube`)).statusCode, 404, 'not sent there');
});

test('platforms without comment APIs answer 501; provider errors answer 502', async (t) => {
  const statsOnly = {
    name: 'statsonly',
    connectFields: [],
    async verify() {
      return { handle: 'h' };
    },
    async publish() {
      return { platformPostId: '123', url: null };
    },
    async metrics() {
      throw new Error('quota exceeded');
    },
  };
  const s = await setup({ driverOverrides: { tiktok: statsOnly } });
  t.after(s.close);
  await s.profileWith('me', ['tiktok'], 'statsonly');
  const post = (await s.api('POST', '/api/upload', { user: 'me', platform: 'tiktok', video: 'https://cdn.example/v.mp4' })).json();

  const c = await s.api('GET', `/api/uploadposts/comments/${post.request_id}?platform=tiktok`);
  assert.equal(c.statusCode, 501);
  assert.match(c.json().error, /does not support reading comments/);

  const a = (await s.api('GET', `/api/uploadposts/analytics/${post.request_id}?refresh=1`)).json();
  assert.equal(a.platforms.tiktok.metrics, null);
  assert.match(a.platforms.tiktok.last_error.message, /tiktok: quota exceeded/);

  const caps = (await s.app.inject({ method: 'GET', url: '/api/platforms' })).json().find((p) => p.name === 'tiktok');
  assert.deepEqual([caps.analytics, caps.comments, caps.reply], [true, false, false]);
});

test('worker: refreshes stats of recent posts and backs off after failures', async (t) => {
  let fail = true;
  let calls = 0;
  const flaky = {
    name: 'flaky',
    connectFields: [],
    async verify() {
      return { handle: 'h' };
    },
    async publish() {
      return { platformPostId: 'v1', url: null };
    },
    async metrics() {
      calls++;
      if (fail) throw new Error('temporarily unavailable');
      return { views: 10, likes: 1, comments: 0, shares: 0 };
    },
  };
  const s = await setup({ driverOverrides: { youtube: flaky } });
  t.after(s.close);
  await s.profileWith('me', ['youtube'], 'flaky');
  await s.profileWith('other', ['x']);
  const a = (await s.api('POST', '/api/upload', { user: 'me', platform: 'youtube', title: 'T', video: 'https://cdn.example/v.mp4' })).json();
  const b = (await s.api('POST', '/api/upload_text', { user: 'other', platform: 'x', title: 'hello' })).json();

  await s.app.worker.metricsTick();
  assert.equal(calls, 1);
  assert.ok(s.app.repo.latestMetrics(b.request_id).x.metrics.views > 0, 'mock x stats stored');
  assert.match(s.app.repo.latestMetrics(a.request_id).youtube.last_error.message, /temporarily unavailable/);

  await s.app.worker.metricsTick();
  assert.equal(calls, 1, 'a failed fetch is not retried before the refresh interval');

  // Pretend the interval has passed.
  s.app.repo.db.prepare("UPDATE post_metrics SET fetched_at = '2000-01-01T00:00:00.000Z'").run();
  fail = false;
  await s.app.worker.metricsTick();
  assert.equal(calls, 2);
  const latest = s.app.repo.latestMetrics(a.request_id).youtube;
  assert.equal(latest.metrics.views, 10);
  assert.equal(latest.last_error, null);
});
