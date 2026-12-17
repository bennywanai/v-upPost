import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isEncrypted } from './secretBox.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  api_key_hash TEXT NOT NULL UNIQUE,
  plan TEXT NOT NULL DEFAULT 'free',
  webhook_url TEXT,
  webhook_secret TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  username TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (account_id, username)
);
CREATE TABLE IF NOT EXISTS social_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  handle TEXT,
  driver TEXT NOT NULL,
  credentials TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE (profile_id, platform)
);
CREATE TABLE IF NOT EXISTS posts (
  id TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  title TEXT,
  description TEXT,
  media TEXT NOT NULL DEFAULT '[]',
  options TEXT NOT NULL DEFAULT '{}',
  platforms TEXT NOT NULL,
  status TEXT NOT NULL,
  scheduled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS posts_due ON posts (status, scheduled_at);
CREATE INDEX IF NOT EXISTS posts_account ON posts (account_id, created_at);
CREATE TABLE IF NOT EXISTS post_results (
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  status TEXT NOT NULL,
  platform_post_id TEXT,
  url TEXT,
  error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (post_id, platform)
);
CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  connect_token TEXT NOT NULL,
  code_verifier TEXT,
  expires_at TEXT NOT NULL
);
`;

export const now = () => new Date().toISOString();
export const hashKey = (key) => crypto.createHash('sha256').update(key).digest('hex');

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return db;
}

/** Thin data-access layer: every SQL statement lives here. */
export function createRepo(db, { box = null } = {}) {
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  const all = (sql, ...a) => db.prepare(sql).all(...a);
  const run = (sql, ...a) => db.prepare(sql).run(...a);

  const parsePost = (row) =>
    row && {
      ...row,
      media: JSON.parse(row.media),
      options: JSON.parse(row.options),
      platforms: JSON.parse(row.platforms),
    };

  const sealCreds = (c) => {
    const json = JSON.stringify(c ?? {});
    return box ? box.encrypt(json) : json;
  };
  const openCreds = (stored) => {
    if (!isEncrypted(stored)) return JSON.parse(stored);
    if (!box) throw new Error('credentials are encrypted but ENCRYPTION_KEY is not set');
    return JSON.parse(box.decrypt(stored));
  };

  return {
    db,

    createAccount({ name, plan = 'free' }) {
      const apiKey = 'vup_' + crypto.randomBytes(24).toString('base64url');
      const r = run(
        'INSERT INTO accounts (name, api_key_hash, plan, created_at) VALUES (?, ?, ?, ?)',
        name, hashKey(apiKey), plan, now(),
      );
      return { id: Number(r.lastInsertRowid), name, plan, apiKey };
    },
    accountByKey: (key) => one('SELECT * FROM accounts WHERE api_key_hash = ?', hashKey(key)),
    accountById: (id) => one('SELECT * FROM accounts WHERE id = ?', id),
    setWebhook(accountId, url, secret) {
      run('UPDATE accounts SET webhook_url = ?, webhook_secret = ? WHERE id = ?', url, secret, accountId);
    },

    createProfile(accountId, username) {
      const r = run(
        'INSERT INTO profiles (account_id, username, created_at) VALUES (?, ?, ?)',
        accountId, username, now(),
      );
      return this.profileById(Number(r.lastInsertRowid));
    },
    profileById: (id) => one('SELECT * FROM profiles WHERE id = ?', id),
    profilesByName: (username) => all('SELECT * FROM profiles WHERE username = ? ORDER BY id', username),
    profileByName: (accountId, username) =>
      one('SELECT * FROM profiles WHERE account_id = ? AND username = ?', accountId, username),
    listProfiles: (accountId) =>
      all('SELECT * FROM profiles WHERE account_id = ? ORDER BY id', accountId),
    countProfiles: (accountId) =>
      one('SELECT COUNT(*) AS n FROM profiles WHERE account_id = ?', accountId).n,
    deleteProfile: (id) => run('DELETE FROM profiles WHERE id = ?', id),

    upsertSocialAccount({ profileId, platform, handle, driver, credentials }) {
      run(
        `INSERT INTO social_accounts (profile_id, platform, handle, driver, credentials, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (profile_id, platform) DO UPDATE SET
           handle = excluded.handle, driver = excluded.driver, credentials = excluded.credentials`,
        profileId, platform, handle ?? null, driver, sealCreds(credentials), now(),
      );
    },
    updateCredentials: (id, credentials) =>
      run('UPDATE social_accounts SET credentials = ? WHERE id = ?', sealCreds(credentials), id),
    socialAccounts(profileId) {
      return all('SELECT * FROM social_accounts WHERE profile_id = ? ORDER BY platform', profileId).map(
        (r) => ({ ...r, credentials: openCreds(r.credentials) }),
      );
    },
    deleteSocialAccount: (profileId, platform) =>
      run('DELETE FROM social_accounts WHERE profile_id = ? AND platform = ?', profileId, platform),

    createPost(p) {
      const ts = now();
      db.exec('BEGIN');
      try {
        run(
          `INSERT INTO posts (id, account_id, profile_id, type, title, description, media, options,
             platforms, status, scheduled_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          p.id, p.accountId, p.profileId, p.type, p.title ?? null, p.description ?? null,
          JSON.stringify(p.media), JSON.stringify(p.options), JSON.stringify(p.platforms),
          p.status, p.scheduledAt ?? null, ts, ts,
        );
        for (const platform of p.platforms) {
          run(
            'INSERT INTO post_results (post_id, platform, status, updated_at) VALUES (?, ?, ?, ?)',
            p.id, platform, 'pending', ts,
          );
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      return this.postById(p.id);
    },
    postById: (id) => parsePost(one('SELECT * FROM posts WHERE id = ?', id)),
    postForAccount: (accountId, id) =>
      parsePost(one('SELECT * FROM posts WHERE id = ? AND account_id = ?', id, accountId)),
    listPosts(accountId, { status, limit = 50, offset = 0 } = {}) {
      const rows = status
        ? all('SELECT * FROM posts WHERE account_id = ? AND status = ? ORDER BY created_at DESC, id LIMIT ? OFFSET ?',
            accountId, status, limit, offset)
        : all('SELECT * FROM posts WHERE account_id = ? ORDER BY created_at DESC, id LIMIT ? OFFSET ?',
            accountId, limit, offset);
      return rows.map(parsePost);
    },
    countPostsSince: (accountId, since) =>
      one(
        "SELECT COUNT(*) AS n FROM posts WHERE account_id = ? AND created_at >= ? AND status != 'cancelled'",
        accountId, since,
      ).n,
    /** Atomically move a post from one status to another; returns true if this caller won. */
    transitionPost(id, from, to) {
      const r = run('UPDATE posts SET status = ?, updated_at = ? WHERE id = ? AND status = ?', to, now(), id, from);
      return r.changes === 1;
    },
    setPostStatus: (id, status) => run('UPDATE posts SET status = ?, updated_at = ? WHERE id = ?', status, now(), id),
    duePosts: (at) =>
      all(
        `SELECT id, status FROM posts
         WHERE (status = 'queued') OR (status = 'scheduled' AND scheduled_at <= ?)
         ORDER BY COALESCE(scheduled_at, created_at) LIMIT 20`,
        at,
      ),
    /** Posts left in 'processing' by a crashed process go back to the queue on startup. */
    requeueStale: () => run("UPDATE posts SET status = 'queued' WHERE status = 'processing'"),

    saveOauthState({ state, platform, connectToken, codeVerifier, ttlSeconds = 600 }) {
      run('DELETE FROM oauth_states WHERE expires_at < ?', now());
      run(
        'INSERT INTO oauth_states (state, platform, connect_token, code_verifier, expires_at) VALUES (?, ?, ?, ?, ?)',
        state, platform, connectToken, codeVerifier ?? null, new Date(Date.now() + ttlSeconds * 1000).toISOString(),
      );
    },
    /** One-time read: the state row is deleted whether or not it is still valid. */
    takeOauthState(state) {
      const row = one('SELECT * FROM oauth_states WHERE state = ?', state);
      if (!row) return null;
      run('DELETE FROM oauth_states WHERE state = ?', state);
      return row.expires_at < now() ? null : row;
    },

    results: (postId) =>
      all('SELECT platform, status, platform_post_id, url, error, updated_at FROM post_results WHERE post_id = ? ORDER BY platform', postId),
    setResult(postId, platform, { status, platformPostId = null, url = null, error = null }) {
      run(
        `UPDATE post_results SET status = ?, platform_post_id = ?, url = ?, error = ?, updated_at = ?
         WHERE post_id = ? AND platform = ?`,
        status, platformPostId, url, error, now(), postId, platform,
      );
    },
  };
}
