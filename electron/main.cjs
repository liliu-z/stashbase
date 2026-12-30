/**
 * Electron main process for StashBase.
 *
 * Boots the Express server as a child process and serves the application UI
 * from its privileged app:// origin. Explicit Vite development keeps using
 * the loopback development origin. Quitting the app kills the server.
 *
 * The renderer is sandboxed; replacement capabilities cross only through the
 * bundled, typed preload bridge.
 */

const { app, BrowserWindow, dialog, ipcMain, Menu, Notification, Tray, nativeImage, nativeTheme, net, powerMonitor, powerSaveBlocker, protocol, session, shell } = require('electron');
const { autoUpdater } = require('electron-updater');
const { installUpdateRequestTimeout } = require('./updates/network-timeout.cjs');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  readServerLogTail,
  readDevelopmentExternalFileToken,
  requestJson,
} = require('./main-probe.cjs');
const { createAppLifecycleGate } = require('./app-lifecycle-gate.cjs');
const { createPowerSleepBlocker } = require('./power-sleep-blocker.cjs');
const { createDeepLinkController } = require('./deep-links.cjs');
const { createServerHost } = require('./server-host.cjs');
const { createUpdateInstaller } = require('./update-install-strategy.cjs');
const { createUpdateManager, createStoreVersionChecker } = require('./update-manager.cjs');
const { createWindowLifecycleUpdateBarrier } = require('./update-window-barrier.cjs');
const { createWindowRestoreRecord, foldersToRestore, reopenFolders } = require('./window-restore.cjs');
const {
  APP_ORIGIN,
  APP_URL,
  installAppProtocol,
  registerAppScheme,
} = require('./app-protocol.cjs');
const {
  applicationWindowWebPreferences,
  isAllowedApplicationUrl,
  secureApplicationWindow,
  authorizeApplicationMicrophone,
} = require('./window-security.cjs');
const { installRequestAuthorization } = require('./renderer/requests.cjs');
const {
  applicationWindowChromeOptions,
  classifyProtocolLaunch,
  createApplicationMenuTemplate,
  createSingleFlight,
  createWindowRegistry,
  focusWindow,
  openOrFocusFolder,
  releaseWindowContextWithRetry,
  shouldQuitAfterLastWindow,
  windowLifecycleShortcutAction,
} = require('./multi-window.cjs');

registerAppScheme(protocol);

function parsePortArg(argv, fallback) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--port=')) return Number(a.slice(7)) || fallback;
    if (a === '--port') return Number(argv[i + 1]) || fallback;
  }
  return fallback;
}
const DEFAULT_SERVER_PORT = 8090;
const EXPLICIT_SERVER_PORT = parsePortArg(process.argv.slice(1), null);

// Use the IPv4 loopback address explicitly. The server binds to
// 127.0.0.1, and `localhost` may resolve to ::1 first on dual-stack
// systems — pointing the renderer at 127.0.0.1 sidesteps the silent
// "can't connect" race.
const SERVER_HOST = '127.0.0.1';
const USE_DEV_VITE = !app.isPackaged && process.env.STASHBASE_DEV_VITE === '1';
const ALLOW_PORT_FALLBACK = EXPLICIT_SERVER_PORT === null && !USE_DEV_VITE;
const SERVER_PROTOCOL_VERSION = 1;
const SERVER_SHUTDOWN_TOKEN = crypto.randomBytes(32).toString('hex');
const OAUTH_RETURN_TOKEN = crypto.randomBytes(32).toString('hex');
const EXTERNAL_FILE_TOKEN = crypto.randomBytes(32).toString('hex');
const PROJECT_ROOT = app.isPackaged ? app.getAppPath() : path.resolve(__dirname, '..');
const SERVER_ENTRY = app.isPackaged
  ? path.join(PROJECT_ROOT, 'dist', 'server', 'index.mjs')
  : path.join(PROJECT_ROOT, 'server', 'index.ts');
const RESOURCES_ROOT = app.isPackaged ? process.resourcesPath : PROJECT_ROOT;

const { createNativeDiagnostics, telemetryAvailable } = require('../dist/electron/diagnostics/native.cjs');
const { attachWindowDiagnostics, attachChildProcessDiagnostics, attachPowerDiagnostics } = require('./renderer/lifecycle-diagnostics.cjs');
const appSessionId = crypto.randomUUID();
const { createServerStartTelemetry } = require('../dist/electron/diagnostics/server-start.cjs');
const serverStartTelemetry = createServerStartTelemetry({
  version: app.getVersion(), distribution: app.isPackaged ? 'packaged' : 'source',
  fetch: (url, init) => net.fetch(url, init),
});
const nativeDiagnostics = createNativeDiagnostics({ available: telemetryAvailable(), distribution: app.isPackaged ? 'packaged' : 'source', version: app.getVersion() });
process.on('uncaughtExceptionMonitor', (error) => nativeDiagnostics.record(error, 'uncaught', { process: 'electron-main', app_session_id: appSessionId }));
const mainWindows = new Set();
const windowRegistry = createWindowRegistry({ platform: process.platform });
const replacementWindowCapabilities = new WeakMap();
let windowSmokeProbeAttached = false;

