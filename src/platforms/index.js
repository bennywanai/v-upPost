import { PLATFORMS } from './rules.js';
import { mockDriver } from './mock.js';
import { telegramDriver } from './telegram.js';
import { blueskyDriver } from './bluesky.js';

/**
 * Resolves which driver handles a platform. Live drivers exist for platforms that
 * need no app review (Telegram, Bluesky); everything else falls back to the mock
 * driver in `mock` mode until its OAuth integration is written.
 */
export function createDrivers({ publishMode = 'mock', fetch: fetchImpl = fetch, overrides = {} } = {}) {
  const live = {
    telegram: telegramDriver({ fetch: fetchImpl }),
    bluesky: blueskyDriver({ fetch: fetchImpl }),
    ...overrides,
  };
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
