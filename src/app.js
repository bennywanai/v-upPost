import crypto from 'node:crypto';
import path from 'node:path';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';

import { PLANS } from './config.js';
import { openDb, createRepo } from './db.js';
import { signJwt, verifyJwt } from './jwt.js';
import { createStorage } from './storage.js';
import { createDrivers } from './platforms/index.js';
import { PLATFORMS, PLATFORM_NAMES, validatePost } from './platforms/rules.js';
import { createPublisher, serializePost } from './publisher.js';
import { createWorker } from './worker.js';
import { renderConnectPage } from './connectPage.js';

class HttpError extends Error {
  constructor(statusCode, message, details) {
    super(message);
    this.statusCode = statusCode;
    this.details = details;
  }
}

const USERNAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const isHttpUrl = (s) => {
  try {
    return ['http:', 'https:'].includes(new URL(s).protocol);
  } catch {
    return false;
  }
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
  const repo = createRepo(db);
  const storage = createStorage(path.join(config.dataDir, 'media'));
  const drivers = createDrivers({ publishMode: config.publishMode, fetch: fetchImpl, overrides: driverOverrides });
  const publisher = createPublisher({ repo, drivers, fetch: fetchImpl });
  const worker = createWorker({ repo, publisher, intervalMs: config.workerIntervalMs });

  const app = Fastify({ logger, bodyLimit: 1024 * 1024 });
  app.register(multipart, { limits: { fileSize: config.maxUploadBytes, files: 40 } });
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (req, body, done) =>
    done(null, Object.fromEntries(new URLSearchParams(body))),
  );
  app.decorate('repo', repo);
  app.decorate('worker', worker);
  app.addHook('onClose', async () => {
    await worker.stop();
    db.close();
  });

  app.setErrorHandler((err, req, reply) => {
    const status = err.statusCode ?? 500;
    if (status >= 500) req.log.error(err);
    reply.code(status).send({
      success: false,
      error: status >= 500 ? 'internal error' : err.message,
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
      const profile = requireProfile(account, fields.user);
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
        title: fields.title ?? null,
        description: fields.description ?? (type === 'text' ? fields.text : null) ?? null,
        media: collectMedia(type, fields, files),
        platforms,
      };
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
        const d = new Date(fields.scheduled_date);
        if (Number.isNaN(d.getTime())) throw new HttpError(400, 'scheduled_date must be an ISO-8601 date');
        if (d.getTime() <= Date.now()) throw new HttpError(400, 'scheduled_date must be in the future');
        scheduledAt = d.toISOString();
      }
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
  app.get('/api/platforms', async () =>
    Object.entries(PLATFORMS).map(([name, r]) => ({ name, ...r, live_driver: drivers.available(name).some((d) => d.name !== 'mock') })),
  );

  // ---------- authenticated API ----------
  app.register(async (api) => {
    api.addHook('preHandler', auth);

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
      const url = req.body?.url;
      if (!isHttpUrl(url)) throw new HttpError(400, '"url" must be an http(s) URL');
      const secret = 'whsec_' + crypto.randomBytes(24).toString('base64url');
      repo.setWebhook(req.account.id, url, secret);
      return { success: true, url, secret };
    });
    api.delete('/api/uploadposts/webhook', async (req) => {
      repo.setWebhook(req.account.id, null, null);
      return { success: true };
    });

    // Profiles ("users" in the Upload-Post API)
    api.post('/api/uploadposts/users', async (req, reply) => {
      const username = req.body?.username;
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
        repo.socialAccounts(p.id).map((s) => [s.platform, { handle: s.handle, driver: s.driver, connected_at: s.created_at }]),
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
      const { username, redirect_url: redirectUrl } = req.body ?? {};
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
      return { success: true };
    });

    api.post('/api/uploadposts/retry/:request_id', async (req, reply) => {
      const post = repo.postForAccount(req.account.id, req.params.request_id);
      if (!post) throw new HttpError(404, 'not found');
      const from = post.status;
      if (!['failed', 'partial'].includes(from)) throw new HttpError(409, `cannot retry a post in status "${from}"`);
      for (const r of repo.results(post.id)) if (r.status === 'failed') repo.setResult(post.id, r.platform, { status: 'pending' });
      if (!repo.transitionPost(post.id, from, 'queued')) throw new HttpError(409, 'post changed, try again');
      worker.tick().catch(() => {});
      return reply.code(202).send({ success: true, ...serializePost(repo, repo.postById(post.id)) });
    });
  });

  // ---------- hosted connect page ----------
  function connectContext(token) {
    const claims = verifyJwt(token, config.jwtSecret);
    if (!claims) throw new HttpError(401, 'this link is invalid or has expired');
    const profile = repo.profileById(claims.pid);
    if (!profile) throw new HttpError(404, 'profile no longer exists');
    return { claims, profile, platforms: claims.pl ?? PLATFORM_NAMES };
  }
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
      const driver = drivers.available(platform).find((d) => d.name === req.body.driver);
      if (!driver) throw new HttpError(400, 'this connection method is not available');
      const credentials = Object.fromEntries(driver.connectFields.map((f) => [f.name, (req.body[f.name] ?? '').trim()]));
      const { handle } = await driver.verify(credentials);
      repo.upsertSocialAccount({ profileId: ctx.profile.id, platform, handle, driver: driver.name, credentials });
      return reply.redirect(`/connect?token=${encodeURIComponent(token)}&ok=${encodeURIComponent(platform)}`, 303);
    } catch (err) {
      return showConnect(reply.code(400), token, { error: `${platform}: ${err.message}` });
    }
  });
  app.post('/connect/:platform/disconnect', async (req, reply) => {
    try {
      const { profile } = connectContext(req.body?.token);
      repo.deleteSocialAccount(profile.id, req.params.platform);
      return reply.redirect(`/connect?token=${encodeURIComponent(req.body.token)}`, 303);
    } catch (err) {
      return htmlError(reply, err);
    }
  });

  return app;
}
