import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

export async function setup({ plan = 'pro', fetch, driverOverrides, config: extraConfig = {} } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vup-test-'));
  const config = loadConfig({
    dataDir,
    dbFile: ':memory:',
    publicUrl: 'http://test.local',
    jwtSecret: 'test-secret',
    publishMode: 'mock',
    workerIntervalMs: 60_000,
    // Tests use fake hosts such as cdn.example; the URL guard has its own test.
    allowPrivateUrls: true,
    ...extraConfig,
  });
  const app = buildApp(config, { fetch: fetch ?? (async () => new Response('{}')), driverOverrides });
  await app.ready();
  const { apiKey } = app.repo.createAccount({ name: 'test', plan });
  const auth = { authorization: `Apikey ${apiKey}` };

  const api = (method, url, body, headers = {}) =>
    app.inject({ method, url, headers: { ...auth, ...headers }, ...(body !== undefined ? { payload: body } : {}) });

  /** Creates a profile and connects the given platforms through the hosted page. */
  async function profileWith(username, platforms, driver = 'mock', extra = {}) {
    await api('POST', '/api/uploadposts/users', { username });
    const { token } = (await api('POST', '/api/uploadposts/users/generate-jwt', { username })).json();
    for (const p of platforms) {
      const res = await app.inject({
        method: 'POST',
        url: `/connect/${p}`,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({ token, driver, handle: `${p}_handle`, ...extra }).toString(),
      });
      if (res.statusCode !== 303) throw new Error(`connect ${p} failed: ${res.statusCode} ${res.body}`);
    }
    return token;
  }

  return {
    app,
    api,
    apiKey,
    auth,
    profileWith,
    async close() {
      await app.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
