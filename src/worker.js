/**
 * Background jobs: publishes queued and due scheduled posts (up to `concurrency` at
 * once, so one slow platform does not delay the others), refreshes stats, deletes
 * expired media and keeps long-lived tokens fresh.
 */
export function createWorker({
  repo,
  publisher,
  engagement,
  intervalMs = 2000,
  concurrency = 4,
  metricsRefreshMinutes = 60,
  metricsMaxAgeDays = 30,
  purgeMedia,
  mediaRetentionHours = 24,
  mediaRetentionDays = 7,
  refreshTokens,
  tokenRefreshMs = 6 * 3_600_000,
  metricsPlatforms,
  log = console,
}) {
  let timer = null;
  let metricsTimer = null;
  const active = new Map(); // post id -> publishing promise
  let metricsRunning = null;

  /** Refreshes stats of recently published posts whose last fetch (or failed attempt) is stale. */
  async function metricsTick() {
    if (!engagement || metricsRunning) return metricsRunning;
    metricsRunning = (async () => {
      const due = repo.metricsDue({
        since: new Date(Date.now() - metricsMaxAgeDays * 86_400_000).toISOString(),
        staleBefore: new Date(Date.now() - metricsRefreshMinutes * 60_000).toISOString(),
        platforms: metricsPlatforms,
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

  let lastTokenRefresh = 0;
  async function tokenTick() {
    if (!refreshTokens || Date.now() - lastTokenRefresh < tokenRefreshMs) return;
    lastTokenRefresh = Date.now();
    await refreshTokens();
  }

  /** Deletes uploaded files of finished posts once they are past retention. */
  function cleanupTick() {
    if (!purgeMedia) return 0;
    const posts = repo.mediaToPurge({
      doneBefore: new Date(Date.now() - mediaRetentionHours * 3_600_000).toISOString(),
      failedBefore: new Date(Date.now() - mediaRetentionDays * 86_400_000).toISOString(),
    });
    for (const post of posts) {
      purgeMedia(post);
      repo.markMediaPurged(post.id);
    }
    return posts.length;
  }

  /** Claims due posts up to the free capacity; resolves when every post in flight is done. */
  async function tick() {
    const free = concurrency - active.size;
    const due = free > 0 ? repo.duePosts(new Date().toISOString(), free) : [];
    for (const { id, status } of due) {
      // The status transition is the lock: only one tick can claim a post.
      if (!repo.transitionPost(id, status, 'processing')) continue;
      const job = publisher
        .process(id)
        .catch((err) => {
          log.error?.(`post ${id} crashed: ${err?.stack ?? err}`);
          repo.setPostStatus(id, 'failed');
        })
        .finally(() => active.delete(id));
      active.set(id, job);
    }
    await Promise.all(active.values());
  }

  return {
    tick,
    metricsTick,
    cleanupTick,
    tokenTick,
    start() {
      repo.requeueStale();
      timer = setInterval(() => tick().catch((e) => log.error?.(e)), intervalMs);
      timer.unref?.();
      const every = Math.min(5, metricsRefreshMinutes) * 60_000;
      metricsTimer = setInterval(() => {
        metricsTick().catch((e) => log.error?.(e));
        tokenTick().catch((e) => log.error?.(e));
        try {
          cleanupTick();
        } catch (e) {
          log.error?.(e);
        }
      }, every);
      metricsTimer.unref?.();
    },
    async stop() {
      clearInterval(timer);
      clearInterval(metricsTimer);
      timer = metricsTimer = null;
      await Promise.all(active.values());
      await metricsRunning;
    },
  };
}
