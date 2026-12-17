// Statistics and comments for a published post, against a running server.
//
//   npm run engage -- --key K --request <request_id>                      refresh + show stats
//   npm run engage -- --key K --request <id> --comments youtube           list comments
//   npm run engage -- --key K --request <id> --platform youtube --reply <comment_id> --text "Thanks!"
import { loadConfig } from '../src/config.js';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const die = (msg) => {
  console.error(msg);
  process.exit(2);
};
const config = loadConfig();
const base = (opt('url') ?? `http://localhost:${config.port}`).replace(/\/$/, '');
const key = opt('key') ?? process.env.VUP_API_KEY;
const id = opt('request');
if (!key || !id) die('usage: npm run engage -- --key <API key> --request <request_id> [--comments <platform> | --platform <p> --reply <comment_id> --text <text>]');
const headers = { authorization: `Apikey ${key}`, 'content-type': 'application/json' };
const call = async (method, path, body) => {
  const res = await fetch(`${base}${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  const json = await res.json();
  if (!res.ok) die(`HTTP ${res.status}: ${json.error}`);
  return json;
};
const fmt = (m) =>
  m ? ['views', 'likes', 'comments', 'shares', 'saves'].map((k) => `${k} ${m[k] ?? '–'}`).join(' · ') : 'no data yet';

if (opt('reply')) {
  const platform = opt('platform') ?? die('--platform is required with --reply');
  const text = opt('text') ?? die('--text is required with --reply');
  const r = await call('POST', `/api/uploadposts/comments/${id}/reply`, { platform, comment_id: opt('reply'), text });
  console.log(`Replied on ${platform}: reply id ${r.reply_id}`);
} else if (opt('comments')) {
  const platform = opt('comments');
  let cursor = '';
  for (let page = 0; page < 5; page++) {
    const r = await call('GET', `/api/uploadposts/comments/${id}?platform=${platform}&limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const c of r.comments) {
      console.log(`[${c.id}] ${c.author ?? '?'} (${c.created_at}): ${c.text}`);
      for (const rep of c.replies ?? []) console.log(`    ↳ [${rep.id}] ${rep.author ?? '?'}: ${rep.text}`);
    }
    if (!r.next_cursor) break;
    cursor = r.next_cursor;
  }
} else {
  const r = await call('GET', `/api/uploadposts/analytics/${id}?refresh=true`);
  console.log(`${r.title ?? r.request_id} (published ${r.created_at})`);
  for (const [p, v] of Object.entries(r.platforms)) {
    console.log(`  ${p.padEnd(10)} ${fmt(v.metrics)}${v.last_error ? `\n             ⚠ ${v.last_error.message}` : ''}`);
  }
}