function attachWindowSmokeProbe(win) {
  const reportPath = process.env.STASHBASE_WINDOW_SMOKE_REPORT;
  if (!reportPath || windowSmokeProbeAttached) return;
  windowSmokeProbeAttached = true;

  let settled = false;
  let timer = null;
  const finish = (payload, exitCode) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    try {
      fs.writeFileSync(reportPath, JSON.stringify(payload, null, 2), 'utf8');
    } catch (error) {
      console.error('[electron] Failed to write window smoke report:', error);
    }
    if (exitCode === 0) app.quit();
    else app.exit(exitCode);
  };

  timer = setTimeout(() => {
    finish({ ok: false, error: 'Timed out waiting for packaged window mount' }, 1);
  }, 20_000);
  timer.unref();

  process.once('uncaughtException', (error) => {
    finish({ ok: false, error: `uncaughtException: ${error?.message || String(error)}` }, 1);
  });
  win.webContents.once('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    finish({
      ok: false,
      error: `did-fail-load (${errorCode}): ${errorDescription}`,
      url: validatedURL,
    }, 1);
  });
  win.webContents.once('render-process-gone', (_event, details) => {
    finish({ ok: false, error: `render-process-gone: ${details?.reason || 'unknown'}` }, 1);
  });
  win.webContents.once('did-finish-load', async () => {
    const deadline = Date.now() + 10_000;
    while (!settled && !win.isDestroyed() && Date.now() < deadline) {
      try {
        const snapshot = await win.webContents.executeJavaScript(`(() => ({
          url: location.href,
          rootChildCount: document.getElementById('root')?.childElementCount ?? 0,
          preloadReady: Boolean(
            window.stashbase
            && typeof window.stashbase.project === 'object'
            && typeof window.stashbase.windowLifecycle === 'object'
            && typeof window.stashbase.runtime === 'object'
          ),
        }))()`, true);
        if (snapshot && snapshot.rootChildCount > 0 && snapshot.preloadReady) {
          finish({ ok: true, ...snapshot }, 0);
          return;
        }
      } catch (error) {
        if (win.isDestroyed()) break;
        finish({ ok: false, error: `executeJavaScript failed: ${error?.message || String(error)}` }, 1);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    if (!settled) {
      finish({ ok: false, error: 'Renderer loaded but #root did not mount or preload bridge was missing' }, 1);
    }
  });
}
let mainWindowCapabilities = [];
let replacementWindowLifecycle = null;
let syncNativeHandler = null;
let replacementAppearance = null;
let replacementEditableContextMenu = null;
let replacementUpdates = null;
let scheduledTaskScheduler = null;
const sleepBlocker = createPowerSleepBlocker({
  powerSaveBlocker,
  report: (error) => console.warn('[electron] Power save blocker unavailable', error),
});
let desktopUpdateWindows = null;
let clockWarningOpen = false;
const lifecycleGate = createAppLifecycleGate({
  isUpdateActive: () => desktopUpdateWindows?.isActive() === true,
});
const serverHost = createServerHost({
  app,
  session,
  serverHost: SERVER_HOST,
  defaultPort: DEFAULT_SERVER_PORT,
  explicitPort: EXPLICIT_SERVER_PORT,
  allowPortFallback: ALLOW_PORT_FALLBACK,
  protocolVersion: SERVER_PROTOCOL_VERSION,
  projectRoot: PROJECT_ROOT,
  resourcesRoot: RESOURCES_ROOT,
  serverEntry: SERVER_ENTRY,
  shutdownToken: SERVER_SHUTDOWN_TOKEN,
  oauthReturnToken: OAUTH_RETURN_TOKEN,
  externalFileToken: EXTERNAL_FILE_TOKEN,
  appSessionId,
  serverStartTelemetry,
  nativeDiagnostics,
  lifecycleGate,
  syncNative: (input, signal) => syncNativeHandler?.(input, signal) ?? Promise.resolve(false),
  onPortChanged: () => {
    if (app.isReady()) syncRequestAuthorization();
  },
  onClockSkew: ({ seconds, serverTime }) => {
    nativeDiagnostics.record({ message: 'System clock differs from the authentication service time.', code: 'AUTH_CLOCK_SKEW' },
      'account-clock-skew', {
        app_session_id: appSessionId, host_instance_id: serverHost.getHostInstanceId(),
        stage: 'authentication', reason: seconds > 0 ? 'clock_ahead' : 'clock_behind',
        clock_skew_seconds: seconds, occurred_at: serverTime,
      }, 'warning');
    void showAccountClockWarning(seconds);
  },
});
const serverUrl = () => serverHost.serverUrl();
const RENDERER_ORIGIN = USE_DEV_VITE ? serverUrl() : APP_ORIGIN;
attachChildProcessDiagnostics(app, {
  appSessionId,
  hostInstanceId: () => serverHost.getHostInstanceId(),
  record: (...args) => nativeDiagnostics.record(...args),
  quitting: () => lifecycleGate.isClosing(),
});
let workspaceSessionRestoreWindow = null;
// Windows a launch reopened a project in also restore that project's tabs.
const reopenedProjectWindows = new WeakSet();
let projectEntry = null;
let replacementBoundaryInstalled = false;

function installReplacementBoundary() {
  if (replacementBoundaryInstalled) return;
  installAppProtocol({
    protocol,
    net,
    rendererRoot: path.join(PROJECT_ROOT, 'dist', 'renderer'),
    serverOrigin: serverUrl,
  });
  const boundary = require(path.join(
    PROJECT_ROOT,
    'dist',
    'electron',
    'project',
    'dialog.cjs',
  ));
  const externalNavigation = require(path.join(
    PROJECT_ROOT,
    'dist',
    'electron',
    'external-navigation',
    'handler.cjs',
  ));
  const externalFiles = require(path.join(
    PROJECT_ROOT,
    'dist',
    'electron',
    'external-files',
    'handler.cjs',
  ));
  const lifecycle = require(path.join(
    PROJECT_ROOT,
    'dist',
    'electron',
    'project',
    'lifecycle.cjs',
  ));
  const workspaceSession = require(path.join(
    PROJECT_ROOT,
    'dist',
    'electron',
    'workspace',
    'session.cjs',
  ));
  const windowLifecycle = require(path.join(
    PROJECT_ROOT,
    'dist',
    'electron',
    'window',
    'lifecycle.cjs',
  ));
  const windowAppearance = require(path.join(
    PROJECT_ROOT,
    'dist',
    'electron',
    'window',
    'appearance.cjs',
  ));
  const textServices = require(path.join(
    PROJECT_ROOT,
    'dist',
    'electron',
    'text-services',
    'ipc.cjs',
  ));
  replacementEditableContextMenu = require(path.join(
    PROJECT_ROOT,
    'dist',
    'electron',
    'text-services',
    'context-menu.cjs',
  )).editableContextMenu;
  const updates = require(path.join(
    PROJECT_ROOT,
    'dist',
    'electron',
    'updates',
    'ipc.cjs',
  ));
  const notifications = require(path.join(PROJECT_ROOT, 'dist', 'electron', 'notifications', 'ipc.cjs'));
  const nativeNotifications = require(path.join(PROJECT_ROOT, 'dist', 'electron', 'notifications', 'native.cjs'))
    .createNativeNotifications({ platform: process.platform, app, Notification,
      desktop: process.env.XDG_CURRENT_DESKTOP || process.env.DESKTOP_SESSION || '',
      openExternal: (url) => shell.openExternal(url),
    });
  const ipcBoundary = {
    BrowserWindow,
    ipcMain,
    expectedOrigins: new Set([RENDERER_ORIGIN]),
    isLiveWindow: (win) => isLiveMainWindow(win),
    hasCapability: (win, capability) => replacementWindowCapabilities.get(win)?.has(capability) === true,
  };
  const notificationService = notifications.registerNotifications({
    ...ipcBoundary,
    filePath: path.join(app.getPath('userData'), 'notifications.json'),
    supported: nativeNotifications.supported,
    settingsTarget: nativeNotifications.settingsTarget,
    openSettings: nativeNotifications.openSettings,
    indicators: require(path.join(PROJECT_ROOT, 'dist/electron/notifications/indicators.cjs')).createDesktopIndicators({
      platform: process.platform, app, Tray, Menu,
      image: (file) => nativeImage.createFromPath(file),
      iconDirectory: path.join(PROJECT_ROOT, 'electron/notifications/icons'),
      windows: () => [...mainWindows],
      openApp: () => { if (!focusLastMainWindow()) void initialWindowFlight.run(); },
      report: (error) => console.warn('[electron] Desktop status indicator unavailable', error),
    }),
    onActivityChanged: ({ working }) => { sleepBlocker.setActive('agent-sessions', working > 0); },
    isAppFocused: () => BrowserWindow.getFocusedWindow() !== null,
    createNotification: nativeNotifications.create,
  });
  app.once('will-quit', () => notificationService.dispose());
  const scheduledTasks = require(path.join(
    PROJECT_ROOT,
    'dist',
    'electron',
    'scheduled-tasks',
    'ipc.cjs',
  ));
  const { createScheduleServer, createScheduledTaskScheduler } = require(path.join(
    PROJECT_ROOT,
    'dist',
    'electron',
    'scheduled-tasks',
    'scheduler.cjs',
  ));
  const speechCapture = require(path.join(PROJECT_ROOT, 'dist', 'electron', 'speech', 'ipc.cjs'));
  const documentExport = require(path.join(
    PROJECT_ROOT,
    'dist',
    'electron',
    'document-export',
    'ipc.cjs',
  ));

  const documentExportClient = documentExport.createServerDocumentExportClient({
    getPort: () => serverHost.getPort(),
    internalToken: EXTERNAL_FILE_TOKEN,
    readFallbackToken: !app.isPackaged ? readDevelopmentExternalFileToken : undefined,
  });

  documentExport.registerDocumentExport({
    ...ipcBoundary,
    dialog,
    folderFor: (win) => windowRegistry.folderForWindow(win),
    convertDocx: documentExportClient.convertDocx,
    convertPdfHtml: documentExportClient.convertPdfHtml,
    notifyPublished: documentExportClient.notifyPublished,
    revealInFolder: (targetPath) => shell.showItemInFolder(targetPath),
  });
  mainWindowCapabilities = [
    documentExport.DOCUMENT_EXPORT_CAPABILITY,

    boundary.PROJECT_FOLDER_DIALOG_CAPABILITY,
    lifecycle.PROJECT_LIFECYCLE_CAPABILITY,
    workspaceSession.WORKSPACE_SESSION_CAPABILITY,
    windowLifecycle.WINDOW_LIFECYCLE_CAPABILITY,
    externalNavigation.EXTERNAL_NAVIGATION_CAPABILITY,
    externalFiles.EXTERNAL_FILES_CAPABILITY,
    updates.UPDATES_CAPABILITY,
    textServices.TEXT_SERVICES_CAPABILITY,
    speechCapture.SPEECH_CAPTURE_CAPABILITY,
    notifications.NOTIFICATIONS_CAPABILITY,
    scheduledTasks.SCHEDULED_TASKS_CAPABILITY,
  ];
  speechCapture.registerSpeechCapture({
    ...ipcBoundary,
    authorize: authorizeApplicationMicrophone,
  });
  externalNavigation.registerExternalNavigation({
    ...ipcBoundary,
    openExternal: (url) => shell.openExternal(url),
  });
  // A dropped file reaches the server only through main: preload reads the
  // path off the File, main stamps this window's identity, and the
  // process-private token keeps other local clients from granting reads.
  externalFiles.registerExternalFiles({
    ...ipcBoundary,
    windowIdFor: (win) => windowRegistry.idForWindow(win) ?? null,
    register: async (windowId, filePath) => {
      const body = JSON.stringify({ path: filePath });
      const send = (token) => requestJson(serverHost.getPort(), '/api/internal/external-files', 10_000, {
        method: 'POST',
        headers: {
          'content-length': Buffer.byteLength(body),
          'content-type': 'application/json',
          'x-stashbase-external-file-token': token,
          'x-stashbase-window-id': windowId,
        },
        body,
      });
      let result = await send(EXTERNAL_FILE_TOKEN);
      // A source launch may have reused a development server it did not
      // start; that server left its own token for main instead.
      const developmentToken = !app.isPackaged && result.statusCode === 403
        ? readDevelopmentExternalFileToken()
        : null;
      if (developmentToken) result = await send(developmentToken);
      return result.reachable && result.statusCode === 200 ? result.body : null;
    },
  });
  boundary.registerDialog({
    ...ipcBoundary,
    dialog,
  });
  projectEntry = lifecycle.registerLifecycle({
    ...ipcBoundary,
    liveWindows: () => [...mainWindows].filter((win) => isLiveMainWindow(win)),
    // A folder already showing somewhere is focused rather than opened twice,
    // which is the same rule the File menu and the protocol launch follow.
    openFolderWindow: async (win, folder, enterFolder, signal) => {
      const result = await openOrFocusFolder({
        createWindow,
        enterFolder,
        signal,
        folder,
        registry: windowRegistry,
        senderWindow: win,
      });
      rememberOpenProjects();
      return result.ok ? result.action : null;
    },
    setActiveFolder: (win, folder) => {
      const windowId = windowRegistry.idForWindow(win);
      const recorded = windowId ? windowRegistry.setFolder(windowId, folder) : false;
      if (recorded) rememberOpenProjects();
      return recorded;
    },
    windowsForFolder: async (folder) => (await windowRegistry.windowsByFolder(folder))
      .filter((win) => isLiveMainWindow(win)),
  });
  workspaceSession.registerWorkspaceSession({
    ...ipcBoundary,
    claimRestore: (win) => win === workspaceSessionRestoreWindow || reopenedProjectWindows.has(win),
    store: workspaceSession.createWorkspaceSessionStore({
      filePath: path.join(app.getPath('userData'), 'workspace-session.json'),
    }),
  });
  replacementAppearance = windowAppearance.registerAppearance({
    allWindows: () => BrowserWindow.getAllWindows(),
    ...ipcBoundary,
    nativeTheme,
    platform: process.platform,
    spellchecker: session.defaultSession,
    filePath: path.join(app.getPath('userData'), 'appearance.json'),
  });
  textServices.registerTextServices({
    ...ipcBoundary,
    spellcheckLanguages: () => session.defaultSession.availableSpellCheckerLanguages,
  });
  replacementWindowLifecycle = windowLifecycle.registerWindowLifecycle({
    onCloseBlocked: () => { lifecycleGate.clearQuitRequest(); },
    beforeClose: async (win) => {
      const windowId = windowRegistry.idForWindow(win);
      if (windowId) await requestWindowContextRelease(windowId);
    },
    rendererRecovery: {
      canRecover: () => !lifecycleGate.isClosing()
        && !lifecycleGate.isUpdating()
        && !process.env.STASHBASE_WINDOW_SMOKE_REPORT,
      reload: (win) => reloadCrashedWindow(win),
      promptOnRepeatedCrash: async (win) => {
        const { response } = await dialog.showMessageBox(win, {
          type: 'error',
          title: 'StashBase',
          message: 'This window stopped unexpectedly',
          detail: 'StashBase reloaded the window automatically, but it stopped again.',
          buttons: ['Reload Window', 'Close Window'],
          defaultId: 0,
          cancelId: 1,
          noLink: true,
        });
        return response === 0 ? 'reload' : 'close';
      },
    },
    ...ipcBoundary,
  });
  syncNativeHandler = windowLifecycle.createSyncNative({
    cleanEditors: async (folder, relative) => {
      const windows = await windowRegistry.windowsByFolder(folder);
      const ready = await Promise.all(windows.map((win) =>
        replacementWindowLifecycle.checkSyncEditors(win, { root: folder, path: relative })));
      const current = await windowRegistry.windowsByFolder(folder);
      return ready.every(Boolean) && current.every((win) => windows.includes(win));
    },
    trashItem: (absolute) => shell.trashItem(absolute),
  });
  replacementUpdates = updates.registerUpdatesIpc({
    ...ipcBoundary,
    // The simulation channel is registered only here, so a packaged build has
    // no handler for it to reach at all.
    debugEnabled: !app.isPackaged,
    manager: desktopUpdates,
    onDiagnostic: (error, action) => nativeDiagnostics.record(error, 'app-update', { action, process: 'electron-main' }),
    windows: () => mainWindows,
    setAutoCheck: writeAutoUpdatePreference,
  });
  scheduledTasks.registerScheduledTasksIpc({
    ...ipcBoundary,
    showsFolder: async (win, folder) => (await windowRegistry.windowsByFolder(folder)).includes(win),
    runNow: (folder, taskId) => scheduledTaskScheduler.runNow(folder, taskId),
  });
  scheduledTaskScheduler = createScheduledTaskScheduler({
    server: createScheduleServer(serverUrl),
    // An update install or app quit closes every window; nothing new starts meanwhile.
    paused: () => lifecycleGate.isSchedulerPaused(),
    onActiveChanged: (active) => { sleepBlocker.setActive('scheduled-tasks', active); },
    onDiagnostic: (error, action, severity) => nativeDiagnostics.record(error, 'scheduled-task', { action, process: 'electron-main' }, severity),
  });
  replacementBoundaryInstalled = true;
}

let lastMainWindow = null;

// The projects the next launch reopens. Quitting and installing an update
// close every window; the record keeps what those windows showed instead of
// following them closed. Nothing is recorded until the launch has read it.
let windowRestore = null;
let windowRestoreReady = false;

function windowRestoreRecord() {
  windowRestore ??= createWindowRestoreRecord({
    filePath: path.join(app.getPath('userData'), 'window-restore.json'),
  });
  return windowRestore;
}

function rememberOpenProjects(closing = null) {
  if (!windowRestoreReady || !lifecycleGate.canRememberOpenProjects()) return;
  windowRestoreRecord().write(foldersToRestore({
    windows: [...mainWindows].filter((win) => win === closing || isLiveMainWindow(win)),
    folderFor: (win) => windowRegistry.folderForWindow(win),
    focused: lastMainWindow,
    closing,
  }));
}

async function isRestoreDirectoryAvailable(folderPath, timeoutMs = 1_500) {
  let timer;
  try {
    const result = await Promise.race([
      fs.promises.stat(folderPath).then(
        (stat) => ({ ok: true, isDir: stat.isDirectory() }),
        (error) => ({ ok: false, code: error?.code }),
      ),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ timeout: true }), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (result.timeout) return true;
    if (result.ok) return result.isDir;
    return result.code !== 'ENOENT' && result.code !== 'ENOTDIR';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function openInitialWindows() {
  const folders = windowRestoreRecord().read();
  const firstWindow = await initialWindowFlight.run();
  try {
    if (!projectEntry || folders.length === 0) return;
    await reopenFolders({
      folders,
      firstWindow,
      createWindow: () => createWindow({ reopensProject: true }),
      enterFolder: async (win, folder) => {
        await projectEntry.enterFolder(win, folder);
        windowRegistry.setFolder(windowRegistry.idForWindow(win), folder);
      },
      isLive: (win) => isLiveMainWindow(win),
      isAvailable: (folder) => isRestoreDirectoryAvailable(folder),
      onFailure: (_folder, error) => {
        console.warn(`[electron] a project from the last session could not be reopened: ${error?.message ?? error}`);
      },
    });
  } finally {
    windowRestoreReady = true;
    rememberOpenProjects();
  }
}

async function readAutoUpdatePreference() {
  const response = await fetch(`${serverUrl()}/api/updates/preferences`);
  if (!response.ok) throw new Error(`Update preferences returned HTTP ${response.status}`);
  const preferences = await response.json();
  return preferences?.autoCheck === true;
}

// Main owns this write because it already owns the read, which keeps the
// renderer on one transport and makes turning the preference on an atomic
// write-then-refresh rather than two independent round trips.
async function writeAutoUpdatePreference(enabled) {
  const response = await fetch(`${serverUrl()}/api/updates/preferences`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ autoCheck: enabled === true }),
  });
  if (!response.ok) throw new Error(`Update preferences returned HTTP ${response.status}`);
}

