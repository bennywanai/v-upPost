/** Polls the posts table for queued and due scheduled posts and publishes them. */
export function createWorker({ repo, publisher, intervalMs = 2000, log = console }) {
  let timer = null;
  let running = null;

  async function tick() {
    if (running) return running;
    running = (async () => {
      for (const { id, status } of repo.duePosts(new Date().toISOString())) {
        // The status transition is the lock: only one tick can claim a post.
        if (!repo.transitionPost(id, status, 'processing')) continue;
        try {
          await publisher.process(id);
        } catch (err) {
          log.error?.(`post ${id} crashed: ${err?.stack ?? err}`);
          repo.setPostStatus(id, 'failed');
        }
      }
    })().finally(() => {
      running = null;
    });
    return running;
  }

  return {
    tick,
    start() {
      repo.requeueStale();
      timer = setInterval(() => tick().catch((e) => log.error?.(e)), intervalMs);
      timer.unref?.();
    },
    async stop() {
      clearInterval(timer);
      timer = null;
      await running;
    },
  };
}
