import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setup } from './helpers.js';
import { fakeFetch } from './fakeFetch.js';

function googleFake() {
  return fakeFetch([
    ['POST', 'https://oauth2.googleapis.com/token', { access_token: 'at', refresh_token: 'rt', expires_in: 3600 }],
    ['GET', 'https://www.googleapis.com/youtube/v3/channels', { items: [{ id: 'UC1', snippet: { title: 'Chan', customUrl: '@chan' } }] }],
    ['POST', 'https://www.googleapis.com/upload/youtube/v3/videos', new Response('', { headers: { location: 'https://upload.example/s' } })],
    ['PUT', 'https://upload.example/s', { id: 'yt1' }],
    ['GET', 'https://cdn.example/', () => new Response(new Blob([Buffer.alloc(10)], { type: 'video/mp4' }))],
  ]);
}

async function startOauth(s, token) {
  const res = await s.app.inject({ method: 'GET', url: `/oauth/youtube/start?token=${encodeURIComponent(token)}` });
  assert.equal(res.statusCode, 302, res.body);
  const loc = new URL(res.headers.location);
  const cookie = res.headers['set-cookie'];
  return { loc, state: loc.searchParams.get('state'), cookie: cookie.split(';')[0] };
}

test('oauth: full YouTube connect flow, encrypted token storage, then publish', async (t) => {
  const f = googleFake();
  const s = await setup({ fetch: f, config: { oauth: { youtube: { id: 'cid', secret: 'sec' } }, encryptionKey: 'k'.repeat(32) } });
  t.after(s.close);
  await s.api('POST', '/api/uploadposts/users', { username: 'me' });
  const { token } = (await s.api('POST', '/api/uploadposts/users/generate-jwt', { username: 'me' })).json();

  const page = await s.app.inject({ method: 'GET', url: `/connect?token=${token}` });
  assert.match(page.body, /href="\/oauth\/youtube\/start\?token=/);
  const platforms = (await s.app.inject({ method: 'GET', url: '/api/platforms' })).json();
  assert.equal(platforms.find((p) => p.name === 'youtube').connect, 'oauth');

  const a = await startOauth(s, token);
  assert.equal(a.loc.origin + a.loc.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(a.loc.searchParams.get('redirect_uri'), 'http://test.local/oauth/youtube/callback');
  assert.equal(a.loc.searchParams.get('code_challenge_method'), 'S256');
  assert.match(a.cookie, /^vup_oauth=/);

  // Without the browser cookie the callback is refused (login CSRF), and the state is burned.
  const noCookie = await s.app.inject({ method: 'GET', url: `/oauth/youtube/callback?state=${a.state}&code=abc` });
  assert.equal(noCookie.statusCode, 400);

  const b = await startOauth(s, token);
  const cb = await s.app.inject({
    method: 'GET',
    url: `/oauth/youtube/callback?state=${b.state}&code=abc`,
    headers: { cookie: b.cookie },
  });
  assert.equal(cb.statusCode, 303, cb.body);
  assert.match(cb.headers.location, /ok=youtube/);

  // The PKCE verifier sent at exchange matches the challenge sent at authorize.
  const verifier = new URLSearchParams(f.find('POST', 'https://oauth2.googleapis.com/token')[0].init.body.toString()).get('code_verifier');
  assert.equal(crypto.createHash('sha256').update(verifier).digest('base64url'), b.loc.searchParams.get('code_challenge'));

  const replay = await s.app.inject({ method: 'GET', url: `/oauth/youtube/callback?state=${b.state}&code=abc`, headers: { cookie: b.cookie } });
  assert.equal(replay.statusCode, 400, 'state is single-use');

  const profile = (await s.api('GET', '/api/uploadposts/users/me')).json().profile;
  assert.deepEqual(profile.social_accounts.youtube.handle, '@chan');
  assert.equal(profile.social_accounts.youtube.driver, 'youtube');
  const raw = s.app.repo.db.prepare('SELECT credentials FROM social_accounts').get().credentials;
  assert.match(raw, /^enc:v1:/);
  assert.ok(!raw.includes('"refresh_token"'), 'no plaintext JSON in the stored value');

  const res = await s.api('POST', '/api/upload', { user: 'me', platform: 'youtube', title: 'T', video: 'https://cdn.example/v.mp4' });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().status, 'completed');
  assert.equal(res.json().results.youtube.url, 'https://www.youtube.com/watch?v=yt1');
  assert.equal(f.find('PUT', 'https://upload.example/s')[0].init.headers.authorization, 'Bearer at');
});

test('oauth: provider errors are shown on the connect page', async (t) => {
  const s = await setup({ fetch: googleFake(), config: { oauth: { youtube: { id: 'cid', secret: 'sec' } } } });
  t.after(s.close);
  await s.api('POST', '/api/uploadposts/users', { username: 'me' });
  const { token } = (await s.api('POST', '/api/uploadposts/users/generate-jwt', { username: 'me', platforms: ['youtube'] })).json();
  const a = await startOauth(s, token);
  const res = await s.app.inject({
    method: 'GET',
    url: `/oauth/youtube/callback?state=${a.state}&error=access_denied&error_description=User+said+no`,
    headers: { cookie: a.cookie },
  });
  assert.equal(res.statusCode, 400);
  assert.match(res.body, /youtube: User said no/);

  const scoped = await s.api('POST', '/api/uploadposts/users/generate-jwt', { username: 'me', platforms: ['x'] });
  const out = await s.app.inject({ method: 'GET', url: `/oauth/youtube/start?token=${scoped.json().token}` });
  assert.equal(out.statusCode, 400, 'link scoped to other platforms');
  const tk = await s.app.inject({ method: 'GET', url: `/oauth/tiktok/start?token=${token}` });
  assert.equal(tk.statusCode, 400, 'tiktok not configured / not in scope');
});

test('media: uploaded files are served for URL-pulling platforms, but not with a localhost PUBLIC_URL', async (t) => {
  let seenUrl = null;
  const pulling = {
    name: 'pull',
    connectFields: [],
    async verify() {
      return { handle: 'h' };
    },
    async publish({ media, mediaUrl }) {
      seenUrl = mediaUrl(media[0]);
      return { platformPostId: '1', url: null };
    },
  };
  for (const publicUrl of ['https://vup.example', 'http://localhost:3000']) {
    seenUrl = null;
    const s = await setup({ driverOverrides: { instagram: pulling }, config: { publicUrl } });
    t.after(s.close);
    await s.api('POST', '/api/uploadposts/users', { username: 'me' });
    const { token } = (await s.api('POST', '/api/uploadposts/users/generate-jwt', { username: 'me' })).json();
    await s.app.inject({
      method: 'POST',
      url: '/connect/instagram',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ token, driver: 'pull' }).toString(),
    });
    const form = new FormData();
    form.append('user', 'me');
    form.append('platform[]', 'instagram');
    form.append('photos[]', new Blob([Buffer.from('jpegbytes')], { type: 'image/jpeg' }), 'a.jpg');
    const res = (await s.app.inject({ method: 'POST', url: '/api/upload_photos', headers: s.auth, payload: form })).json();

    if (publicUrl.startsWith('https')) {
      assert.equal(res.status, 'completed');
      assert.match(seenUrl, /^https:\/\/vup\.example\/media\/[0-9a-f-]{36}\.jpg$/);
      const served = await s.app.inject({ method: 'GET', url: new URL(seenUrl).pathname });
      assert.equal(served.statusCode, 200);
      assert.equal(served.headers['content-type'], 'image/jpeg');
      assert.equal(served.body, 'jpegbytes');
      assert.equal((await s.app.inject({ method: 'GET', url: '/media/..%2Fv-uppost.db' })).statusCode, 404);
    } else {
      assert.equal(res.status, 'failed');
      assert.match(res.results.instagram.error, /PUBLIC_URL/);
    }
  }
});

test('secret box: credentials written without a key stay readable; encrypted ones need the key', async () => {
  const { openDb, createRepo } = await import('../src/db.js');
  const { createSecretBox } = await import('../src/secretBox.js');
  const db = openDb(':memory:');
  const plain = createRepo(db);
  const acct = plain.createAccount({ name: 'a' });
  const p = plain.createProfile(acct.id, 'p');
  plain.upsertSocialAccount({ profileId: p.id, platform: 'x', driver: 'mock', credentials: { t: 1 } });
  const sealed = createRepo(db, { box: createSecretBox('key') });
  assert.deepEqual(sealed.socialAccounts(p.id)[0].credentials, { t: 1 });
  sealed.updateCredentials(sealed.socialAccounts(p.id)[0].id, { t: 2 });
  assert.deepEqual(sealed.socialAccounts(p.id)[0].credentials, { t: 2 });
  assert.throws(() => plain.socialAccounts(p.id), /ENCRYPTION_KEY/);
  assert.throws(() => createRepo(db, { box: createSecretBox('wrong') }).socialAccounts(p.id));
  db.close();
});
