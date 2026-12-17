import { loadConfig } from './config.js';
import { buildApp } from './app.js';

const config = loadConfig();
if (config.jwtSecretEphemeral) {
  console.warn('JWT_SECRET is not set: using a random one, so connect links stop working on restart.');
}
const app = buildApp(config, { logger: true });
await app.listen({ port: config.port, host: config.host });
app.worker.start();

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await app.close();
    process.exit(0);
  });
}
