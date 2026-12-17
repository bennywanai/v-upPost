// Checks configuration for real publishing and prints what still needs doing.
//   npm run doctor            offline checks
//   npm run doctor -- --network   also checks the provider APIs are reachable
import { execFileSync } from 'node:child_process';
import { loadConfig } from '../src/config.js';

const config = loadConfig();
const ok = (b) => (b ? '✔' : '✘');
const warn = [];
const host = new URL(config.publicUrl).hostname;
const isLocal = ['localhost', '127.0.0.1', '0.0.0.0', '[::1]'].includes(host) || host.endsWith('.localhost');

console.log('General');
console.log(`  ${ok(!config.jwtSecretEphemeral)} JWT_SECRET ${config.jwtSecretEphemeral ? 'not set (connect links break on restart; CLI connect will refuse)' : 'set'}`);
console.log(`  ${ok(!!config.encryptionKey)} ENCRYPTION_KEY ${config.encryptionKey ? 'set' : 'not set: OAuth tokens would be stored in plain text'}`);
console.log(`  ${ok(!isLocal)} PUBLIC_URL ${config.publicUrl}${isLocal ? ' (local: fine for YouTube/Facebook; Instagram, Threads and TikTok photo posts need a public HTTPS URL)' : ''}`);
console.log(`    PUBLISH_MODE=${config.publishMode}${config.publishMode === 'mock' ? ' (simulated "connect" buttons are shown; use live in production)' : ''}`);
let ffmpeg = true;
try {
  execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
} catch {
  ffmpeg = false;
}
console.log(`  ${ok(ffmpeg)} ffmpeg ${ffmpeg ? 'found (npm run smoke can generate test media)' : 'missing (pass --video/--photo to npm run smoke)'}`);

const ENV = {
  youtube: 'GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET (or GOOGLE_CLIENT_AUTH=basic)',
  tiktok: 'TIKTOK_CLIENT_KEY + TIKTOK_CLIENT_SECRET',
  facebook: 'FACEBOOK_APP_ID + FACEBOOK_APP_SECRET',
  instagram: 'INSTAGRAM_APP_ID + INSTAGRAM_APP_SECRET',
  threads: 'THREADS_APP_ID + THREADS_APP_SECRET',
};
const PULLS_MEDIA = { instagram: 'all posts', threads: 'image/video posts', tiktok: 'photo posts' };
console.log('\nOAuth platforms');
for (const [p, env] of Object.entries(ENV)) {
  const on = !!config.oauth[p];
  console.log(`  ${ok(on)} ${p.padEnd(9)} ${on ? 'configured' : `not configured: set ${env}`}`);
  if (on) {
    console.log(`      register redirect URI: ${config.publicUrl}/oauth/${p}/callback`);
    if (PULLS_MEDIA[p] && isLocal) warn.push(`${p}: ${PULLS_MEDIA[p]} need a public PUBLIC_URL`);
  }
}
if (config.oauth.youtube?.clientAuth === 'basic' && !config.oauth.youtube.secret) {
  console.log('      youtube: client secret expected to be added as HTTP Basic auth by an outbound proxy');
}

if (process.argv.includes('--network')) {
  console.log('\nNetwork (any HTTP answer counts as reachable)');
  const probes = {
    youtube: 'https://oauth2.googleapis.com/token',
    'youtube upload': 'https://www.googleapis.com/upload/youtube/v3/videos',
    tiktok: 'https://open.tiktokapis.com/v2/oauth/token/',
    facebook: 'https://graph.facebook.com/',
    instagram: 'https://graph.instagram.com/',
    'instagram token': 'https://api.instagram.com/oauth/access_token',
    threads: 'https://graph.threads.net/',
  };
  for (const [name, url] of Object.entries(probes)) {
    try {
      const r = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(8000) });
      console.log(`  ✔ ${name.padEnd(16)} HTTP ${r.status}`);
    } catch (err) {
      console.log(`  ✘ ${name.padEnd(16)} unreachable (${err.cause?.code ?? err.message})`);
      warn.push(`${name} API is not reachable from this machine`);
    }
  }
}

if (warn.length) console.log(`\nWarnings\n  - ${warn.join('\n  - ')}`);