let relaunchAfterServerExit = false;
const installDesktopUpdate = createUpdateInstaller({
  updater: autoUpdater,
  app,
  platform: process.platform,
  appImagePath: process.env.APPIMAGE || null,
  fileExists: fs.existsSync,
  onInstalledWithoutRelaunch: () => { relaunchAfterServerExit = true; },
});

desktopUpdateWindows = createWindowLifecycleUpdateBarrier({
  lifecycle: () => replacementWindowLifecycle,
  getWindows: () => mainWindows,
  isLiveWindow: (win) => isLiveMainWindow(win),
  onBlocked: () => showUpdateInstallBlocked(),
});

installUpdateRequestTimeout(autoUpdater.httpExecutor);
const desktopUpdates = createUpdateManager({
  updater: autoUpdater,
  currentVersion: app.getVersion(),
  isPackaged: app.isPackaged,
  readAutoCheck: readAutoUpdatePreference,
  isWindowsStore: process.windowsStore === true,
  fetchStoreVersion: process.windowsStore === true
    ? createStoreVersionChecker({ fetch: (url, init) => net.fetch(url, init) })
    : null,
  // Every live window releases its unsaved work before an update closes it;
  // one refusal cancels the install and leaves the download ready for retry.
  beforeInstall: desktopUpdateWindows.prepare,
  afterInstallFailure: desktopUpdateWindows.revoke,
  installUpdate: installDesktopUpdate,
  openReleasePage: (url) => openHttpExternal(url, 'update release URL'),
  onStateChange: (state) => replacementUpdates?.publish(state),
  onDiagnostic: (error, context, severity) => nativeDiagnostics.record(error, 'app-update', { ...context, process: 'electron-main' }, severity),
  debugEnabled: !app.isPackaged,
});

