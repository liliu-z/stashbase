const DEFAULT_RELEASE_URL = 'https://github.com/liliu-z/stashbase/releases/latest';
const STORE_PRODUCT_ID = '9N1Z6TB2H2P5';
const STORE_RELEASE_URL = `https://apps.microsoft.com/detail/${STORE_PRODUCT_ID}`;
const STORE_MANIFEST_URL = 'https://downloads.stashbase.ai/microsoft-store.json';
const STORE_CHECK_TIMEOUT_MS = 15_000;
const DEFAULT_STARTUP_DELAY_MS = 30_000;
const DEFAULT_CHECK_INTERVAL_MS = 15 * 60 * 1000;
const UPDATE_SIMULATIONS = new Set(['off', 'available', 'downloading', 'ready', 'installing', 'error']);
const CHECK_NETWORK_ERRORS = new Set([
  'ERR_INTERNET_DISCONNECTED', 'ERR_NETWORK_CHANGED',
  'ERR_NETWORK_IO_SUSPENDED', 'ERR_NAME_NOT_RESOLVED',
  'ETIMEDOUT', 'ERR_TIMED_OUT', 'ERR_CONNECTION_CLOSED', 'ERR_CONNECTION_RESET',
]);
const WRAPPED_CHECK_NETWORK_ERROR = /Unable to find latest version on GitHub \([^\r\n]+\), please ensure a production release exists: Error: (?:net::(ERR_[A-Z_]+)(?:\s|$)|Update request received no data for \d+(?:\.\d+)? seconds\.)/;

