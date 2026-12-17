// Connect an OAuth account from the command line, for servers the browser cannot reach.
//
//   npm run connect -- start <platform> <profile> [--account <id>]
//       prints the platform's sign-in link
//   npm run connect -- finish '<URL the browser was redirected to>'
//       completes the connection (the page itself may fail to load; only its URL matters)
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/app.js';
import { signJwt } from '../src/jwt.js';

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest.splice(i, 2)[1] : undefined;
};
const die = (msg) => {
  console.error(msg);
  process.exit(1);
};

const config = loadConfig();
if (config.jwtSecretEphemeral) die('Set JWT_SECRET (in .env) so the sign-in started here can be finished later.');
const app = buildApp(config);
await app.ready();

try {
  if (cmd === 'start') {
    const accountId = flag('account');
    const [platform, username] = rest;
    if (!platform || !username) die('usage: npm run connect -- start <platform> <profile> [--account <id>]');
    let profiles = app.repo.profilesByName(username);
    if (accountId) profiles = profiles.filter((p) => p.account_id === Number(accountId));
    if (!profiles.length) die(`profile "${username}" not found (create it with POST /api/uploadposts/users)`);
    if (profiles.length > 1) die(`several accounts have a profile "${username}": add --account <id>`);
    const connectToken = signJwt({ pid: profiles[0].id, pl: [platform] }, config.jwtSecret, 3600);
    const { url } = app.oauth.start({ platform, connectToken });
    console.log(`1. Open this link in your browser and approve access (valid for 10 minutes):\n\n${url}\n`);
    console.log(`2. The browser then goes to ${app.oauth.redirectUriFor(platform)}?... — that page may not load.`);
    console.log(`   Copy the full address from the address bar and run:\n\n   npm run connect -- finish '<that address>'\n`);
  } else if (cmd === 'finish') {
    const raw = rest[0];
    if (!raw) die("usage: npm run connect -- finish '<redirected URL>'");
    const url = new URL(raw);
    const platform = /^\/oauth\/([a-z_]+)\/callback$/.exec(url.pathname)?.[1];
    if (!platform) die('that does not look like an OAuth callback URL (expected /oauth/<platform>/callback?...)');
    const q = url.searchParams;
    const row = app.oauth.takeState(platform, q.get('state'));
    if (!row) die('this sign-in expired or was already used; run "start" again');
    const { profile, handle } = await app.oauth.complete(row, {
      code: q.get('code'),
      error: q.get('error'),
      errorDescription: q.get('error_description') ?? q.get('error_reason'),
    });
    console.log(`Connected ${platform} account ${handle} to profile "${profile.username}".`);
  } else {
    die('usage: npm run connect -- start <platform> <profile> | finish <url>');
  }
} catch (err) {
  console.error(`Failed: ${err.message}`);
  process.exitCode = 1;
} finally {
  await app.close();
}