function syncRequestAuthorization() {
  installRequestAuthorization({
    rendererOrigins: new Set([RENDERER_ORIGIN]),
    serverOrigin: serverUrl(),
    session: session.defaultSession,
    windowRegistrationForWebContentsId: (webContentsId) => (
      windowRegistry.registrationForWebContentsId(webContentsId)
    ),
  });
}

function isHttpUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

async function openExternalUnchecked(rawUrl, label = 'external URL') {
  try {
    await shell.openExternal(rawUrl);
    return { ok: true };
  } catch (err) {
    const message = err && typeof err.message === 'string' ? err.message : String(err);
    console.warn(`[electron] failed to open ${label}: ${message}`);
    return { ok: false, error: message };
  }
}

async function openHttpExternal(rawUrl, label = 'external URL') {
  if (typeof rawUrl !== 'string' || !isHttpUrl(rawUrl)) return false;
  const result = await openExternalUnchecked(rawUrl, label);
  return result.ok;
}

function isLiveMainWindow(win) {
  return !!(win && mainWindows.has(win) && !win.isDestroyed());
}

async function showMainProcessMessage(win, options) {
  try {
    if (isLiveMainWindow(win)) await dialog.showMessageBox(win, options);
    else await dialog.showMessageBox(options);
  } catch {
    // A native dialog is best effort and must not affect the caller's cleanup.
  }
}

