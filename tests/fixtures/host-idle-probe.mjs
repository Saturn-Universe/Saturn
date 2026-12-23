import { isMainThread } from 'node:worker_threads';

// Observe the main thread only. process.cpuUsage and RSS cover all threads.
// Use a timer for the second sample because signal handlers can distort ELU.
if (isMainThread && process.send) {
  const interval = globalThis.setInterval;
  const ticks = new Map();
  globalThis.setInterval = (work, ms, ...args) =>
    interval(
      function (...values) {
        ticks.set(ms, (ticks.get(ms) ?? 0) + 1);
        return work.apply(this, values);
      },
      ms,
      ...args,
    );
  process.on('message', (message) => {
    if (!message?.sampleIdleMs) return;
    const cpu = process.cpuUsage(),
      loop = performance.eventLoopUtilization(),
      usage = process.resourceUsage();
    const start = performance.now(),
      rss = process.memoryUsage.rss();
    ticks.clear();
    setTimeout(() => {
      const elapsedMs = performance.now() - start;
      const { user, system } = process.cpuUsage(cpu);
      process.send({
        elapsedMs,
        cpuMs: (user + system) / 1000,
        mainLoopActiveMs: performance.eventLoopUtilization(loop).active,
        rssStart: rss,
        rssEnd: process.memoryUsage.rss(),
        fsWrite: process.resourceUsage().fsWrite - usage.fsWrite,
        intervalTicks: Object.fromEntries(ticks),
      });
    }, message.sampleIdleMs);
  });
}
