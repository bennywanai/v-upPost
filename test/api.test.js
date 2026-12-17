import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setup } from './helpers.js';

test('rejects requests without a valid API key', async (t) => {
  const s = await setup();
  t.after(s.close);
  const res = await s.app.inject({ method: 'GET', url: '/api/uploadposts/users' });
  assert.equal(res.statusCode, 401);
  const bad = await s.app.inject({ method: 'GET', url: '/api/uploadposts/users', headers: { authorization: 'Apikey nope' } });
  assert.equal(bad.statusCode, 401);
});

test('profiles: create, list, duplicate, plan limit, delete', async (t) => {
  const s = await setup({ plan: 'free' });
  t.after(s.close);
  assert.equal((await s.api('POST', '/api/uploadposts/users', { username: 'brand_a' })).statusCode, 201);
  assert.equal((await s.api('POST', '/api/uploadposts/users', { username: 'brand_a' })).statusCode, 409);
  assert.equal((await s.api('POST', '/api/uploadposts/users', { username: 'bad name!' })).statusCode, 400);
  assert.equal((await s.api('POST', '/api/uploadposts/users', { username: 'brand_b' })).statusCode, 201);
  assert.equal((await s.api('POST', '/api/uploadposts/users', { username: 'brand_c' })).statusCode, 403);
  const list = (await s.api('GET', '/api/uploadposts/users')).json();
  assert.deepEqual(list.profiles.map((p) => p.username), ['brand_a', 'brand_b']);
  assert.equal((await s.api('DELETE', '/api/uploadposts/users/brand_b')).statusCode, 200);
  assert.equal((await s.api('GET', '/api/uploadposts/users/brand_b')).statusCode, 404);
});

test('connect page: links accounts with a JWT and rejects tampered tokens', async (t) => {
  const s = await setup();
  t.after(s.close);
  await s.api('POST', '/api/uploadposts/users', { username: 'shop' });
  const gen = (await s.api('POST', '/api/uploadposts/users/generate-jwt', {
    username: 'shop',
    platforms: ['x', 'telegram'],
    redirect_url: 'https://app.example/done',
  })).json();
  assert.match(gen.access_url, /^http:\/\/test\.local\/connect\?token=/);

  const page = await s.app.inject({ method: 'GET', url: `/connect?token=${gen.token}` });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /X \(Twitter\)/);
  assert.match(page.body, /Telegram/);
  assert.doesNotMatch(page.body, /YouTube/);
  assert.match(page.body, /https:\/\/app\.example\/done/);

  const form = (platform, extra) => ({
    method: 'POST',
    url: `/connect/${platform}`,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ token: gen.token, driver: 'mock', ...extra }).toString(),
  });
  assert.equal((await s.app.inject(form('x', { handle: '@shop' }))).statusCode, 303);
  assert.equal((await s.app.inject(form('youtube', {}))).statusCode, 400, 'platform outside the link scope');

  const profile = (await s.api('GET', '/api/uploadposts/users/shop')).json().profile;
  assert.deepEqual(Object.keys(profile.social_accounts), ['x']);
  assert.equal(profile.social_accounts.x.handle, '@shop');

  const tampered = gen.token.slice(0, -2) + (gen.token.endsWith('A') ? 'BB' : 'AA');
  assert.equal((await s.app.inject({ method: 'GET', url: `/connect?token=${tampered}` })).statusCode, 401);
  assert.equal(
    (await s.api('POST', '/api/uploadposts/users/generate-jwt', { username: 'shop', redirect_url: 'javascript:alert(1)' })).statusCode,
    400,
  );
});

test('upload_text publishes synchronously to every platform', async (t) => {
  const s = await setup();
  t.after(s.close);
  await s.profileWith('me', ['x', 'threads']);
  const res = await s.api('POST', '/api/upload_text', { user: 'me', 'platform[]': ['x', 'threads'], title: 'hello world' });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.success, true);
  assert.equal(body.status, 'completed');
  assert.equal(body.results.x.status, 'success');
  assert.match(body.results.threads.url, /^https:\/\/mock\.v-uppost\.local\/threads\//);

  const status = (await s.api('GET', `/api/uploadposts/status?request_id=${body.request_id}`)).json();
  assert.equal(status.status, 'completed');
  const history = (await s.api('GET', '/api/uploadposts/history')).json();
  assert.equal(history.history.length, 1);
});

