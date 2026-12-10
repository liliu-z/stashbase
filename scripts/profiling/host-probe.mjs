// Loaded into a profiled host with `--import` (see `hostProbeArguments` and
// `readHostProbe` in harness.mjs). Answers requests on the IPC channel with the event-loop delay
// and utilisation since the previous request, and the host's memory. Product
// code is unchanged; without an IPC channel this module does nothing.
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

if (process.send) {
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  let since = performance.eventLoopUtilization();
  const ms = (nanoseconds) => Math.round(nanoseconds / 1e4) / 100;
  const mb = (bytes) => Math.round(bytes / 1e6);
  process.on('message', (message) => {
    if (message?.type !== 'stashbase-host-probe') return;
    const utilization = performance.eventLoopUtilization(since);
    const memory = process.memoryUsage();
    process.send({
      type: 'stashbase-host-probe',
      id: message.id,
      loop: {
        p50Ms: ms(delay.percentile(50)),
        p99Ms: ms(delay.percentile(99)),
        maxMs: ms(delay.max),
        utilization: Math.round(utilization.utilization * 1000) / 1000,
      },
      memory: { rssMb: mb(memory.rss), heapUsedMb: mb(memory.heapUsed), peakRssMb: mb(process.resourceUsage().maxRSS * 1024) },
    });
    delay.reset();
    since = performance.eventLoopUtilization();
  });
  // The channel must not keep the host running after its own shutdown.
  process.channel?.unref();
}
