import crypto from 'node:crypto';

/**
 * Simulated driver used for platforms whose real integration is not configured.
 * Lets the full pipeline (queue, scheduling, webhooks, stats, comments) be exercised
 * end to end. A caption containing "#mockfail" makes publishing fail.
 * Stats grow with the post's age; comments are generated and replies kept in memory.
 */
export function mockDriver(platform) {
  const replies = new Map(); // commentId -> [{ id, text, ... }]

  const seed = (id) => crypto.createHash('sha256').update(String(id)).digest().readUInt32BE(0);
  const ageHours = (post) => Math.max(0, (Date.now() - Date.parse(post.created_at ?? Date.now())) / 3_600_000);

  return {
    name: 'mock',
    connectFields: [{ name: 'handle', label: 'Display handle (simulated account)', type: 'text' }],
    async verify(credentials) {
      return { handle: credentials.handle || `${platform}_demo` };
    },
    async publish({ caption }) {
      await new Promise((r) => setTimeout(r, 10));
      if (caption.includes('#mockfail')) throw new Error('simulated failure');
      const id = crypto.randomBytes(6).toString('hex');
      return { platformPostId: id, url: `https://mock.v-uppost.local/${platform}/${id}` };
    },
    async metrics({ post, platformPostId }) {
      const s = seed(platformPostId);
      const views = Math.round((50 + (s % 200)) * (1 + ageHours(post)));
      return {
        views,
        likes: Math.round(views * 0.08),
        comments: 3,
        shares: Math.round(views * 0.01),
        saves: Math.round(views * 0.02),
        reach: Math.round(views * 0.9),
        raw: { simulated: true },
      };
    },
    async listComments({ platformPostId }) {
      const names = ['alice', 'bob', 'carol'];
      return {
        comments: names.map((author, i) => {
          const id = `${platformPostId}_c${i + 1}`;
          const rs = replies.get(id) ?? [];
          return {
            id,
            text: ['Great video!', 'How did you make this?', 'Love it 🔥'][i],
            author,
            author_id: `${platform}_${author}`,
            created_at: new Date(Date.now() - (i + 1) * 600_000).toISOString(),
            like_count: 3 - i,
            reply_count: rs.length,
            replies: rs,
          };
        }),
        next_cursor: null,
      };
    },
    async replyComment({ commentId, text }) {
      const reply = { id: `${commentId}_r${crypto.randomBytes(3).toString('hex')}`, text, author: 'me', author_id: null, created_at: new Date().toISOString(), like_count: 0 };
      replies.set(commentId, [...(replies.get(commentId) ?? []), reply]);
      return { id: reply.id };
    },
  };
}
