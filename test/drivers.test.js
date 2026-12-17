import { test } from 'node:test';
import assert from 'node:assert/strict';
import { telegramDriver } from '../src/platforms/telegram.js';
import { blueskyDriver } from '../src/platforms/bluesky.js';
import { signJwt, verifyJwt } from '../src/jwt.js';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('telegram: text, single photo and media group map to the right Bot API calls', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    if (!init?.method) return new Response(new Blob(['img'], { type: 'image/jpeg' }));
    calls.push({ method: url.split('/').pop(), body: init.body });
    const msg = { message_id: 7, chat: { username: 'chan' } };
    return json({ ok: true, result: url.endsWith('sendMediaGroup') ? [msg, msg] : msg });
  };
  const d = telegramDriver({ fetch });
  const creds = { bot_token: 'T', chat_id: '@chan' };

  const out = await d.publish({ post: { type: 'text' }, caption: 'hi', media: [], credentials: creds });
  assert.deepEqual(out, { platformPostId: '7', url: 'https://t.me/chan/7' });
  assert.equal(calls[0].method, 'sendMessage');
  assert.equal(calls[0].body.get('text'), 'hi');

  const photo = { kind: 'photo', url: 'https://cdn/x.jpg', filename: 'x.jpg' };
  await d.publish({ post: { type: 'photo' }, caption: 'c', media: [photo], credentials: creds });
  assert.equal(calls[1].method, 'sendPhoto');
  assert.equal(calls[1].body.get('caption'), 'c');

  await d.publish({ post: { type: 'photo' }, caption: 'c', media: [photo, photo], credentials: creds });
  assert.equal(calls[2].method, 'sendMediaGroup');
  const group = JSON.parse(calls[2].body.get('media'));
  assert.deepEqual(group.map((g) => g.media), ['attach://f0', 'attach://f1']);
  assert.equal(group[0].caption, 'c');
});

test('telegram: API errors surface as failures', async () => {
  const d = telegramDriver({ fetch: async () => json({ ok: false, description: 'chat not found' }, 400) });
  await assert.rejects(
    d.publish({ post: { type: 'text' }, caption: 'x', media: [], credentials: { bot_token: 'T', chat_id: '1' } }),
    /chat not found/,
  );
});

test('bluesky: logs in, uploads images, creates a post record', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    if (!init?.method) return new Response(new Blob(['img'], { type: 'image/png' }));
    const method = url.split('/xrpc/')[1];
    calls.push({ method, init });
    if (method === 'com.atproto.server.createSession') return json({ accessJwt: 'jwt', did: 'did:plc:1', handle: 'me.bsky.social' });
    if (method === 'com.atproto.repo.uploadBlob') return json({ blob: { ref: 'b' } });
    return json({ uri: 'at://did:plc:1/app.bsky.feed.post/abc', cid: 'c' });
  };
  const d = blueskyDriver({ fetch });
  const out = await d.publish({
    caption: 'hello',
    media: [{ kind: 'photo', url: 'https://cdn/a.png' }],
    credentials: { identifier: 'me.bsky.social', app_password: 'pw' },
  });
  assert.equal(out.url, 'https://bsky.app/profile/me.bsky.social/post/abc');
  assert.deepEqual(calls.map((c) => c.method), [
    'com.atproto.server.createSession',
    'com.atproto.repo.uploadBlob',
    'com.atproto.repo.createRecord',
  ]);
  const record = JSON.parse(calls[2].init.body).record;
  assert.equal(record.text, 'hello');
  assert.deepEqual(record.embed.images[0].image, { ref: 'b' });
  assert.equal(calls[2].init.headers.authorization, 'Bearer jwt');
});

test('jwt: round-trips, rejects expired and wrong-secret tokens', () => {
  const t = signJwt({ pid: 1 }, 's');
  assert.equal(verifyJwt(t, 's').pid, 1);
  assert.equal(verifyJwt(t, 'other'), null);
  assert.equal(verifyJwt(signJwt({ pid: 1 }, 's', -10), 's'), null);
  assert.equal(verifyJwt('garbage', 's'), null);
});
