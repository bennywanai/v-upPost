import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';

import { PLANS } from './config.js';
import { openDb, createRepo } from './db.js';
import { signJwt } from './jwt.js';
import { createStorage } from './storage.js';
import { createDrivers } from './platforms/index.js';
import { PLATFORMS, PLATFORM_NAMES, validatePost } from './platforms/rules.js';
import { createPublisher, serializePost } from './publisher.js';
import { createWorker } from './worker.js';
import { renderConnectPage } from './connectPage.js';
import { createSecretBox } from './secretBox.js';
import { HttpError } from './errors.js';
import { createOauthFlow } from './oauthFlow.js';
import { createEngagement } from './engagement.js';
import { assertPublicUrl } from './netGuard.js';


const USERNAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const MEDIA_NAME_RE = /^[0-9a-f-]{36}(\.[a-z0-9]{1,7})?$/;
const MIME_BY_EXT = {
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.m4v': 'video/x-m4v',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
};
const isLocalHost = (h) => h === 'localhost' || h.endsWith('.localhost') || h === '[::1]' || /^127\./.test(h) || h === '0.0.0.0';
const isHttpUrl = (s) => {
  try {
    return ['http:', 'https:'].includes(new URL(s).protocol);
  } catch {
    return false;
  }
};
/** A single scalar input value as a string (or null); arrays and objects are a 400. */
const str = (v, name) => {
  if (v === undefined || v === null) return null;
  if (typeof v === 'object') throw new HttpError(400, `"${name}" must be a single value`);
  return String(v);
};
/** ISO-8601 date-time that states its time zone, so the server's own zone never matters. */
const ZONED_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;
const zonedDate = (v, name) => {
  const s = str(v, name);
  const d = new Date(s);
  if (!ZONED_ISO.test(s) || Number.isNaN(d.getTime())) {
    throw new HttpError(400, `${name} must be an ISO-8601 date-time with a time zone, e.g. 2026-12-20T09:00:00+08:00 or ...Z`);
  }
  return d;
};
const asList = (v) =>
  (v == null ? [] : Array.isArray(v) ? v : String(v).split(','))
    .map((s) => String(s).trim())
    .filter(Boolean);
const truthy = (v) => v === true || ['true', '1', 'yes', 'on'].includes(String(v).toLowerCase());
const monthStart = () => {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
};

/**
 * Builds the HTTP app plus its background worker. Dependencies are injectable so
 * tests can use an in-memory DB, a fake fetch and custom drivers.
 */
