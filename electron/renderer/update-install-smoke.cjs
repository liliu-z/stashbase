'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createUpdateManager } = require('../update-manager.cjs');
const { createUpdateInstaller } = require('../update-install-strategy.cjs');
const { createWindowLifecycleUpdateBarrier } = require('../update-window-barrier.cjs');

function macHandoff(root, installed) {
  const { MacUpdater } = require('electron-updater/out/MacUpdater');
  const native = new EventEmitter();
  let nativeChecks = 0;
  let nativeFeed;
  let firstFeed;
  native.setFeedURL = (feed) => { nativeFeed = feed; firstFeed ??= feed.url; };
  native.getFeedURL = () => nativeFeed.url;
  native.checkForUpdates = () => { nativeChecks += 1; };
  native.quitAndInstall = installed;
  const updater = Object.assign(Object.create(MacUpdater.prototype), {
    nativeUpdater: native, squirrelDownloadedUpdate: false,
    autoRunAppAfterInstall: true,
    _logger: { info() {}, warn() {} },
  });
  const stale = () => native.emit('update-downloaded', {}, '', '', new Date(), `${firstFeed}/old.zip`);
  return {
    updater,
    async download(version) {
      const downloadedFile = path.join(root, `${version}.zip`);
      await fs.writeFile(downloadedFile, version);
      return updater.updateDownloaded({ url: new URL(`https://example.test/${version}.zip`), info: { size: version.length } }, { version, downloadedFile });
    },
    stale,
    async finish() {
      assert.equal(nativeChecks, 2);
      assert.notEqual(nativeFeed.url, firstFeed);
      const response = await fetch(nativeFeed.url, { headers: nativeFeed.headers });
      assert.equal(response.status, 200);
      const feed = await response.json();
      assert.equal(await (await fetch(feed.url)).text(), '2.3.0');
      native.emit('update-downloaded', {}, '', '', new Date(), feed.url);
    },
    dispose() {
      updater.closeServerIfExists();
      native.removeAllListeners();
    },
  };
}

function desktopHandoff(root, installed) {
  const updater = new EventEmitter();
  let payload;
  const launches = [];
  const windows = process.platform === 'win32';
  updater.quitAndInstall = (isSilent, isForceRunAfter) => {
    if (payload.version === '2.1.0') throw new Error('controlled native preparation failure');
    if (windows) {
      // Use the pinned NSIS argument builder. Never spawn a process or quit Electron.
      const { NsisUpdater } = require('electron-updater/out/NsisUpdater');
      NsisUpdater.prototype.doInstall.call({
        installerPath: payload.downloadedFile,
        spawnLog: async (file, args) => { launches.push([file, args]); },
      }, { isSilent, isForceRunAfter });
    } else {
      assert.deepEqual([isSilent, isForceRunAfter, updater.autoRunAppAfterInstall], [false, false, false]);
      updater.emit('appimage-filename-updated', payload.downloadedFile);
    }
    installed();
  };
  return {
    updater,
    async download(version) {
      const downloadedFile = path.join(root, `StashBase ${version}.${windows ? 'exe' : 'AppImage'}`);
      await fs.writeFile(downloadedFile, version);
      payload = { version, downloadedFile };
      updater.emit('update-downloaded', payload);
    },
    options: windows ? {} : {
      appImagePath: path.join(root, 'StashBase 2.0.0.AppImage'),
      fileExists: (file) => file === payload.downloadedFile,
      app: { relaunch: (options) => launches.push(options) },
    },
    finish() {
      assert.equal(payload.version, '2.3.0');
      assert.deepEqual(launches, windows
        ? [[payload.downloadedFile, ['--updated', '/S', '--force-run']]]
        : [{ execPath: payload.downloadedFile }]);
    },
  };
}

/** Both real renderers use the authorized preload and production install barrier.
 * Control the download source and intercept OS handoff without replacing the app. */
async function runUpdateInstallSmoke({ windows, lifecycle, isLiveWindow, updatePort, publish }) {
  const barrier = createWindowLifecycleUpdateBarrier({
    lifecycle: () => lifecycle, getWindows: () => windows, isLiveWindow,
    onBlocked: () => { throw new Error('built renderers refused the update save'); },
  });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stashbase-update-recheck-'));
  let installs = 0;
  const installed = () => {
    assert.ok(windows.every((win) => !win.isEnabled()));
    installs += 1;
  };
  const mac = process.platform === 'darwin';
  const handoff = mac ? macHandoff(root, installed) : desktopHandoff(root, installed);
  let latest = '2.1.0';
  let downloads = 0;
  const updater = Object.assign(handoff.updater, {
    async checkForUpdates() {
      this.emit('checking-for-update');
      this.emit('update-available', { version: latest });
    },
    async downloadUpdate() {
      downloads += 1;
      await handoff.download(latest);
    },
  });
  const manager = createUpdateManager({
    updater, currentVersion: '2.0.0', isPackaged: true,
    readAutoCheck: async () => false, onStateChange: publish,
    beforeInstall: barrier.prepare, afterInstallFailure: barrier.revoke,
    installUpdate: createUpdateInstaller({ updater, platform: process.platform, ...handoff.options }),
  });
  const previous = { ...updatePort };
  Object.assign(updatePort, manager);
  const invoke = async (win, action) => {
    const result = await win.webContents.executeJavaScript(`window.stashbase.updates.${action}()`);
    assert.equal(result.ok, true);
    return result.snapshot;
  };
  const assertRecovered = () => {
    assert.equal(manager.getState().phase, 'error');
    assert.equal(barrier.isActive(), false);
    assert.ok(windows.every((win) => win.isEnabled()));
  };
  try {
    await manager.start();
    const checkReady = async () => {
      await invoke(windows[0], 'check');
      for (let attempt = 0; attempt < 200 && manager.getState().phase !== 'ready'; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      const snapshot = await invoke(windows[1], 'read');
      assert.equal(snapshot.phase, 'ready');
      assert.equal(snapshot.availableVersion, latest);
    };
    await checkReady();
    await checkReady();
    assert.equal(downloads, 1);
    const first = await invoke(windows[0], 'primaryAction');
    if (mac) {
      assert.equal(first.phase, 'installing');
      updater.emit('error', new Error('controlled native preparation failure'));
      handoff.stale();
    } else {
      assert.equal(first.phase, 'error');
    }
    assertRecovered();
    assert.equal(installs, 0);
    latest = '2.3.0';
    await checkReady();
    assert.equal(downloads, 2);
    assert.equal(installs, 0);
    assert.equal((await invoke(windows[1], 'primaryAction')).phase, 'installing');
    assert.ok(windows.every((win) => !win.isEnabled()));
    assert.equal(barrier.isActive(), true);
    if (mac) {
      handoff.stale();
      assert.equal(installs, 0);
    }
    await handoff.finish();
    assert.equal(installs, 1);
    updater.emit('error', new Error('controlled install failure'));
    assertRecovered();
    console.log(`${process.platform} update IPC, two-window save, replacement install and rollback passed`);
  } finally {
    Object.assign(updatePort, previous);
    barrier.revoke();
    manager.dispose();
    handoff.dispose?.();
    await fs.rm(root, { recursive: true, force: true });
  }
}

module.exports = { runUpdateInstallSmoke };
