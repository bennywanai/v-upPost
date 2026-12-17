import path from 'node:path';
import crypto from 'node:crypto';

export const PLANS = {
  free: { uploads_per_month: 10, profiles: 2, platforms_blocked: ['tiktok'] },
  basic: { uploads_per_month: 1000, profiles: 5, platforms_blocked: [] },
  pro: { uploads_per_month: 10000, profiles: 50, platforms_blocked: [] },
  business: { uploads_per_month: Infinity, profiles: Infinity, platforms_blocked: [] },
};

const pair = (id, secret) => (id && secret ? { id, secret } : null);

export function loadConfig(overrides = {}) {
  const env = process.env;
  const port = Number(env.PORT ?? 3000);
  const cfg = {
    port,
    host: env.HOST ?? '0.0.0.0',
    dataDir: path.resolve(env.DATA_DIR ?? './data'),
    publicUrl: (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/$/, ''),
    jwtSecret: env.JWT_SECRET ?? null,
    // mock: platforms without real credentials are simulated; live: they fail.
    publishMode: env.PUBLISH_MODE ?? 'mock',
    workerIntervalMs: Number(env.WORKER_INTERVAL_MS ?? 2000),
    workerConcurrency: Number(env.WORKER_CONCURRENCY ?? 4),
    // Stats of published posts are refreshed this often, for posts up to this many days old.
    metricsRefreshMinutes: Number(env.METRICS_REFRESH_MINUTES ?? 60),
    metricsMaxAgeDays: Number(env.METRICS_MAX_AGE_DAYS ?? 30),
    // Uploaded files are deleted this long after a post finished (completed or cancelled),
    // and after mediaRetentionDays for failed/partial posts (kept that long for retries).
    mediaRetentionHours: Number(env.MEDIA_RETENTION_HOURS ?? 24),
    mediaRetentionDays: Number(env.MEDIA_RETENTION_DAYS ?? 7),
    // Development only: allow media/webhook URLs on localhost or private networks.
    allowPrivateUrls: env.ALLOW_PRIVATE_URLS === 'true',
    maxUploadBytes: Number(env.MAX_UPLOAD_BYTES ?? 2 * 1024 ** 3),
    // Encrypts OAuth tokens at rest. Strongly recommended once real accounts are connected.
    encryptionKey: env.ENCRYPTION_KEY ?? null,
    oauth: {
      // GOOGLE_CLIENT_AUTH=basic sends the client secret as HTTP Basic auth; with
      // no GOOGLE_CLIENT_SECRET it is left to an outbound proxy/gateway to add.
      youtube:
        env.GOOGLE_CLIENT_ID && (env.GOOGLE_CLIENT_SECRET || env.GOOGLE_CLIENT_AUTH === 'basic')
          ? { id: env.GOOGLE_CLIENT_ID, secret: env.GOOGLE_CLIENT_SECRET ?? null, clientAuth: env.GOOGLE_CLIENT_AUTH ?? 'body' }
          : null,
      tiktok: pair(env.TIKTOK_CLIENT_KEY, env.TIKTOK_CLIENT_SECRET),
      facebook: pair(env.FACEBOOK_APP_ID, env.FACEBOOK_APP_SECRET),
      instagram: pair(env.INSTAGRAM_APP_ID, env.INSTAGRAM_APP_SECRET),
      threads: pair(env.THREADS_APP_ID, env.THREADS_APP_SECRET),
    },
    metaGraphVersion: env.META_GRAPH_VERSION ?? 'v23.0',
    ...overrides,
  };
  if (!cfg.jwtSecret) {
    cfg.jwtSecret = crypto.randomBytes(32).toString('hex');
    cfg.jwtSecretEphemeral = true;
  }
  return cfg;
}
