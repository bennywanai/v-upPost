import { mediaBlob } from './media.js';
import { timeout } from './http.js';

/** Bluesky via AT Protocol XRPC. Credentials: { identifier, app_password, service? }. */
export function blueskyDriver({ fetch: fetchImpl = fetch } = {}) {
  async function xrpc(service, method, { token, json, blob } = {}) {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    let body;
    if (json) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(json);
    } else if (blob) {
      headers['content-type'] = blob.type || 'application/octet-stream';
      body = blob;
    }
    const res = await fetchImpl(`${service}/xrpc/${method}`, { method: 'POST', headers, body, signal: timeout(10 * 60_000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`bluesky ${method}: ${data.message ?? data.error ?? `HTTP ${res.status}`}`);
    return data;
  }

  const serviceOf = (c) => (c.service || 'https://bsky.social').replace(/\/$/, '');
  const login = (c) =>
    xrpc(serviceOf(c), 'com.atproto.server.createSession', {
      json: { identifier: c.identifier, password: c.app_password },
    });

  return {
    name: 'bluesky',
    connectFields: [
      { name: 'identifier', label: 'Handle (e.g. you.bsky.social)', type: 'text' },
      { name: 'app_password', label: 'App password', type: 'password' },
    ],
    async verify(credentials) {
      if (!credentials.identifier || !credentials.app_password) {
        throw new Error('identifier and app_password are required');
      }
      const session = await login(credentials);
      return { handle: session.handle };
    },
    async publish({ caption, media, credentials }) {
      const service = serviceOf(credentials);
      const session = await login(credentials);
      const record = { $type: 'app.bsky.feed.post', text: caption, createdAt: new Date().toISOString() };
      const photos = media.filter((m) => m.kind === 'photo');
      if (photos.length) {
        const images = [];
        for (const item of photos) {
          const { blob } = await xrpc(service, 'com.atproto.repo.uploadBlob', {
            token: session.accessJwt,
            blob: await mediaBlob(item, fetchImpl),
          });
          images.push({ alt: '', image: blob });
        }
        record.embed = { $type: 'app.bsky.embed.images', images };
      }
      const created = await xrpc(service, 'com.atproto.repo.createRecord', {
        token: session.accessJwt,
        json: { repo: session.did, collection: 'app.bsky.feed.post', record },
      });
      const rkey = created.uri.split('/').pop();
      return { platformPostId: created.uri, url: `https://bsky.app/profile/${session.handle}/post/${rkey}` };
    },
  };
}