function checkNetworkError(error) {
  const code = error?.code ?? /^net::(ERR_[A-Z_]+)(?:\s|$)/.exec(errorMessage(error))?.[1];
  if (CHECK_NETWORK_ERRORS.has(code)) return true;
  // GitHubProvider wraps the request failure, sometimes twice, and appends
  // the release XML. Inspect only its known request wrapper, never feed text
  // or arbitrary errors (in particular integrity/certificate failures).
  if (!['ERR_UPDATER_INVALID_RELEASE_FEED', 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND'].includes(code)) return false;
  const explanation = errorMessage(error).split('\nXML:', 1)[0];
  const match = WRAPPED_CHECK_NETWORK_ERROR.exec(explanation);
  if (!match) return false;
  return match[1] ? CHECK_NETWORK_ERRORS.has(match[1]) : true;
}

function parseSemver(version, { strict = false } = {}) {
  const match = (strict ? /^(\d+)\.(\d+)\.(\d+)$/ : /^(\d+)\.(\d+)\.(\d+)/).exec(String(version ?? '').trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function isNewerVersion(candidate, current) {
  const next = parseSemver(candidate, { strict: true });
  const running = parseSemver(current);
  if (!next || !running) return false;
  for (let i = 0; i < 3; i += 1) {
    if (next[i] !== running[i]) return next[i] > running[i];
  }
  return false;
}

function createStoreVersionChecker({
  fetch,
  url = STORE_MANIFEST_URL,
  productId = STORE_PRODUCT_ID,
  timeoutMs = STORE_CHECK_TIMEOUT_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  return async function fetchStoreVersion() {
    const controller = new AbortController();
    const timer = setTimer(() => controller.abort(new Error('Store version check timed out')), timeoutMs);
    timer?.unref?.();
    try {
      const response = await fetch(url, {
        cache: 'no-store',
        headers: { accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response?.ok) throw new Error(`Store version manifest returned HTTP ${response?.status ?? 'error'}`);
      const manifest = await response.json();
      if (!manifest || typeof manifest !== 'object' || manifest.productId !== productId) {
        throw new Error('Store version manifest product mismatch');
      }
      if (typeof manifest.version !== 'string' || !parseSemver(manifest.version, { strict: true })) {
        throw new Error('Store version manifest has an invalid version');
      }
      return manifest.version;
    } finally {
      clearTimer(timer);
    }
  };
}

function nextPatchVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version));
  if (!match) return '9.9.9';
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

function errorMessage(error) {
  if (error instanceof Error && error.message) return error.message;
  return String(error || 'Update check failed');
}

/**
 * Main-process desktop update state machine. The renderer receives snapshots;
 * it never talks to GitHub or electron-updater directly.
 */
function createUpdateManager(options) {
  const {
    updater,
    currentVersion,
    isPackaged,
    isWindowsStore = false,
    fetchStoreVersion = null,
    readAutoCheck,
    beforeInstall,
    installUpdate,
    afterInstallFailure = () => {},
    openReleasePage,
    onStateChange = () => {},
    onDiagnostic = () => {},
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    startupDelayMs = DEFAULT_STARTUP_DELAY_MS,
    checkIntervalMs = DEFAULT_CHECK_INTERVAL_MS,
    debugEnabled = false,
    now = Date.now,
    activityIntervalMs = 5 * 60 * 1000,
  } = options;

  let state = {
    phase: isWindowsStore ? 'store' : isPackaged ? 'idle' : 'unsupported',
    currentVersion,
    autoCheckEnabled: true,
    ...(isPackaged ? {} : { message: 'Update checks are available in packaged builds.' }),
  };
  let timer = null;
  let disposed = false;
  let started = false;
  let startPromise = null;
  let checking = null;
  let silentCheck = false;
  let checkAvailabilityMatched = false;
  let downloading = null;
  let downloadedVersion = null;
  let retainedDownload = null;
  let lastCheckAt = null;
  let updateSimulation = 'off';
  let installAttempt = null;
  let restartPromise = null;

  function snapshot() {
    const simulation = { enabled: debugEnabled, value: updateSimulation };
    if (!debugEnabled || updateSimulation === 'off') return { ...state, simulation };

    const availableVersion = nextPatchVersion(currentVersion);
    const simulated = {
      ...state,
      availableVersion,
      percent: undefined,
      message: undefined,
      simulation,
    };
    switch (updateSimulation) {
      case 'downloading': return { ...simulated, phase: 'downloading', percent: 42 };
      case 'ready': return { ...simulated, phase: 'ready', percent: 100 };
      case 'installing': return { ...simulated, phase: 'installing', percent: 100 };
      case 'error': return { ...simulated, phase: 'error', message: 'Simulated update failure.' };
      default: return { ...simulated, phase: 'available' };
    }
  }

  function publish(patch) {
    if (disposed) return snapshot();
    state = { ...state, ...patch };
    onStateChange(snapshot());
    return snapshot();
  }

  function cancelScheduledCheck() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }

  const canCheckStore = () => isWindowsStore && isPackaged && typeof fetchStoreVersion === 'function';

  function scheduleCheck(delayMs = checkIntervalMs) {
    cancelScheduledCheck();
    if (disposed || !isPackaged) return;
    if (isWindowsStore) {
      if (!canCheckStore()) return;
    } else if (!state.autoCheckEnabled) {
      return;
    }
    timer = setTimer(() => {
      timer = null;
      void check({ manual: false });
    }, delayMs);
    timer?.unref?.();
  }

  function surfaceCheck() {
    if (!silentCheck) return;
    silentCheck = false;
    if (checking && state.phase === 'ready') {
      publish({ phase: 'checking', message: undefined, checkFailed: false });
    }
  }

  function onChecking() {
    if (silentCheck) return;
    publish({ phase: 'checking', message: undefined, checkFailed: false });
  }

  function onAvailable(info = {}) {
    if (downloadedVersion && info.version === downloadedVersion) {
      checkAvailabilityMatched = true;
      publish({
        phase: 'ready', availableVersion: downloadedVersion, percent: 100,
        message: undefined, checkFailed: false,
      });
      return;
    }
    // Once a different release is selected, the native updater may replace its
    // pending payload. Do not offer the previous installer after a failed download.
    downloadedVersion = null;
    retainedDownload = null;
    silentCheck = false;
    publish({
      phase: 'available',
      availableVersion: typeof info.version === 'string' ? info.version : state.availableVersion,
      percent: undefined,
      message: undefined,
    });
  }

  function onNotAvailable() {
    downloadedVersion = null;
    retainedDownload = null;
    silentCheck = false;
    publish({
      phase: 'current',
      availableVersion: undefined,
      percent: undefined,
      message: undefined,
    });
  }

  function onDownloadProgress(progress = {}) {
    const percent = Number.isFinite(progress.percent)
      ? Math.max(0, Math.min(100, Math.round(progress.percent)))
      : undefined;
    publish({ phase: 'downloading', percent, message: undefined });
  }

  function onDownloaded(info = {}) {
    downloadedVersion = typeof info.version === 'string' ? info.version : state.availableVersion;
    publish({
      checkFailed: false,
      phase: 'ready',
      availableVersion: typeof info.version === 'string' ? info.version : state.availableVersion,
      percent: 100,
      message: undefined,
    });
  }

  const reportedErrors = new WeakSet();
  function onError(error) {
    const stage = silentCheck ? 'checking' : state.phase;
    if (!error || typeof error !== 'object' || !reportedErrors.has(error)) {
      if (error && typeof error === 'object') reportedErrors.add(error);
      const severity = (stage === 'checking' || stage === 'downloading') && checkNetworkError(error) ? 'warning' : 'error';
      try { onDiagnostic(error, { stage, target_version: state.availableVersion }, severity); } catch { /* reporting is optional */ }
    }
    if (retainedDownload) {
      publish({
        phase: 'ready', availableVersion: retainedDownload, percent: 100,
        checkFailed: true, message: errorMessage(error),
      });
      return;
    }
    if (stage === 'checking') {
      publish({ phase: 'check-failed', message: errorMessage(error), availableVersion: undefined, percent: undefined });
      return;
    }
    if (state.phase === 'installing') {
      installAttempt = null;
      restartPromise = null;
      afterInstallFailure();
    }
    publish({ phase: 'error', message: errorMessage(error), percent: undefined });
  }

  const listeners = [
    ['checking-for-update', onChecking],
    ['update-available', onAvailable],
    ['update-not-available', onNotAvailable],
    ['download-progress', onDownloadProgress],
    ['update-downloaded', onDownloaded],
    ['error', onError],
  ];

  async function readPreference() {
    try {
      return await readAutoCheck() === true;
    } catch {
      // Keep the last known choice when the local config service is briefly
      // unavailable. A fresh install begins with the documented default-on.
      return state.autoCheckEnabled;
    }
  }

  function start() {
    if (startPromise) return startPromise;
    if (disposed) return Promise.resolve(snapshot());
    started = true;
    // check() starts each download itself: electron-updater's own autoDownload
    // hands back a download promise nobody awaits, so a failure would escape
    // onError as an unhandled rejection.
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.allowPrerelease = false;
    updater.allowDowngrade = false;
    updater.disableWebInstaller = true;
    if (!isWindowsStore) {
      for (const [name, listener] of listeners) updater.on(name, listener);
    }
    startPromise = (async () => {
      const autoCheckEnabled = await readPreference();
      if (disposed) return snapshot();
      publish({ autoCheckEnabled });
      if (isWindowsStore ? canCheckStore() : autoCheckEnabled) scheduleCheck(startupDelayMs);
      return snapshot();
    })();
    return startPromise;
  }

  async function refreshPreference({ checkIfEnabled = true } = {}) {
    if (!started) await start();
    const wasEnabled = state.autoCheckEnabled;
    const autoCheckEnabled = await readPreference();
    publish({ autoCheckEnabled });
    if (isWindowsStore) return snapshot();
    if (!autoCheckEnabled) {
      cancelScheduledCheck();
    } else if (checkIfEnabled && !wasEnabled) {
      void check({ manual: false });
    } else {
      scheduleCheck(checkIntervalMs);
    }
    return snapshot();
  }

  async function checkStore() {
    if (!canCheckStore()) return snapshot();
    if (checking) return checking;
    cancelScheduledCheck();
    lastCheckAt = now();
    const work = Promise.resolve().then(async () => {
      try {
        const latest = await fetchStoreVersion();
        if (disposed || typeof latest !== 'string') return snapshot();
        if (isNewerVersion(latest, currentVersion)) {
          if (state.phase !== 'store-available' || state.availableVersion !== latest) {
            publish({ phase: 'store-available', availableVersion: latest, message: undefined });
          }
        } else if (state.phase !== 'store' || state.availableVersion !== undefined) {
          publish({ phase: 'store', availableVersion: undefined, message: undefined });
        }
      } catch {
        // Store checks are advisory: keep the current Store state quietly on
        // offline/timeout/manifest failures rather than interrupting the reader.
      } finally {
        if (checking === work) checking = null;
        scheduleCheck(checkIntervalMs);
      }
      return snapshot();
    });
    checking = work;
    return checking;
  }

  async function check({ manual = true } = {}) {
    await start();
    if (disposed) return snapshot();
    if (isWindowsStore) return checkStore();
    if (checking) {
      if (manual) surfaceCheck();
      return checking;
    }
    if (!isPackaged) {
      return publish({ phase: 'unsupported', message: 'Update checks are available in packaged builds.' });
    }
    if (downloading || ['checking', 'downloading', 'installing'].includes(state.phase)) {
      if (timer === null) scheduleCheck(checkIntervalMs);
      return snapshot();
    }
    if (!manual && !state.autoCheckEnabled) return snapshot();
    cancelScheduledCheck();
    lastCheckAt = now();
    retainedDownload = state.phase === 'ready' ? downloadedVersion : null;
    silentCheck = !manual && Boolean(retainedDownload);
    checkAvailabilityMatched = false;
    if (!silentCheck) {
      publish({ phase: 'checking', message: undefined, checkFailed: false });
    }
    const work = Promise.resolve().then(async () => {
      try {
        await updater.checkForUpdates();
        if (state.phase === 'checking' && checkAvailabilityMatched && downloadedVersion) {
          publish({
            phase: 'ready', availableVersion: downloadedVersion, percent: 100,
            message: undefined, checkFailed: false,
          });
        }
        // A found release downloads in the background. The check itself
        // ends here; the download reports through its own phases.
        void download();
      } catch (error) {
        // electron-updater can emit the error before rejecting the check.
        // Do not turn that settled check into a second, generic update failure.
        if (state.phase !== 'check-failed') onError(error);
      } finally {
        if (checking === work) {
          checking = null;
          silentCheck = false;
          retainedDownload = null;
          checkAvailabilityMatched = false;
        }
        if (state.autoCheckEnabled) scheduleCheck(checkIntervalMs);
      }
      return snapshot();
    });
    checking = work;
    return checking;
  }

  async function checkOnActivity() {
    // Focus and resume share one throttle across all windows. They neither
    // postpone the periodic timer when throttled nor override the saved choice.
    if (!started || disposed) return snapshot();
    await start();
    if (lastCheckAt !== null && now() >= lastCheckAt && now() - lastCheckAt < activityIntervalMs) return snapshot();
    return check({ manual: false });
  }

  async function installReadyUpdate() {
    if (checking || downloading || state.phase !== 'ready') return snapshot();
    const attempt = {};
    installAttempt = attempt;
    publish({ phase: 'installing', message: undefined });
    try {
      const mayInstall = await beforeInstall();
      // An updater error can arrive while the save replies are pending.
      if (installAttempt !== attempt) return snapshot();
      if (!mayInstall) {
        publish({ phase: 'ready' });
        return snapshot();
      }
      installUpdate();
    } catch (error) {
      // Platform adapters may both emit electron-updater's error event and
      // throw the same synchronous failure. onError already rolled back the
      // close approvals in that case.
      if (installAttempt === attempt && state.phase !== 'error') onError(error);
    }
    return snapshot();
  }

  async function download() {
    if (downloading || state.phase !== 'available') return;
    publish({ phase: 'downloading', percent: 0, message: undefined });
    // update-downloaded can arrive before the dependency's download promise
    // settles. Keep that whole flight exclusive, including its ready tail.
    const work = Promise.resolve().then(() => updater.downloadUpdate()).catch(onError).finally(() => {
      if (downloading === work) downloading = null;
    });
    downloading = work;
    return work;
  }

  async function primaryAction() {
    await start();
    if (isWindowsStore && !disposed) {
      await openDownloadPage();
      return snapshot();
    }
    if (disposed) return snapshot();
    if (restartPromise) return restartPromise;
    const hasReadyDownload = state.phase === 'ready' || Boolean(checking && retainedDownload);
    if (!hasReadyDownload) return snapshot();
    const allowOfflineInstall = state.checkFailed === true;
    const work = (async () => {
      // A failed recheck already tells the reader that this installer may be
      // older. When no check is in flight, preserve their explicit choice to
      // install that ready download immediately.
      if (allowOfflineInstall && !checking) {
        await downloading;
        if (disposed) return snapshot();
        return installReadyUpdate();
      }
      // Otherwise refresh an offer that may have waited for days (or join an
      // in-flight background check without losing this click). Download any
      // successor before asking windows to save, and never silently install
      // the previous version unless the reader already accepted an offline install.
      await downloading;
      if (disposed) return snapshot();
      await check({ manual: true });
      await downloading;
      if (disposed) return snapshot();
      if (state.checkFailed && !allowOfflineInstall) return snapshot();
      // A finished download only waits. Restarting is always the reader's own
      // click, never a consequence of the download completing.
      return installReadyUpdate();
    })();
    restartPromise = work;
    try {
      return await work;
    } finally {
      if (restartPromise === work) restartPromise = null;
    }
  }

  async function openDownloadPage() {
    await openReleasePage(isWindowsStore ? STORE_RELEASE_URL : DEFAULT_RELEASE_URL);
    return true;
  }

  function setUpdateSimulation(simulation) {
    if (!debugEnabled) throw new Error('Update test controls are available in development builds only.');
    if (!UPDATE_SIMULATIONS.has(simulation)) throw new Error('Invalid update simulation.');
    updateSimulation = simulation;
    const next = snapshot();
    onStateChange(next);
    return next;
  }

  function dispose() {
    disposed = true;
    cancelScheduledCheck();
    for (const [name, listener] of listeners) updater.removeListener(name, listener);
  }

  return {
    start,
    check,
    checkOnActivity,
    refreshPreference,
    primaryAction,
    openDownloadPage,
    setUpdateSimulation,
    getState: snapshot,
    dispose,
  };
}

module.exports = {
  createUpdateManager,
  createStoreVersionChecker,
};
