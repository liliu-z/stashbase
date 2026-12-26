/**
 * Tracks OS suspend/resume transitions reported by Electron main (and inferred
 * from large wall-clock wake jumps as a fallback) so transport disconnects
 * caused by system sleep are classified as expected interruptions rather than
 * application errors.
 */
export type PowerLifecycleStage = 'suspend' | 'resume';

const SUSPEND_CORRELATION_WINDOW_MS = 15_000;
const WAKE_MONITOR_INTERVAL_MS = 5_000;
const WAKE_GAP_THRESHOLD_MS = 15_000;

export interface PowerLifecycleTracker {
  record(stage: PowerLifecycleStage, at?: number): void;
  observeWakeTick(elapsedMs: number, at?: number): void;
  isSuspendWindow(at?: number): boolean;
  reset(): void;
}

export function createPowerLifecycle({
  now = Date.now,
  correlationWindowMs = SUSPEND_CORRELATION_WINDOW_MS,
  wakeGapThresholdMs = WAKE_GAP_THRESHOLD_MS,
}: {
  now?: () => number;
  correlationWindowMs?: number;
  wakeGapThresholdMs?: number;
} = {}): PowerLifecycleTracker {
  let suspended = false;
  let lastSuspendAt: number | undefined;
  let lastResumeAt: number | undefined;

  return {
    record(stage, at = now()) {
      if (stage === 'suspend') {
        suspended = true;
        lastSuspendAt = at;
      } else {
        suspended = false;
        lastResumeAt = at;
      }
    },
    observeWakeTick(elapsedMs, at = now()) {
      if (elapsedMs >= wakeGapThresholdMs) {
        suspended = false;
        lastResumeAt = at;
        return;
      }
      // Self-heal if the OS dropped a `resume` notification after waking up
      // (including backward wall-clock adjustments from NTP sync on wake).
      if (suspended && lastSuspendAt !== undefined && (at < lastSuspendAt || at - lastSuspendAt > correlationWindowMs)) {
        suspended = false;
      }
    },
    isSuspendWindow(at = now()) {
      if (suspended) return true;
      if (lastResumeAt !== undefined && at >= lastResumeAt && at - lastResumeAt <= correlationWindowMs) {
        return true;
      }
      if (lastSuspendAt !== undefined && at >= lastSuspendAt && at - lastSuspendAt <= correlationWindowMs) {
        return true;
      }
      return false;
    },
    reset() {
      suspended = false;
      lastSuspendAt = undefined;
      lastResumeAt = undefined;
    },
  };
}

export const powerLifecycle = createPowerLifecycle();

export function startPowerWakeMonitor(
  lifecycle: PowerLifecycleTracker = powerLifecycle,
  {
    intervalMs = WAKE_MONITOR_INTERVAL_MS,
    now = Date.now,
    onWake,
  }: {
    intervalMs?: number;
    now?: () => number;
    onWake?: () => void;
  } = {},
): () => void {
  let lastTick = now();
  const timer = setInterval(() => {
    const current = now();
    const elapsed = current - lastTick;
    lastTick = current;
    lifecycle.observeWakeTick(elapsed, current);
    if (elapsed >= WAKE_GAP_THRESHOLD_MS) onWake?.();
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