async function showAccountClockWarning(seconds) {
  if (clockWarningOpen || lifecycleGate.isQuitRequested()) return;
  clockWarningOpen = true;
  try {
    const magnitude = Math.abs(seconds);
    const unit = magnitude >= 3600 ? 'hour' : 'minute';
    const amount = new Intl.NumberFormat('en', { style: 'unit', unit, unitDisplay: 'long', maximumFractionDigits: 1 })
      .format(magnitude / (unit === 'hour' ? 3600 : 60));
    const instructions = process.platform === 'win32'
      ? 'Open Settings > Time & language > Date & time, turn on Set time automatically, and select Sync now.'
      : 'Open your system Date & Time settings and enable automatic date and time.';
    await showMainProcessMessage(preferredMainWindow(), {
      type: 'warning', title: 'StashBase', message: 'Your system clock is out of sync',
      detail: `Your computer's clock is about ${amount} ${seconds > 0 ? 'ahead of' : 'behind'} the StashBase authentication service. An incorrect clock can interfere with secure connections.\n\n${instructions}`,
      buttons: ['OK'], noLink: true,
    });
  } finally { clockWarningOpen = false; }
}

async function showUpdateInstallBlocked() {
  await showMainProcessMessage(preferredMainWindow(), {
    type: 'info',
    title: 'Update Not Installed',
    message:
      'StashBase kept the downloaded update because a window still has unsaved work. '
      + 'Save or discard those changes, then install the update again.',
  });
}

