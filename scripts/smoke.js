// Real end-to-end publish test against a running server.
//
//   npm run smoke -- --key <API key> --user <profile> --platform youtube[,tiktok,...]
//                    [--type video|photo|text] [--video f.mp4] [--photo a.jpg --photo b.jpg]
//                    [--url http://localhost:3000] [--option youtube_privacy_status=private]
//
// Without media flags it generates test media with ffmpeg. Exits non-zero unless
// every platform succeeds.
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { makeTestMedia } from './test-media.js';

const args = process.argv.slice(2);
const many = (name) => args.flatMap((a, i) => (a === `--${name}` ? [args[i + 1]] : []));
const one = (name, dflt) => many(name).at(-1) ?? dflt;
const die = (msg) => {
  console.error(msg);
  process.exit(2);
};

const config = loadConfig();
const base = one('url', `http://localhost:${config.port}`).replace(/\/$/, '');
const key = one('key', process.env.VUP_API_KEY);
const user = one('user');
const platforms = many('platform').flatMap((p) => p.split(','));
const type = one('type', 'video');
if (!key || !user || !platforms.length) die('usage: npm run smoke -- --key <API key> --user <profile> --platform <p>[,<p>]');

const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
const form = new FormData();
form.set('user', user);
for (const p of platforms) form.append('platform[]', p);
form.set('title', `v-upPost test ${stamp}`);
form.set('description', `Automated test post from v-upPost (${stamp}). Safe to delete.`);
form.set('async_upload', 'true');
for (const o of many('option')) {
  const [k, ...v] = o.split('=');
  form.set(k, v.join('='));
}

const media = !one('video') && !many('photo').length && type !== 'text' ? makeTestMedia(path.join(config.dataDir, 'test-media')) : null;
const attach = async (field, file, mime) => form.append(field, await fs.openAsBlob(file, { type: mime }), path.basename(file));
let endpoint = '/api/upload';
if (type === 'video') {
  await attach('video', one('video', media?.video), 'video/mp4');
} else if (type === 'photo') {
  endpoint = '/api/upload_photos';
  for (const f of many('photo').length ? many('photo') : media.photos) await attach('photos[]', f, 'image/jpeg');
} else if (type === 'text') {
  endpoint = '/api/upload_text';
} else die('--type must be video, photo or text');

const headers = { authorization: `Apikey ${key}` };
console.log(`POST ${base}${endpoint} → ${platforms.join(', ')} (${type})`);
const res = await fetch(`${base}${endpoint}`, { method: 'POST', headers, body: form });
const created = await res.json();
if (!res.ok) die(`rejected (HTTP ${res.status}): ${created.error}${created.details ? `\n  - ${created.details.join('\n  - ')}` : ''}`);
console.log(`request_id ${created.request_id}, waiting for the platforms…`);

const deadline = Date.now() + Number(one('timeout', 15 * 60)) * 1000;
let status;
for (;;) {
  status = await (await fetch(`${base}/api/uploadposts/status?request_id=${created.request_id}`, { headers })).json();
  if (!['queued', 'processing', 'scheduled'].includes(status.status) || Date.now() > deadline) break;
  await new Promise((r) => setTimeout(r, 3000));
}
console.log(`\nstatus: ${status.status}`);
for (const [p, r] of Object.entries(status.results ?? {})) {
  console.log(`  ${r.status === 'success' ? '✔' : '✘'} ${p}: ${r.status === 'success' ? (r.url ?? `id ${r.post_id}`) : r.error ?? r.status}`);
}
process.exit(status.status === 'completed' ? 0 : 1);
