/** Polls the posts table for queued and due scheduled posts and publishes them. */
export function createWorker({
  repo,
  publisher,
  engagement,
  intervalMs = 2000,
  metricsRefreshMinutes = 60,
  metricsMaxAgeDays = 30,
  log = console,
}) {
  let timer = null;
  let metricsTimer = null;
  let running = null;
  let metricsRunning = null;

  /** Refreshes stats of recently published posts whose last fetch (or failed attempt) is stale. */
  async function metricsTick() {
    if (!engagement || metricsRunning) return metricsRunning;
    metricsRunning = (async () => {
      const due = repo.metricsDue({
        since: new Date(Date.now() - metricsMaxAgeDays * 86_400_000).toISOString(),
        staleBefore: new Date(Date.now() - metricsRefreshMinutes * 60_000).toISOString(),
      });
      for (const { post_id: postId, platform } of due) {
        const post = repo.postById(postId);
        if (!post) continue;
        // Failures are recorded by refreshMetrics and retried after the next interval.
        await engagement.refreshMetrics(post, platform).catch(() => {});
      }
    })().finally(() => {
      metricsRunning = null;
    });
    return metricsRunning;
  }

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
    metricsTick,
    start() {
      repo.requeueStale();
      timer = setInterval(() => tick().catch((e) => log.error?.(e)), intervalMs);
      timer.unref?.();
      const every = Math.min(5, metricsRefreshMinutes) * 60_000;
      metricsTimer = setInterval(() => metricsTick().catch((e) => log.error?.(e)), every);
      metricsTimer.unref?.();
    },
    async stop() {
      clearInterval(timer);
      clearInterval(metricsTimer);
      timer = metricsTimer = null;
      await running;
      await metricsRunning;
    },
  };
}