// The boundary is installed before any window opens; the fallback covers
// only a window created without it, which then follows the light default.
function windowBackgroundColor() {
  return replacementAppearance?.backgroundColor() ?? '#fafafa';
}

async function createWindow({ reopensProject = false } = {}) {
  if (!lifecycleGate.canCreateWindow()) return;
  try {
    await serverHost.ensureServer();
  } catch (err) {
    nativeDiagnostics.record({ message: err?.message ?? String(err), cause: err, stderr: readServerLogTail(serverHost.getServerLogPath()) }, 'startup', { process: 'host', stage: 'ready', ...err?.startupContext });
    const message = String(err?.message ?? err);
    // Native error boxes are not BrowserWindows and can block unattended
    // launch diagnostics. Preserve the same failure in stdout before opening
    // the user-facing dialog so CI and terminal launches retain the cause.
    console.error(`[electron] StashBase failed to start: ${message}`);
    dialog.showErrorBox(
      'StashBase failed to start',
      `${message}${serverHost.getServerLogPath() ? '\n\nServer log: available in the application log directory.' : ''}`,
    );
    if (mainWindows.size === 0) app.quit();
    return;
  }
  // A window request may have started before the update save barrier.
  if (!lifecycleGate.canCreateWindow()) return;
  const windowId = crypto.randomUUID();
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 720,
    minHeight: 480,
    // Initial OS-level title; the renderer adds the current folder once it
    // opens so Mission Control/task switchers can distinguish windows.
    // There is no in-window titlebar strip — document.title is the only
    // place the folder identity is spelled out.
    title: 'StashBase',
    backgroundColor: windowBackgroundColor(),
    ...applicationWindowChromeOptions(),
    webPreferences: {
      ...applicationWindowWebPreferences({
        preloadPath: path.join(PROJECT_ROOT, 'dist', 'electron', 'renderer', 'preload.cjs'),
        additionalArguments: [
          `--stashbase-server-origin=${serverUrl()}`,
          ...(replacementAppearance?.windowArguments() ?? []),
        ],
      }),
    },
  });
  // The reader's saved workspace belongs to a window they opened.
  if (!workspaceSessionRestoreWindow) workspaceSessionRestoreWindow = win;
  if (reopensProject) reopenedProjectWindows.add(win);
  attachWindowDiagnostics(win, { windowId, appSessionId, hostInstanceId: () => serverHost.getHostInstanceId(),
    record: (...args) => nativeDiagnostics.record(...args), quitting: () => lifecycleGate.isClosing() });
  mainWindows.add(win);
  windowRegistry.add(windowId, win);
  if (mainWindowCapabilities.length > 0) {
    replacementWindowCapabilities.set(win, new Set(mainWindowCapabilities));
  }
  lastMainWindow = win;
  replacementWindowLifecycle?.attach(win);
  win.webContents.on('context-menu', (_event, params) => {
    const template = replacementEditableContextMenu?.(
      params,
      win.webContents,
      win.webContents.session,
    );
    if (template) Menu.buildFromTemplate(template).popup({ window: win });
  });
  win.on('focus', () => {
    lastMainWindow = win;
    rememberOpenProjects();
  });
  win.on('closed', () => {
    rememberOpenProjects(win);
    mainWindows.delete(win);
    windowRegistry.remove(windowId);
    releaseWindowContext(windowId);
    if (lastMainWindow === win) {
      lastMainWindow = [...mainWindows].find((candidate) => isLiveMainWindow(candidate)) ?? null;
    }
    if (mainWindows.size === 0) {
      if (shouldQuitAfterLastWindow(process.platform, lifecycleGate.isQuitRequested())) {
        lifecycleGate.requestQuit();
        app.quit();
      }
    }
  });

  secureApplicationWindow(win, RENDERER_ORIGIN);

  // Native reload destroys live edits; recovery currently remounts React.
  // Keep the native reload chords blocked.
  win.webContents.on('before-input-event', (event, input) => {
    // Own window-level input before it reaches the renderer. The native menu
    // still advertises the platform accelerator, while this boundary prevents
    // the same chord from also creating or closing a document tab.
    const windowAction = windowLifecycleShortcutAction(input);
    if (windowAction === 'new-window') {
      event.preventDefault();
      void createWindow();
      return;
    }
    if (windowAction === 'close-window') {
      event.preventDefault();
      win.close();
      return;
    }
    if (windowAction === 'zoom-in') {
      // Same step as Electron's zoomIn role. Preventing the default also
      // stops the menu accelerator, so a shifted `+` zooms once, not twice.
      event.preventDefault();
      win.webContents.setZoomLevel(win.webContents.getZoomLevel() + 0.5);
      return;
    }
    if (windowAction === 'block-reload') event.preventDefault();
  });

  // The initial folder is not in this URL. A window learns which folder it was
  // created for by claiming it over the project bridge, so dev and packaged
  // windows load the same document and there is one answer to "how does a
  // window learn its folder" rather than two.
  attachWindowSmokeProbe(win);
  win.loadURL(USE_DEV_VITE ? serverUrl() : APP_URL);
  // Claim the warning once across windows when a reader opens a window.
  const showPreparationStorageWarning = () => {
    if (win.isDestroyed()) return;
    const detail = serverHost.consumePreparationStorageWarning();
    if (!detail) return;
    void dialog.showMessageBox(win, {
      type: 'warning',
      title: 'StashBase',
      message: 'File preparation is unavailable',
      detail: `${detail}\n\nYou can continue browsing and editing your documents.`,
      buttons: ['Continue'],
      noLink: true,
    }).catch((error) => console.warn('[electron] Could not show storage warning:', error));
  };
  showPreparationStorageWarning();
  return win;
}

