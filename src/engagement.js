import { HttpError } from './errors.js';

/**
 * Statistics and comments for posts that are already published. Everything goes
 * through the same driver and stored credentials that published the post.
 */
export function createEngagement({ repo, drivers }) {
  function target(post, platform) {
    const result = repo.results(post.id).find((r) => r.platform === platform);
    if (!result) throw new HttpError(404, `this post was not sent to ${platform}`);
    if (result.status !== 'success' || !result.platform_post_id) {
      throw new HttpError(409, `this post is not published on ${platform}`);
    }
    const social = repo.socialAccounts(post.profile_id).find((s) => s.platform === platform);
    if (!social) throw new HttpError(409, `the ${platform} account is no longer connected to this profile`);
    const driver = drivers.get(platform, social.driver);
    if (!driver) throw new HttpError(409, `driver "${social.driver}" is not available for ${platform}`);
    const ctx = {
      post,
      platformPostId: result.platform_post_id,
      credentials: social.credentials,
      saveCredentials: async (next) => {
        repo.updateCredentials(social.id, next);
        ctx.credentials = next;
      },
    };
    return { driver, ctx };
  }

  function supported(driver, method, platform, what) {
    if (typeof driver[method] !== 'function') throw new HttpError(501, `${platform} does not support ${what} through its API`);
  }

  /** Provider failures become 502 with the provider's message; our own errors pass through. */
  async function call(platform, fn) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, `${platform}: ${err.message}`);
    }
  }

  async function refreshMetrics(post, platform) {
    let driver, ctx;
    try {
      ({ driver, ctx } = target(post, platform));
      supported(driver, 'metrics', platform, 'statistics');
      const m = await call(platform, () => driver.metrics(ctx));
      repo.insertMetrics(post.id, platform, m);
      return m;
    } catch (err) {
      repo.insertMetricsError(post.id, platform, err.message);
      throw err;
    }
  }

  return {
    refreshMetrics,

    /** Refreshes every published platform of a post; returns { platform: errorMessage } for failures. */
    async refreshAll(post) {
      const errors = {};
      const published = repo.results(post.id).filter((r) => r.status === 'success' && r.platform_post_id);
      await Promise.all(
        published.map(({ platform }) =>
          refreshMetrics(post, platform).catch((err) => {
            errors[platform] = err.message;
          }),
        ),
      );
      return errors;
    },

    async listComments(post, platform, { cursor, limit = 20 } = {}) {
      const { driver, ctx } = target(post, platform);
      supported(driver, 'listComments', platform, 'reading comments');
      return call(platform, () => driver.listComments({ ...ctx, cursor, limit }));
    },

    async reply(post, platform, commentId, text) {
      const { driver, ctx } = target(post, platform);
      supported(driver, 'replyComment', platform, 'replying to comments');
      return call(platform, () => driver.replyComment({ ...ctx, commentId, text }));
    },

    capabilities(platform) {
      const list = drivers.available(platform);
      return {
        analytics: list.some((d) => typeof d.metrics === 'function' && d.name !== 'mock'),
        comments: list.some((d) => typeof d.listComments === 'function' && d.name !== 'mock'),
        reply: list.some((d) => typeof d.replyComment === 'function' && d.name !== 'mock'),
      };
    },
  };
}
