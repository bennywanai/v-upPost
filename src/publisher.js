import crypto from 'node:crypto';
import { captionFor } from './platforms/rules.js';

/** Shape of a post as returned by the API. */
export function serializePost(repo, post) {
  const profile = repo.profileById(post.profile_id);
  const results = {};
  for (const r of repo.results(post.id)) {
    results[r.platform] = {
      status: r.status,
      post_id: r.platform_post_id,
      url: r.url,
      error: r.error,
      updated_at: r.updated_at,
    };
  }
  return {
    request_id: post.id,
    status: post.status,
    type: post.type,
    user: profile?.username ?? null,
    title: post.title,
    description: post.description,
    platforms: post.platforms,
    media: post.media.map(({ kind, mime, filename, url }) => ({ kind, mime, filename, url: url ?? null })),
    scheduled_date: post.scheduled_at,
    created_at: post.created_at,
    updated_at: post.updated_at,
    results,
  };
}

export function createPublisher({ repo, drivers, mediaUrl, fetch: fetchImpl = fetch, log = console }) {
  async function publishOne(post, platform, social) {
    if (!social) return { status: 'failed', error: `no ${platform} account connected to this profile` };
    const driver = drivers.get(platform, social.driver);
    if (!driver) return { status: 'failed', error: `driver "${social.driver}" is not available for ${platform}` };
    try {
      const out = await driver.publish({
        post,
        caption: captionFor(platform, post),
        media: post.media,
        options: post.options[platform] ?? {},
        credentials: social.credentials,
        saveCredentials: async (next) => {
          repo.updateCredentials(social.id, next);
          social.credentials = next;
        },
        mediaUrl,
      });
      return { status: 'success', platformPostId: out.platformPostId, url: out.url };
    } catch (err) {
      return { status: 'failed', error: String(err?.message ?? err) };
    }
  }

  async function sendWebhook(post) {
    const account = repo.accountById(post.account_id);
    if (!account?.webhook_url) return;
    const body = JSON.stringify({ event: 'post.finished', data: serializePost(repo, post) });
    const signature = crypto.createHmac('sha256', account.webhook_secret).update(body).digest('hex');
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetchImpl(account.webhook_url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-vup-signature': `sha256=${signature}` },
          body,
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) return;
      } catch {
        /* retried below */
      }
      await new Promise((r) => setTimeout(r, 500 * 4 ** attempt));
    }
    log.warn?.(`webhook delivery failed for post ${post.id}`);
  }

  return {
    /** Publish every still-pending platform of a post that is already in 'processing'. */
    async process(postId) {
      const post = repo.postById(postId);
      if (!post) return null;
      const socials = new Map(repo.socialAccounts(post.profile_id).map((s) => [s.platform, s]));
      const pending = repo.results(post.id).filter((r) => r.status === 'pending');

      await Promise.all(
        pending.map(async ({ platform }) => {
          const out = await publishOne(post, platform, socials.get(platform));
          repo.setResult(post.id, platform, out);
        }),
      );

      const statuses = repo.results(post.id).map((r) => r.status);
      const ok = statuses.filter((s) => s === 'success').length;
      const final = ok === statuses.length ? 'completed' : ok === 0 ? 'failed' : 'partial';
      repo.setPostStatus(post.id, final);
      const done = repo.postById(post.id);
      sendWebhook(done).catch(() => {});
      return done;
    },
  };
}
