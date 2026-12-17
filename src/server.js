import { loadConfig } from './config.js';
import { buildApp } from './app.js';

const config = loadConfig();
if (config.jwtSecretEphemeral) {
  console.warn('JWT_SECRET is not set: using a random one, so connect links stop working on restart.');
}
// Query strings carry connect tokens and OAuth codes: keep them out of the logs.
const logger = { serializers: { req: (req) => ({ method: req.method, url: req.url.split('?')[0] }) } };
const app = buildApp(config, { logger });
const live = Object.entries(config.oauth).filter(([, v]) => v).map(([k]) => k);
app.log.info(`OAuth platforms enabled: ${live.join(', ') || 'none'}; ENCRYPTION_KEY ${config.encryptionKey ? 'set' : 'NOT set'}`);
await app.listen({ port: config.port, host: config.host });
app.worker.start();

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await app.close();
    process.exit(0);
  });
}