function requestWindowContextRelease(windowId) {
  return requestJson(serverHost.getPort(), '/api/window', 1000, {
    method: 'DELETE',
    headers: { 'x-stashbase-window-id': windowId },
  });
}

async function reloadCrashedWindow(win) {
  if (!isLiveMainWindow(win) || lifecycleGate.isClosing() || lifecycleGate.isUpdating()) return;
  const windowId = windowRegistry.idForWindow(win);
  const folder = windowRegistry.folderForWindow(win);
  if (folder) reopenedProjectWindows.add(win);
  // Retire stale host sockets and watchers bound to the dead renderer before
  // the reloaded document claims the same project again.
  if (windowId) await requestWindowContextRelease(windowId).catch(() => {});
  if (!isLiveMainWindow(win) || lifecycleGate.isClosing() || lifecycleGate.isUpdating()) return;
  await serverHost.ensureServer().catch(() => {});
  if (!isLiveMainWindow(win) || lifecycleGate.isClosing() || lifecycleGate.isUpdating()) return;
  void win.loadURL(USE_DEV_VITE ? serverUrl() : APP_URL).catch((error) => {
    console.warn(`[electron] Renderer recovery load failed: ${error?.message ?? error}`);
  });
  if (folder && projectEntry) {
    void projectEntry.enterFolder(win, folder).catch((error) => {
      console.warn(`[electron] Could not reopen ${folder} after renderer recovery: ${error?.message ?? error}`);
    });
  }
}

