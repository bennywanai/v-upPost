import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setup } from './helpers.js';

test('URL guard: media and webhook URLs on private networks are refused', async (t) => {
  const s = await setup({ config: { allowPrivateUrls: false } });
  t.after(s.close);
  await s.profileWith('me', ['x']);
  for (const url of ['http://127.0.0.1/v.mp4', 'http://169.254.169.254/latest/meta-data', 'http://localhost:8080/a.mp4', 'http://[::1]/v.mp4']) {
    const res = await s.api('POST', '/api/upload', { user: 'me', platform: 'x', video: url });
    assert.equal(res.statusCode, 400, url);
    assert.match(res.json().error, /private or local network/);
  }
  const hook = await s.api('POST', '/api/uploadposts/webhook', { url: 'http://10.0.0.5/hook' });
  assert.equal(hook.statusCode, 400);
  const unresolvable = await s.api('POST', '/api/upload', { user: 'me', platform: 'x', video: 'https://no-such-host.invalid/v.mp4' });
  assert.match(unresolvable.json().error, /cannot resolve host/);
});

test('media retention: files of finished posts are deleted; retry then refuses', async (t) => {
  const s = await setup({ config: { mediaRetentionHours: 0, mediaRetentionDays: 0 } });
  t.after(s.close);
  await s.profileWith('me', ['x', 'threads']);
  const form = (caption) => {
    const f = new FormData();
    f.append('user', 'me');
    f.append('platform[]', 'x');
    f.append('description', caption);
    f.append('photos[]', new Blob([Buffer.from('img')], { type: 'image/jpeg' }), 'a.jpg');
    return f;
  };
  const ok = (await s.app.inject({ method: 'POST', url: '/api/upload_photos', headers: s.auth, payload: form('fine') })).json();
  const bad = (await s.app.inject({ method: 'POST', url: '/api/upload_photos', headers: s.auth, payload: form('x #mockfail') })).json();
  assert.equal(ok.status, 'completed');
  assert.equal(bad.status, 'failed');
  const files = [ok, bad].map((p) => s.app.repo.postById(p.request_id).media[0].path);
  assert.ok(files.every((f) => fs.existsSync(f)));

  await new Promise((r) => setTimeout(r, 5));
  assert.equal(s.app.worker.cleanupTick(), 2);
  assert.ok(files.every((f) => !fs.existsSync(f)), 'files deleted');
  assert.equal(s.app.worker.cleanupTick(), 0, 'each post is purged once');

  const retry = await s.api('POST', `/api/uploadposts/retry/${bad.request_id}`);
  assert.equal(retry.statusCode, 409);
  assert.match(retry.json().error, /media .* has been deleted/);
});

test('migration: a database from an earlier version gains new columns', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { openDb } = await import('../src/db.js');
  const os = await import('node:os');
  const path = await import('node:path');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vup-mig-')), 'old.db');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE posts (id TEXT PRIMARY KEY, account_id INTEGER, profile_id INTEGER, type TEXT, title TEXT,
    description TEXT, media TEXT, options TEXT, platforms TEXT, status TEXT, scheduled_at TEXT, created_at TEXT, updated_at TEXT)`);
  old.close();
  const db = openDb(file);
  assert.ok(db.prepare('PRAGMA table_info(posts)').all().some((c) => c.name === 'media_purged_at'));
  db.close();
});

test('input checks: time zones, repeated fields, platform rules', async (t) => {
  const s = await setup();
  t.after(s.close);
  await s.profileWith('me', ['x', 'youtube', 'tiktok', 'instagram']);
  const later = new Date(Date.now() + 86_400_000).toISOString();

  const noZone = await s.api('POST', '/api/upload_text', { user: 'me', platform: 'x', title: 'a', scheduled_date: later.slice(0, 19) });
  assert.equal(noZone.statusCode, 400);
  assert.match(noZone.json().error, /time zone/);
  const zoned = await s.api('POST', '/api/upload_text', { user: 'me', platform: 'x', title: 'a', scheduled_date: later });
  assert.equal(zoned.statusCode, 202, zoned.body);

  assert.equal((await s.api('POST', '/api/upload_text', { user: ['me', 'me'], platform: 'x', title: 'a' })).statusCode, 400);
  assert.equal((await s.api('GET', '/api/uploadposts/history?limit=1&limit=2')).statusCode, 400);

  const video = 'https://cdn.example/v.mp4';
  const yt = (extra) => s.api('POST', '/api/upload', { user: 'me', platform: 'youtube', video, title: 'ok', ...extra });
  assert.match((await yt({ description: '中'.repeat(1700) })).json().details.join(), /5000 bytes/);
  assert.match((await yt({ title: 'a <b>' })).json().details.join(), /< or >/);

  const tk = await s.api('POST', '/api/upload', { user: 'me', platform: 'tiktok', video, description: '😀'.repeat(1101) });
  assert.match(tk.json().details.join(), /tiktok: caption exceeds 2200/);

  const ig = await s.api('POST', '/api/upload_photos', { user: 'me', platform: ['instagram', 'tiktok'], photos: ['https://cdn.example/a.png'] });
  const details = ig.json().details.join('\n');
  assert.match(details, /instagram: photos must be image\/jpeg/);
  assert.match(details, /tiktok: photos must be image\/jpeg or image\/webp/);
});

test('unused uploaded files are deleted; disconnect respects the link', async (t) => {
  const s = await setup();
  t.after(s.close);
  await s.profileWith('me', ['x']);
  const f = new FormData();
  f.append('user', 'me');
  f.append('platform[]', 'x');
  f.append('title', 'hi');
  f.append('video', new Blob([Buffer.from('v')], { type: 'video/mp4' }), 'stray.mp4');
  const res = await s.app.inject({ method: 'POST', url: '/api/upload_text', headers: s.auth, payload: f });
  assert.equal(res.statusCode, 200, res.body);
  const left = fs.readdirSync(`${s.app.config.dataDir}/media`);
  assert.deepEqual(left, [], 'stray upload removed');

  const { token } = (await s.api('POST', '/api/uploadposts/users/generate-jwt', { username: 'me', platforms: ['tiktok'] })).json();
  const dc = await s.app.inject({
    method: 'POST',
    url: '/connect/x/disconnect',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ token }).toString(),
  });
  assert.equal(dc.statusCode, 400);
  assert.equal((await s.api('GET', '/api/uploadposts/users')).json().profiles[0].social_accounts.x?.handle, 'x_handle');
});