test('validation: per-platform rules and connected accounts are checked up front', async (t) => {
  const s = await setup();
  t.after(s.close);
  await s.profileWith('me', ['youtube', 'x']);

  const res = await s.api('POST', '/api/upload', {
    user: 'me',
    platform: ['youtube', 'x', 'tiktok', 'myspace'],
    video: 'https://cdn.example/v.mp4',
    description: 'x'.repeat(300),
  });
  assert.equal(res.statusCode, 400);
  const { details } = res.json();
  assert.ok(details.includes('youtube: title is required'));
  assert.ok(details.includes('x: caption exceeds 280 characters'));
  assert.ok(details.includes('tiktok: no account connected to profile "me"'));
  assert.ok(details.includes('myspace: unsupported platform'));

  const noVideo = await s.api('POST', '/api/upload', { user: 'me', platform: 'x', title: 't' });
  assert.deepEqual(noVideo.json().details, ['exactly one video is required']);

  const badUrl = await s.api('POST', '/api/upload', { user: 'me', platform: 'x', video: 'file:///etc/passwd' });
  assert.equal(badUrl.statusCode, 400);
  assert.equal((await s.api('POST', '/api/upload_text', { user: 'ghost', platform: 'x', title: 'a' })).statusCode, 404);
});

test('upload_photos: multipart files + URLs, async mode, worker publishes', async (t) => {
  const s = await setup();
  t.after(s.close);
  await s.profileWith('me', ['instagram', 'telegram']);

  const form = new FormData();
  form.append('user', 'me');
  form.append('platform[]', 'instagram');
  form.append('platform[]', 'telegram');
  form.append('title', 'carousel');
  form.append('async_upload', 'true');
  form.append('photos[]', new Blob([Buffer.from('fakejpg')], { type: 'image/jpeg' }), 'a.jpg');
  form.append('photos[]', 'https://cdn.example/b.jpg');
  form.append('instagram_location_id', '123');

  const res = await s.app.inject({ method: 'POST', url: '/api/upload_photos', headers: s.auth, payload: form });
  assert.equal(res.statusCode, 202, res.body);
  const body = res.json();
  assert.equal(body.status, 'queued');
  assert.equal(body.media.length, 2);
  assert.deepEqual(body.media.map((m) => m.kind), ['photo', 'photo']);

  await s.app.worker.tick();
  const status = (await s.api('GET', `/api/uploadposts/status?request_id=${body.request_id}`)).json();
  assert.equal(status.status, 'completed');
  assert.equal(s.app.repo.postById(body.request_id).options.instagram.location_id, '123');
});

test('scheduling: list, cancel, and publish when due', async (t) => {
  const s = await setup();
  t.after(s.close);
  await s.profileWith('me', ['linkedin']);

  const later = new Date(Date.now() + 3600_000).toISOString();
  const a = (await s.api('POST', '/api/upload_text', { user: 'me', platform: 'linkedin', title: 'later', scheduled_date: later })).json();
  assert.equal(a.status, 'scheduled');
  assert.ok(a.job_id);
  assert.equal((await s.api('GET', '/api/uploadposts/schedule')).json().scheduled.length, 1);
  assert.equal((await s.api('DELETE', `/api/uploadposts/schedule/${a.job_id}`)).statusCode, 200);
  assert.equal((await s.api('DELETE', `/api/uploadposts/schedule/${a.job_id}`)).statusCode, 409);
  assert.equal((await s.api('GET', '/api/uploadposts/schedule')).json().scheduled.length, 0);

  const past = await s.api('POST', '/api/upload_text', { user: 'me', platform: 'linkedin', title: 'x', scheduled_date: '2000-01-01T00:00:00Z' });
  assert.equal(past.statusCode, 400);

  const soon = new Date(Date.now() + 300).toISOString();
  const b = (await s.api('POST', '/api/upload_text', { user: 'me', platform: 'linkedin', title: 'soon', scheduled_date: soon })).json();
  await s.app.worker.tick();
  assert.equal(s.app.repo.postById(b.job_id).status, 'scheduled', 'not due yet');
  await new Promise((r) => setTimeout(r, 350));
  await s.app.worker.tick();
  assert.equal(s.app.repo.postById(b.job_id).status, 'completed');
});