function releaseWindowContext(windowId) {
  void releaseWindowContextWithRetry(() => requestWindowContextRelease(windowId)).then(({ ok, result, attempts }) => {
    if (!ok) {
      const detail = result?.reachable ? `HTTP ${result.statusCode}` : 'server unreachable';
      console.warn(`[electron] window context cleanup failed after ${attempts} attempts: ${detail}`);
    }
  });
}

function preferredMainWindow() {
  const focused = BrowserWindow.getFocusedWindow();
  if (isLiveMainWindow(focused)) return focused;
  if (isLiveMainWindow(lastMainWindow)) return lastMainWindow;
  return [...mainWindows].find((candidate) => isLiveMainWindow(candidate));
}

function focusLastMainWindow() {
  const win = preferredMainWindow();
  if (!focusWindow(win)) return false;
  lastMainWindow = win;
  return true;
}

function installApplicationMenu() {
  const template = createApplicationMenuTemplate({
    platform: process.platform,
    onNewWindow: () => { void createWindow(); },
    onCloseWindow: (win) => {
      const target = isLiveMainWindow(win) ? win : BrowserWindow.getFocusedWindow();
      if (isLiveMainWindow(target)) target.close();
    },
    onOpenExternal: (url) => { void shell.openExternal(url); },
    includeDeveloperTools: process.env.STASHBASE_DEV_VITE === '1',
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

const initialWindowFlight = createSingleFlight(() => app.whenReady().then(() => createWindow()));

const deepLinks = createDeepLinkController({
  app,
  oauthReturnToken: OAUTH_RETURN_TOKEN,
  getPort: () => serverHost.getPort(),
  requestJson,
  windowRegistry,
  isLiveMainWindow,
  focusWindow,
  focusLastMainWindow,
  setLastMainWindow: (win) => { lastMainWindow = win; },
  ensureInitialWindow: () => initialWindowFlight.run(),
});

app.on('open-url', (event, url) => {
  deepLinks.handleOpenUrl(event, url);
});

const hasSingleInstanceLock = app.requestSingleInstanceLock();
const initialProtocolLaunch = classifyProtocolLaunch(process.argv);
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    deepLinks.handleSecondInstance(argv);
  });

  app.whenReady().then(async () => {
    deepLinks.registerProtocol();
    // A cold unsupported stashbase: URL is just as inert as the same URL sent
    // to an existing instance: do not start the server or create a window.
    if (initialProtocolLaunch === 'inert') {
      app.quit();
      return;
    }
    attachPowerDiagnostics(powerMonitor, { appSessionId, hostInstanceId: () => serverHost.getHostInstanceId(),
      record: (...args) => nativeDiagnostics.record(...args) });
    powerMonitor.on('suspend', () => {
      void serverHost.notifyPowerLifecycle('suspend');
      scheduledTaskScheduler?.suspend();
    });
    powerMonitor.on('resume', () => { void serverHost.notifyPowerLifecycle('resume'); });
    installReplacementBoundary();
    syncRequestAuthorization();
    installApplicationMenu();
    await openInitialWindows();
    await desktopUpdates.start();
    app.on('browser-window-focus', () => {
      void desktopUpdates.checkOnActivity();
    });
    powerMonitor.on('resume', () => {
      void desktopUpdates.checkOnActivity();
      scheduledTaskScheduler?.resume();
    });
    powerMonitor.on('unlock-screen', () => { void scheduledTaskScheduler?.check(); });
    // Scheduled tasks run only while StashBase is open. The first check, a
    // moment after launch, starts a run whose time passed in the last few
    // minutes; one missed while the app was closed is listed as missed.
    scheduledTaskScheduler?.start();
    deepLinks.handleInitialProtocolLaunch(initialProtocolLaunch, process.argv);
  });

  app.on('activate', () => {
    if (mainWindows.size === 0) {
      void initialWindowFlight.run();
    }
  });

  app.on('window-all-closed', () => {
    if (shouldQuitAfterLastWindow(process.platform, lifecycleGate.isQuitRequested())) {
      lifecycleGate.requestQuit();
      app.quit();
    }
  });
}

// Drag the server down with us on real shutdown. macOS keeps the
// process alive on window-close (Cmd+Q is the actual quit signal), so
// we hook `will-quit` rather than `window-all-closed` here.
// An async save cancels Electron's initial quit. Keep that intent until the
// last window closes, but revoke it when any save refuses. Ordinary macOS
// Close Window still leaves the application running.
app.on('before-quit', () => { lifecycleGate.requestQuit(); });
app.on('will-quit', (event) => {
  serverHost.handleWillQuit(event, {
    shutdownReason: () => (desktopUpdates.getState().phase === 'installing' ? 'app_update' : 'app_shutdown'),
    shouldRelaunch: () => relaunchAfterServerExit,
  });
});

app.on('quit', () => {
  lifecycleGate.beginQuitting();
  desktopUpdates.dispose();
  scheduledTaskScheduler?.dispose();
  sleepBlocker.dispose();
});
