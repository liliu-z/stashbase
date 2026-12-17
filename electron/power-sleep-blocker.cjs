/**
 * Keeps the OS from idling into system sleep while long-running StashBase work
 * (active Agent turns or headless scheduled runs) is in progress.
 *
 * Uses `prevent-app-suspension` so the display can still dim or sleep normally
 * and user-initiated suspend (closing the lid / sleep button) still works.
 */
function createPowerSleepBlocker({
  powerSaveBlocker,
  report = () => {},
} = {}) {
  const sources = new Set();
  let blockerId = null;
  let disposed = false;

  const start = () => {
    if (blockerId !== null || disposed || !powerSaveBlocker) return;
    try {
      blockerId = powerSaveBlocker.start('prevent-app-suspension');
    } catch (error) {
      blockerId = null;
      report(error);
    }
  };

  const stop = () => {
    if (blockerId === null) return;
    const id = blockerId;
    blockerId = null;
    try {
      if (!powerSaveBlocker || powerSaveBlocker.isStarted(id)) {
        powerSaveBlocker?.stop(id);
      }
    } catch (error) {
      report(error);
    }
  };

  return {
    setActive(source, active) {
      if (disposed || typeof source !== 'string' || !source) return;
      if (active) sources.add(source);
      else sources.delete(source);
      if (sources.size > 0) start();
      else stop();
    },
    isActive() {
      return blockerId !== null;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      sources.clear();
      stop();
    },
  };
}

module.exports = { createPowerSleepBlocker };