test('partial failure, retry, and signed webhook delivery', async (t) => {
  let failBluesky = true;
  const hooks = [];
  const flaky = {
    name: 'flaky',
    connectFields: [],
    async verify() {
      return { handle: 'flaky' };
    },
    async publish() {
      if (failBluesky) throw new Error('rate limited');
      return { platformPostId: 'b1', url: 'https://bsky.app/x' };
    },
  };
  const s = await setup({
    driverOverrides: { bluesky: flaky },
    fetch: async (url, init) => {
      hooks.push({ url, init });
      return new Response('ok');
    },
  });
  t.after(s.close);
  await s.profileWith('me', ['x']);
  const { token } = (await s.api('POST', '/api/uploadposts/users/generate-jwt', { username: 'me' })).json();
  await s.app.inject({
    method: 'POST',
    url: '/connect/bluesky',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ token, driver: 'flaky' }).toString(),
  });
  const { secret } = (await s.api('POST', '/api/uploadposts/webhook', { url: 'https://hooks.example/vup' })).json();

  const res = (await s.api('POST', '/api/upload_text', { user: 'me', platform: ['x', 'bluesky'], title: 'hi' })).json();
  assert.equal(res.status, 'partial');
  assert.equal(res.success, false);
  assert.equal(res.results.bluesky.error, 'rate limited');
  assert.equal(res.results.x.status, 'success');

  await new Promise((r) => setImmediate(r));
  assert.equal(hooks.length, 1);
  const { init } = hooks[0];
  const expected = crypto.createHmac('sha256', secret).update(init.body).digest('hex');
  assert.equal(init.headers['x-vup-signature'], `sha256=${expected}`);
  assert.equal(JSON.parse(init.body).data.status, 'partial');

  failBluesky = false;
  const xPostId = res.results.x.post_id;
  assert.equal((await s.api('POST', `/api/uploadposts/retry/${res.request_id}`)).statusCode, 202);
  await s.app.worker.tick();
  const after = (await s.api('GET', `/api/uploadposts/status?request_id=${res.request_id}`)).json();
  assert.equal(after.status, 'completed');
  assert.equal(after.results.x.post_id, xPostId, 'successful platforms are not re-published');
});

test('plans: free tier blocks TikTok and enforces the monthly quota', async (t) => {
  const s = await setup({ plan: 'free' });
  t.after(s.close);
  await s.profileWith('me', ['tiktok', 'x']);
  const tiktok = await s.api('POST', '/api/upload', { user: 'me', platform: 'tiktok', video: 'https://cdn.example/v.mp4' });
  assert.equal(tiktok.statusCode, 403);
  for (let i = 0; i < 10; i++) {
    assert.equal((await s.api('POST', '/api/upload_text', { user: 'me', platform: 'x', title: `n${i}` })).statusCode, 200);
  }
  assert.equal((await s.api('POST', '/api/upload_text', { user: 'me', platform: 'x', title: 'over' })).statusCode, 429);
  const me = (await s.api('GET', '/api/uploadposts/me')).json();
  assert.equal(me.usage.uploads_this_month, 10);
});

test('accounts cannot see each other’s posts', async (t) => {
  const s = await setup();
  t.after(s.close);
  await s.profileWith('me', ['x']);
  const post = (await s.api('POST', '/api/upload_text', { user: 'me', platform: 'x', title: 'mine' })).json();
  const other = s.app.repo.createAccount({ name: 'other' });
  const res = await s.app.inject({
    method: 'GET',
    url: `/api/uploadposts/status?request_id=${post.request_id}`,
    headers: { authorization: `Apikey ${other.apiKey}` },
  });
  assert.equal(res.statusCode, 404);
});
