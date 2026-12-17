import { PLATFORMS } from './rules.js';
import { mockDriver } from './mock.js';
import { telegramDriver } from './telegram.js';
import { blueskyDriver } from './bluesky.js';
import { youtubeDriver } from './youtube.js';
import { tiktokDriver } from './tiktok.js';
import { facebookDriver, instagramDriver, threadsDriver } from './meta.js';

/**
 * Resolves which driver handles a platform. Credential-based drivers (Telegram,
 * Bluesky) are always on; OAuth drivers are on when their app credentials are
 * configured. In `mock` mode every platform also gets a simulated driver.
 */
export function createDrivers({ publishMode = 'mock', fetch: fetchImpl = fetch, oauth = {}, metaGraphVersion, overrides = {} } = {}) {
  const live = {
    telegram: telegramDriver({ fetch: fetchImpl }),
    bluesky: blueskyDriver({ fetch: fetchImpl }),
  };
  if (oauth.youtube) live.youtube = youtubeDriver({
      clientId: oauth.youtube.id,
      clientSecret: oauth.youtube.secret,
      clientAuth: oauth.youtube.clientAuth,
      fetch: fetchImpl,
    });
  if (oauth.tiktok) live.tiktok = tiktokDriver({ clientKey: oauth.tiktok.id, clientSecret: oauth.tiktok.secret, fetch: fetchImpl });
  if (oauth.facebook) {
    live.facebook = facebookDriver({ appId: oauth.facebook.id, appSecret: oauth.facebook.secret, graphVersion: metaGraphVersion, fetch: fetchImpl });
  }
  if (oauth.instagram) {
    live.instagram = instagramDriver({ appId: oauth.instagram.id, appSecret: oauth.instagram.secret, graphVersion: metaGraphVersion, fetch: fetchImpl });
  }
  if (oauth.threads) live.threads = threadsDriver({ appId: oauth.threads.id, appSecret: oauth.threads.secret, fetch: fetchImpl });
  Object.assign(live, overrides);

  const mocks = Object.fromEntries(Object.keys(PLATFORMS).map((p) => [p, mockDriver(p)]));

  return {
    /** Drivers a user may connect with, for the hosted connect page. */
    available(platform) {
      const list = [];
      if (live[platform]) list.push(live[platform]);
      if (publishMode === 'mock') list.push(mocks[platform]);
      return list;
    },
    get(platform, driverName) {
      if (driverName === 'mock') return publishMode === 'mock' ? mocks[platform] : null;
      return live[platform]?.name === driverName ? live[platform] : null;
    },
  };
}