export function buildApp(config, { fetch: fetchImpl = fetch, driverOverrides, logger = false } = {}) {
  const db = openDb(config.dbFile ?? path.join(config.dataDir, 'v-uppost.db'));
  const repo = createRepo(db, { box: createSecretBox(config.encryptionKey) });
  const mediaDir = path.join(config.dataDir, 'media');
  const storage = createStorage(mediaDir);
  const drivers = createDrivers({
    publishMode: config.publishMode,
    fetch: fetchImpl,
    oauth: config.oauth ?? {},
    metaGraphVersion: config.metaGraphVersion,
    overrides: driverOverrides,
  });
  const publicHost = new URL(config.publicUrl).hostname;
  /** Public URL of a media item, for platforms that fetch media themselves (Instagram, Threads, TikTok photos). */
  const mediaUrl = (item) => {
    if (item.url) return item.url;
    if (isLocalHost(publicHost)) {
      throw new Error('this platform downloads media from a public URL: set PUBLIC_URL to an internet-reachable address');
    }
    return `${config.publicUrl}/media/${path.basename(item.path)}`;
  };
  const publisher = createPublisher({ repo, drivers, mediaUrl, fetch: fetchImpl });
  const engagement = createEngagement({ repo, drivers });
  const worker = createWorker({
    repo,
    publisher,
    engagement,
    intervalMs: config.workerIntervalMs,
    concurrency: config.workerConcurrency,
    metricsRefreshMinutes: config.metricsRefreshMinutes,
    metricsMaxAgeDays: config.metricsMaxAgeDays,
    purgeMedia: (post) => storage.remove(post.media),
    metricsPlatforms: PLATFORM_NAMES.filter((p) => drivers.available(p).some((d) => typeof d.metrics === 'function')),
    refreshTokens: async () => {
      for (const s of repo.allSocialAccounts()) {
        const driver = drivers.get(s.platform, s.driver);
        if (!driver?.keepAlive) continue;
        await driver
          .keepAlive({ credentials: s.credentials, saveCredentials: async (c) => repo.updateCredentials(s.id, c) })
          .catch((err) => app.log.warn({ platform: s.platform, err: err.message }, 'token refresh failed'));
      }
    },
    mediaRetentionHours: config.mediaRetentionHours,
    mediaRetentionDays: config.mediaRetentionDays,
  });

  const app = Fastify({ logger, bodyLimit: 1024 * 1024 });
  app.register(multipart, { limits: { fileSize: config.maxUploadBytes, files: 40 } });
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (req, body, done) =>
    done(null, Object.fromEntries(new URLSearchParams(body))),
  );
  app.decorate('repo', repo);
  app.decorate('worker', worker);
  app.decorate('config', config);
  app.decorate('drivers', drivers);
  app.addHook('onClose', async () => {
    await worker.stop();
    db.close();
  });

  app.setErrorHandler((err, req, reply) => {
    const status = err.statusCode ?? 500;
    // HttpErrors are deliberate (e.g. 501 unsupported, 502 platform error); anything else 5xx is a bug.
    const expose = status < 500 || err instanceof HttpError;
    if (!expose) req.log.error(err);
    reply.code(status).send({
      success: false,
      error: expose ? err.message : 'internal error',
      ...(err.details ? { details: err.details } : {}),
    });
  });

  // ---------- auth ----------
  async function auth(req) {
    const header = req.headers.authorization ?? '';
    const m = /^(?:apikey|bearer)\s+(\S+)$/i.exec(header);
    const account = m && repo.accountByKey(m[1]);
    if (!account) throw new HttpError(401, 'missing or invalid API key (use "Authorization: Apikey <key>")');
    req.account = account;
  }

  function requireProfile(account, username) {
    if (!username) throw new HttpError(400, '"user" is required');
    const profile = repo.profileByName(account.id, String(username));
    if (!profile) throw new HttpError(404, `profile "${username}" not found`);
    return profile;
  }

  /** Reads JSON or multipart input. Repeated / `name[]` fields become arrays; files are saved to disk. */
  async function readInput(req) {
    const fields = {};
    const files = [];
    const add = (rawKey, value) => {
      const key = rawKey.replace(/\[\]$/, '');
      if (key in fields) fields[key] = [].concat(fields[key], value);
      else fields[key] = rawKey.endsWith('[]') ? [].concat(value) : value;
    };
    if (req.isMultipart()) {
      try {
        for await (const part of req.parts()) {
          if (part.type === 'file') {
            if (!part.filename) {
              part.file.resume();
              continue;
            }
            files.push({ field: part.fieldname.replace(/\[\]$/, ''), ...(await storage.save(part)) });
          } else add(part.fieldname, part.value);
        }
      } catch (err) {
        storage.remove(files);
        throw err;
      }
    } else {
      for (const [k, v] of Object.entries(req.body ?? {})) add(k, v);
    }
    return { fields, files };
  }

  function kindOf(mime, field) {
    if (mime?.startsWith('video/')) return 'video';
    if (mime?.startsWith('image/')) return 'photo';
    return field === 'video' ? 'video' : 'photo';
  }

  function collectMedia(type, fields, files) {
    if (type === 'text') return [];
    const field = type === 'video' ? 'video' : 'photos';
    const media = files
      .filter((f) => f.field === field)
      .map((f) => ({ kind: kindOf(f.mime, field), path: f.path, filename: f.filename, mime: f.mime }));
    for (const url of asList(fields[field])) {
      if (!isHttpUrl(url)) throw new HttpError(400, `${field}: "${url}" is not an http(s) URL`);
      media.push({ kind: type === 'video' ? 'video' : 'photo', url, filename: path.basename(new URL(url).pathname) });
    }
    return media;
  }

  async function createPost(req, reply, type) {
    const { fields, files } = await readInput(req);
    try {
      const account = req.account;
      const profile = requireProfile(account, str(fields.user, 'user'));
      const platforms = [...new Set(asList(fields.platform))];
      if (!platforms.length) throw new HttpError(400, '"platform[]" is required');

      const plan = PLANS[account.plan] ?? PLANS.free;
      const blocked = platforms.filter((p) => plan.platforms_blocked.includes(p));
      if (blocked.length) throw new HttpError(403, `your plan does not include: ${blocked.join(', ')}`);
      if (repo.countPostsSince(account.id, monthStart()) >= plan.uploads_per_month) {
        throw new HttpError(429, `monthly upload limit reached (${plan.uploads_per_month})`);
      }

      const post = {
        type,
        title: str(fields.title, 'title'),
        description: str(fields.description, 'description') ?? (type === 'text' ? str(fields.text, 'text') : null),
        media: collectMedia(type, fields, files),
        platforms,
      };
      // Files sent in fields this endpoint does not use would otherwise never be deleted.
      const used = new Set(post.media.map((m) => m.path).filter(Boolean));
      storage.remove(files.filter((f) => !used.has(f.path)));
      if (!config.allowPrivateUrls) {
        for (const m of post.media) if (m.url) await assertPublicUrl(m.url, m.kind === 'video' ? 'video' : 'photos');
      }
      const errors = validatePost(post);
      const connected = new Set(repo.socialAccounts(profile.id).map((s) => s.platform));
      for (const p of platforms) {
        if (PLATFORMS[p] && !connected.has(p)) errors.push(`${p}: no account connected to profile "${profile.username}"`);
      }
      if (errors.length) throw new HttpError(400, 'validation failed', errors);

      // Platform-specific options: any field "<platform>_<option>" is passed to that platform's driver.
      const options = {};
      for (const [k, v] of Object.entries(fields)) {
        const p = PLATFORM_NAMES.find((name) => k.startsWith(name + '_'));
        if (p) (options[p] ??= {})[k.slice(p.length + 1)] = v;
      }

      let scheduledAt = null;
      if (fields.scheduled_date) {
        const d = zonedDate(fields.scheduled_date, 'scheduled_date');
        if (d.getTime() <= Date.now()) throw new HttpError(400, 'scheduled_date must be in the future');
        scheduledAt = d.toISOString();
      }
      if (options.youtube?.publish_at) options.youtube.publish_at = zonedDate(options.youtube.publish_at, 'youtube_publish_at').toISOString();
      const isAsync = truthy(fields.async_upload);
      const status = scheduledAt ? 'scheduled' : isAsync ? 'queued' : 'processing';

      const created = repo.createPost({
        id: crypto.randomUUID(),
        accountId: account.id,
        profileId: profile.id,
        ...post,
        options,
        status,
        scheduledAt,
      });

      if (status === 'processing') {
        const done = await publisher.process(created.id);
        const body = serializePost(repo, done);
        return reply.code(200).send({ success: done.status === 'completed', ...body });
      }
      if (isAsync && !scheduledAt) worker.tick().catch(() => {});
      return reply.code(202).send({
        success: true,
        ...(scheduledAt ? { job_id: created.id } : {}),
        ...serializePost(repo, created),
      });
    } catch (err) {
      storage.remove(files);
      throw err;
    }
  }

  // ---------- public routes ----------
  app.get('/health', async () => ({ ok: true }));
  // Uploaded media under unguessable names, fetched by platforms that pull from a URL.
  app.get('/media/:file', async (req, reply) => {
    const name = req.params.file;
    const file = path.join(mediaDir, name);
    if (!MEDIA_NAME_RE.test(name) || !fs.existsSync(file)) throw new HttpError(404, 'not found');
    const { size } = fs.statSync(file);
    return reply
      .type(MIME_BY_EXT[path.extname(name)] ?? 'application/octet-stream')
      .header('content-length', size)
      .header('cache-control', 'private, max-age=86400')
      .send(fs.createReadStream(file));
  });
  app.get('/api/platforms', async () =>
    Object.entries(PLATFORMS).map(([name, r]) => {
      const live = drivers.available(name).find((d) => d.name !== 'mock');
      return {
        name,
        ...r,
        live_driver: !!live,
        connect: live ? (live.oauth ? 'oauth' : 'credentials') : null,
        ...engagement.capabilities(name),
      };
    }),
  );

  // ---------- authenticated API ----------
  app.register(async (api) => {
    api.addHook('preHandler', auth);
    // None of our query parameters take several values; "?status=a&status=b" is a client error.
    api.addHook('preHandler', async (req) => {
      for (const [k, v] of Object.entries(req.query ?? {})) {
        if (Array.isArray(v)) throw new HttpError(400, `query parameter "${k}" must be given once`);
      }
    });

    api.get('/api/uploadposts/me', async (req) => {
      const a = req.account;
      const plan = PLANS[a.plan] ?? PLANS.free;
      return {
        success: true,
        account: { id: a.id, name: a.name, plan: a.plan, webhook_url: a.webhook_url },
        usage: {
          uploads_this_month: repo.countPostsSince(a.id, monthStart()),
          uploads_limit: Number.isFinite(plan.uploads_per_month) ? plan.uploads_per_month : null,
          profiles: repo.countProfiles(a.id),
          profiles_limit: Number.isFinite(plan.profiles) ? plan.profiles : null,
        },
      };
    });

    api.post('/api/uploadposts/webhook', async (req) => {
      const url = str(req.body?.url, 'url');
      if (!isHttpUrl(url)) throw new HttpError(400, '"url" must be an http(s) URL');
      const secret = 'whsec_' + crypto.randomBytes(24).toString('base64url');
      if (!config.allowPrivateUrls) await assertPublicUrl(url, 'url');
      repo.setWebhook(req.account.id, url, secret);
      return { success: true, url, secret };
    });
    api.delete('/api/uploadposts/webhook', async (req) => {
      repo.setWebhook(req.account.id, null, null);
      return { success: true };
    });

    // Profiles ("users" in the Upload-Post API)
    api.post('/api/uploadposts/users', async (req, reply) => {
      const username = str(req.body?.username, 'username');
      if (!USERNAME_RE.test(username ?? '')) throw new HttpError(400, 'username must match ' + USERNAME_RE);
      const plan = PLANS[req.account.plan] ?? PLANS.free;
      if (repo.countProfiles(req.account.id) >= plan.profiles) {
        throw new HttpError(403, `profile limit reached (${plan.profiles})`);
      }
      if (repo.profileByName(req.account.id, username)) throw new HttpError(409, 'profile already exists');
      const p = repo.createProfile(req.account.id, username);
      return reply.code(201).send({ success: true, profile: { username: p.username, created_at: p.created_at } });
    });
    const profileView = (p) => ({
      username: p.username,
      created_at: p.created_at,
      social_accounts: Object.fromEntries(
        repo.socialAccounts(p.id).map((s) => [
          s.platform,
          {
            handle: s.handle,
            driver: s.driver,
            connected_at: s.created_at,
            ...(drivers.get(s.platform, s.driver)?.connectionStatus?.(s.credentials) ?? {}),
          },
        ]),
      ),
    });
    api.get('/api/uploadposts/users', async (req) => ({
      success: true,
      profiles: repo.listProfiles(req.account.id).map(profileView),
    }));
    api.get('/api/uploadposts/users/:username', async (req) => ({
      success: true,
      profile: profileView(requireProfile(req.account, req.params.username)),
    }));
    const deleteProfile = async (req) => {
      const p = requireProfile(req.account, req.params.username ?? req.body?.username);
      repo.deleteProfile(p.id);
      return { success: true };
    };
    api.delete('/api/uploadposts/users', deleteProfile);
    api.delete('/api/uploadposts/users/:username', deleteProfile);
    api.delete('/api/uploadposts/users/:username/social/:platform', async (req) => {
      const p = requireProfile(req.account, req.params.username);
      repo.deleteSocialAccount(p.id, req.params.platform);
      return { success: true };
    });

    api.post('/api/uploadposts/users/generate-jwt', async (req) => {
      const username = str(req.body?.username, 'username');
      const redirectUrl = str(req.body?.redirect_url, 'redirect_url');
      const p = requireProfile(req.account, username);
      if (redirectUrl && !isHttpUrl(redirectUrl)) throw new HttpError(400, 'redirect_url must be an http(s) URL');
      const platforms = asList(req.body?.platforms);
      const unknown = platforms.filter((x) => !PLATFORMS[x]);
      if (unknown.length) throw new HttpError(400, `unknown platforms: ${unknown.join(', ')}`);
      const ttl = 3600;
      const token = signJwt(
        { pid: p.id, ...(redirectUrl ? { r: redirectUrl } : {}), ...(platforms.length ? { pl: platforms } : {}) },
        config.jwtSecret,
        ttl,
      );
      return {
        success: true,
        access_url: `${config.publicUrl}/connect?token=${encodeURIComponent(token)}`,
        token,
        expires_at: new Date(Date.now() + ttl * 1000).toISOString(),
      };
    });

    // Publishing
    api.post('/api/upload', (req, reply) => createPost(req, reply, 'video'));
    api.post('/api/upload_photos', (req, reply) => createPost(req, reply, 'photo'));
    api.post('/api/upload_text', (req, reply) => createPost(req, reply, 'text'));

    api.get('/api/uploadposts/status', async (req) => {
      const id = req.query.request_id ?? req.query.job_id;
      if (!id) throw new HttpError(400, 'request_id or job_id is required');
      const post = repo.postForAccount(req.account.id, String(id));
      if (!post) throw new HttpError(404, 'not found');
      return { success: true, ...serializePost(repo, post) };
    });

    api.get('/api/uploadposts/history', async (req) => {
      const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
      const page = Math.max(Number(req.query.page) || 1, 1);
      const posts = repo.listPosts(req.account.id, { status: req.query.status, limit, offset: (page - 1) * limit });
      return { success: true, page, limit, history: posts.map((p) => serializePost(repo, p)) };
    });

    api.get('/api/uploadposts/schedule', async (req) => ({
      success: true,
      scheduled: repo.listPosts(req.account.id, { status: 'scheduled', limit: 500 }).map((p) => ({
        job_id: p.id,
        ...serializePost(repo, p),
      })),
    }));
    api.delete('/api/uploadposts/schedule/:job_id', async (req) => {
      const post = repo.postForAccount(req.account.id, req.params.job_id);
      if (!post) throw new HttpError(404, 'not found');
      if (!repo.transitionPost(post.id, 'scheduled', 'cancelled')) {
        throw new HttpError(409, `cannot cancel a post in status "${repo.postById(post.id).status}"`);
      }
      storage.remove(post.media);
      repo.markMediaPurged(post.id);
      return { success: true };
    });

    // ---------- statistics ----------
    const ownPost = (req, id) => {
      const post = repo.postForAccount(req.account.id, String(id));
      if (!post) throw new HttpError(404, 'post not found');
      return post;
    };

    api.get('/api/uploadposts/analytics/:request_id', async (req) => {
      const post = ownPost(req, req.params.request_id);
      const refreshErrors = truthy(req.query.refresh) ? await engagement.refreshAll(post) : {};
      const latest = repo.latestMetrics(post.id);
      const platforms = {};
      for (const r of repo.results(post.id)) {
        if (r.status !== 'success') continue;
        platforms[r.platform] = {
          url: r.url,
          post_id: r.platform_post_id,
          metrics: latest[r.platform]?.metrics ?? null,
          last_error: refreshErrors[r.platform] ? { at: new Date().toISOString(), message: refreshErrors[r.platform] } : latest[r.platform]?.last_error ?? null,
          ...(truthy(req.query.history) ? { history: repo.metricsHistory(post.id, r.platform) } : {}),
        };
      }
      return { success: true, request_id: post.id, title: post.title, created_at: post.created_at, platforms };
    });

    api.get('/api/uploadposts/analytics', async (req) => {
      const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
      const profile = req.query.user ? requireProfile(req.account, req.query.user) : null;
      const rows = repo.analyticsRows(req.account.id, {
        profileId: profile?.id,
        platform: req.query.platform,
        since: new Date(Date.now() - days * 86_400_000).toISOString(),
      });
      const KEYS = ['views', 'likes', 'comments', 'shares', 'saves'];
      const zero = () => Object.fromEntries(KEYS.map((k) => [k, 0]));
      const totals = { ...zero(), posts: 0 };
      const byPlatform = {};
      const posts = new Map();
      for (const r of rows) {
        const metrics = r.fetched_at ? Object.fromEntries([...KEYS, 'reach'].map((k) => [k, r[k]])) : null;
        if (!posts.has(r.post_id)) {
          posts.set(r.post_id, { request_id: r.post_id, user: r.user, title: r.title, type: r.type, created_at: r.created_at, platforms: {} });
          totals.posts++;
        }
        posts.get(r.post_id).platforms[r.platform] = { url: r.url, metrics, updated_at: r.fetched_at };
        const bp = (byPlatform[r.platform] ??= { ...zero(), posts: 0 });
        bp.posts++;
        for (const k of KEYS) {
          bp[k] += r[k] ?? 0;
          totals[k] += r[k] ?? 0;
        }
      }
      return { success: true, days, totals, by_platform: byPlatform, posts: [...posts.values()] };
    });

    // ---------- comments ----------
    const requirePlatform = (v) => {
      if (!v) throw new HttpError(400, '"platform" is required');
      return String(v);
    };

    api.get('/api/uploadposts/comments/:request_id', async (req) => {
      const post = ownPost(req, req.params.request_id);
      const platform = requirePlatform(req.query.platform);
      const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
      const out = await engagement.listComments(post, platform, { cursor: req.query.cursor, limit });
      return { success: true, request_id: post.id, platform, ...out };
    });

    api.post('/api/uploadposts/comments/:request_id/reply', async (req) => {
      const post = ownPost(req, req.params.request_id);
      const commentId = str(req.body?.comment_id, 'comment_id');
      const text = str(req.body?.text, 'text');
      const platform = requirePlatform(str(req.body?.platform, 'platform'));
      if (!commentId) throw new HttpError(400, '"comment_id" is required');
      if (!text || !String(text).trim()) throw new HttpError(400, '"text" is required');
      if ([...String(text)].length > 2200) throw new HttpError(400, '"text" is too long (max 2200 characters)');
      const out = await engagement.reply(post, platform, String(commentId), String(text));
      return { success: true, platform, comment_id: commentId, reply_id: out.id };
    });

    api.post('/api/uploadposts/retry/:request_id', async (req, reply) => {
      const post = repo.postForAccount(req.account.id, req.params.request_id);
      if (!post) throw new HttpError(404, 'not found');
      const from = post.status;
      if (!['failed', 'partial'].includes(from)) throw new HttpError(409, `cannot retry a post in status "${from}"`);
      if (post.media_purged_at && post.media.some((m) => m.path)) throw new HttpError(409, 'the uploaded media of this post has been deleted (past retention); create a new post');
      for (const r of repo.results(post.id)) if (r.status === 'failed') repo.setResult(post.id, r.platform, { status: 'pending' });
      if (!repo.transitionPost(post.id, from, 'queued')) throw new HttpError(409, 'post changed, try again');
      worker.tick().catch(() => {});
      return reply.code(202).send({ success: true, ...serializePost(repo, repo.postById(post.id)) });
    });
  });

  // ---------- hosted connect page ----------
  const oauth = createOauthFlow({ repo, drivers, config });
  app.decorate('oauth', oauth);
  const connectContext = oauth.context;
  function showConnect(reply, token, extra = {}) {
    const { claims, profile, platforms } = connectContext(token);
    const connected = new Map(repo.socialAccounts(profile.id).map((s) => [s.platform, s]));
    return reply
      .type('text/html')
      .header('cache-control', 'no-store')
      .header('referrer-policy', 'no-referrer')
      .send(renderConnectPage({ token, profile, platforms, connected, drivers, redirectUrl: claims.r, ...extra }));
  }
  const htmlError = (reply, err) =>
    reply.code(err.statusCode ?? 400).type('text/html').send(`<!DOCTYPE html><p>${String(err.message).replace(/</g, '&lt;')}</p>`);

  app.get('/connect', async (req, reply) => {
    try {
      return showConnect(reply, req.query.token, { message: req.query.ok ? `Connected ${req.query.ok}.` : null });
    } catch (err) {
      return htmlError(reply, err);
    }
  });
  app.post('/connect/:platform', async (req, reply) => {
    const token = req.body?.token;
    let ctx;
    try {
      ctx = connectContext(token);
    } catch (err) {
      return htmlError(reply, err);
    }
    const platform = req.params.platform;
    try {
      if (!ctx.platforms.includes(platform)) throw new HttpError(400, 'platform not allowed by this link');
      const driver = drivers.available(platform).find((d) => d.name === req.body.driver && !d.oauth);
      if (!driver) throw new HttpError(400, 'this connection method is not available');
      const credentials = Object.fromEntries(driver.connectFields.map((f) => [f.name, (req.body[f.name] ?? '').trim()]));
      const { handle } = await driver.verify(credentials);
      repo.upsertSocialAccount({ profileId: ctx.profile.id, platform, handle, driver: driver.name, credentials });
      return reply.redirect(`/connect?token=${encodeURIComponent(token)}&ok=${encodeURIComponent(platform)}`, 303);
    } catch (err) {
      return showConnect(reply.code(400), token, { error: `${platform}: ${err.message}` });
    }
  });
  // ---------- OAuth ----------
  const secureCookie = config.publicUrl.startsWith('https://') ? '; Secure' : '';

  app.get('/oauth/:platform/start', async (req, reply) => {
    try {
      const { state, url } = oauth.start({ platform: req.params.platform, connectToken: req.query.token });
      return reply
        .header('set-cookie', `vup_oauth=${state}; HttpOnly; SameSite=Lax; Path=/oauth; Max-Age=600${secureCookie}`)
        .redirect(url, 302);
    } catch (err) {
      return htmlError(reply, err);
    }
  });

  app.get('/oauth/:platform/callback', async (req, reply) => {
    const { platform } = req.params;
    const { state } = req.query;
    // The cookie ties the callback to the browser that started the sign-in (login CSRF).
    const cookie = /(?:^|;\s*)vup_oauth=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
    const row = oauth.takeState(platform, state);
    if (!row || cookie !== state) {
      return htmlError(reply, new HttpError(400, 'this sign-in attempt expired or did not start in this browser; please start again'));
    }
    reply.header('set-cookie', `vup_oauth=; HttpOnly; SameSite=Lax; Path=/oauth; Max-Age=0${secureCookie}`);
    try {
      connectContext(row.connect_token);
    } catch (err) {
      return htmlError(reply, err);
    }
    try {
      await oauth.complete(row, {
        code: req.query.code,
        error: req.query.error,
        errorDescription: req.query.error_description ?? req.query.error_reason,
      });
      return reply.redirect(`/connect?token=${encodeURIComponent(row.connect_token)}&ok=${encodeURIComponent(platform)}`, 303);
    } catch (err) {
      req.log.warn({ platform, err: err.message }, 'oauth callback failed');
      return showConnect(reply.code(400), row.connect_token, { error: `${platform}: ${err.message}` });
    }
  });

  app.post('/connect/:platform/disconnect', async (req, reply) => {
    try {
      const { profile, platforms } = connectContext(req.body?.token);
      if (!platforms.includes(req.params.platform)) throw new HttpError(400, 'platform not allowed by this link');
      repo.deleteSocialAccount(profile.id, req.params.platform);
      return reply.redirect(`/connect?token=${encodeURIComponent(req.body.token)}`, 303);
    } catch (err) {
      return htmlError(reply, err);
    }
  });

  return app;
}
