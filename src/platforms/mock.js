import crypto from 'node:crypto';

/**
 * Simulated driver used for platforms whose real OAuth app is not configured yet.
 * Lets the full pipeline (queue, scheduling, webhooks, history) be exercised end to end.
 * A caption containing "#mockfail" makes it fail, for testing error paths.
 */
export function mockDriver(platform) {
  return {
    name: 'mock',
    connectFields: [{ name: 'handle', label: 'Display handle (simulated account)', type: 'text' }],
    async verify(credentials) {
      return { handle: credentials.handle || `${platform}_demo` };
    },
    async publish({ post, caption }) {
      await new Promise((r) => setTimeout(r, 10));
      if (caption.includes('#mockfail')) throw new Error('simulated failure');
      const id = crypto.randomBytes(6).toString('hex');
      return { platformPostId: id, url: `https://mock.v-uppost.local/${platform}/${id}` };
    },
  };
}
