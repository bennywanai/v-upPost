// Usage: node scripts/create-account.js <name> [plan]
import path from 'node:path';
import { loadConfig, PLANS } from '../src/config.js';
import { openDb, createRepo } from '../src/db.js';

const [name, plan = 'free'] = process.argv.slice(2);
if (!name || !PLANS[plan]) {
  console.error(`usage: node scripts/create-account.js <name> [${Object.keys(PLANS).join('|')}]`);
  process.exit(1);
}
const config = loadConfig();
const repo = createRepo(openDb(path.join(config.dataDir, 'v-uppost.db')));
const acct = repo.createAccount({ name, plan });
console.log(`Account #${acct.id} "${name}" (${plan})`);
console.log(`API key (shown once): ${acct.apiKey}`);
