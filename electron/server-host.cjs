'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
  SERVER_PORT_BIND_EXIT_CODE,
  createServerArguments,
  createServerChildEnvironment,
  createServerSpawn,
  probeServerHealth,
  readDevelopmentExternalFileToken,
  readServerLogTail,
  removeDevelopmentSyncNativeBridge,
  requestJson,
  reserveAvailablePort,
  startServer,
  writeDevelopmentSyncNativeBridge,
} = require('./main-probe.cjs');

function statIsFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function stopSpawnedServer(proc) {
  if (!proc || proc.exitCode != null || proc.signalCode != null) return;
  try { proc.kill('SIGTERM'); } catch { /* already gone */ }
  setTimeout(() => {
    if (proc.exitCode == null && proc.signalCode == null) {
      try { proc.kill('SIGKILL'); } catch { /* already gone */ }
    }
  }, 1500).unref();
}

/** Coordinate clean server teardown on Electron `will-quit`. */
function coordinateWillQuit({
  event,
  app,
  lifecycleGate,
  serverProc,
  closeAuthNetwork,
  requestShutdown,
  shutdownReason,
  shouldRelaunch,
}) {
  if (!lifecycleGate.beginQuitting()) return;
  closeAuthNetwork?.();
  if (!serverProc || serverProc.exitCode != null || serverProc.signalCode != null) {
    if (shouldRelaunch()) app.relaunch();
    return;
  }
  event.preventDefault();
  void requestShutdown(shutdownReason()).then((result) => {
    if (result?.reachable && result.statusCode === 202) return;
    try { serverProc.kill('SIGTERM'); } catch { /* already gone */ }
  });
  const fallback = setTimeout(() => {
    try { serverProc.kill('SIGKILL'); } catch { /* already gone */ }
    app.exit(process.exitCode || 0);
  }, 8000);
  serverProc.once('exit', () => {
    clearTimeout(fallback);
    if (shouldRelaunch()) app.relaunch();
    app.exit(process.exitCode || 0);
  });
}

/**
 * Owns the desktop-hosted Node server process lifecycle: log file allocation,
 * port selection/fallback, auth network bridge setup, single-flight readiness,
 * health probing, and graceful shutdown during Electron `will-quit`.
 */
function createServerHost({
  app,
  session,
  serverHost,
  defaultPort,
  explicitPort,
  allowPortFallback,
  protocolVersion,
  projectRoot,
  resourcesRoot,
  serverEntry,
  shutdownToken,
  oauthReturnToken,
  externalFileToken,
  appSessionId,
  serverStartTelemetry,
  nativeDiagnostics,
  lifecycleGate,
  onPortChanged,
  onClockSkew,
  syncNative,
}) {
  let currentPort = explicitPort ?? defaultPort;
  let serverLogPath = null;
  let hostInstanceId;
  let serverProc = null;
  let readyServerProc = null;
  let serverStartPromise = null;
  let preparationStorageWarning = null;
  let authNetworkBridge = null;
  let devSyncBridgeToken = null;

  const serverUrl = () => `http://${serverHost}:${currentPort}`;

  function localBin(name) {
    return path.join(projectRoot, 'node_modules', '.bin', process.platform === 'win32' ? `${name}.cmd` : name);
  }

  function getServerLogPath() {
    if (serverLogPath) return serverLogPath;
    // An overridden data root is an isolated launch (tests, profiling). Its log
    // stays inside that root: on macOS Electron's log directory ignores HOME, so
    // the default would truncate the real app's log.
    const isolatedRoot = process.env.STASHBASE_LOCAL_DATA_ROOT?.trim();
    if (isolatedRoot) {
      serverLogPath = path.join(path.resolve(isolatedRoot), 'logs', 'server.log');
      return serverLogPath;
    }
    try {
      // Electron chooses the platform-correct application log directory. This
      // must not fall back to a handwritten macOS-only location.
      app.setAppLogsPath();
      const logDir = app.getPath('logs');
      if (typeof logDir !== 'string' || !logDir) return null;
      serverLogPath = path.join(logDir, 'server.log');
      return serverLogPath;
    } catch {
      return null;
    }
  }

  function appendServerLogHint(message) {
    const logPath = getServerLogPath();
    const tail = logPath ? readServerLogTail(logPath, 5000) : null;
    return tail
      ? `${message}\n\nRecent server log:\n${tail}`
      : message;
  }

  function probeServer(port, timeoutMs, instanceId, signal) {
    return probeServerHealth(port, timeoutMs, {
      protocolVersion,
      appRoot: projectRoot,
      resourcesPath: resourcesRoot,
      instanceId,
    }, signal);
  }

  function spawnServer(instanceId, port = currentPort) {
    hostInstanceId = instanceId;
    const serverBin = app.isPackaged ? process.execPath : localBin('tsx');
    const portArgs = port === defaultPort ? [] : [`--port=${port}`];
    const serverArgs = createServerArguments({
      entry: serverEntry,
      portArgs,
      packaged: app.isPackaged,
      vite: process.env.STASHBASE_DEV_VITE === '1',
    });
    if (app.isPackaged && !statIsFile(serverEntry)) {
      throw new Error(`Packaged server entry is missing: ${serverEntry}`);
    }
    const packagedEnv = app.isPackaged
      ? {
        ELECTRON_RUN_AS_NODE: '1',
        STASHBASE_APP_ROOT: projectRoot,
        STASHBASE_PACKAGED: '1',
        STASHBASE_RESOURCES_PATH: resourcesRoot,
      }
      : { STASHBASE_APP_ROOT: projectRoot, STASHBASE_PACKAGED: '0' };
    // In packaged+asar mode projectRoot is `.../Resources/app.asar` — a file, not a directory.
    const serverCwd = app.isPackaged ? resourcesRoot : projectRoot;
    const currentServerLogPath = getServerLogPath();
    let logFd = null;
    if (currentServerLogPath) {
      try {
        fs.mkdirSync(path.dirname(currentServerLogPath), { recursive: true });
        logFd = fs.openSync(currentServerLogPath, 'w');
        fs.writeSync(
          logFd,
          `--- StashBase server launch ${new Date().toISOString()} (pid=${process.pid}, packaged=${app.isPackaged}) ---\n`,
        );
        fs.writeSync(logFd, `server entry: ${serverEntry}\n`);
        fs.writeSync(logFd, `server port: ${port}\n`);
        fs.writeSync(logFd, `server cwd: ${serverCwd}\n`);
        if (app.isPackaged) {
          fs.writeSync(logFd, `resources: ${resourcesRoot}\n`);
          fs.writeSync(logFd, 'PDF/OCR component: installed on demand by the server\n');
        }
      } catch (err) {
        console.warn(`[electron] application log unavailable: ${err?.message ?? err}`);
        if (logFd !== null) {
          try { fs.closeSync(logFd); } catch { /* nothing left to close */ }
        }
        logFd = null;
      }
    }
    const serverSpawn = createServerSpawn({ command: serverBin, args: serverArgs });
    serverProc = spawn(serverSpawn.command, serverSpawn.args, {
      cwd: serverCwd,
      env: createServerChildEnvironment({
        baseEnv: process.env,
        packaged: app.isPackaged,
        packagedEnv,
        shutdownToken,
        oauthReturnToken,
        externalFileToken,
        instanceId,
        authNetwork: authNetworkBridge,
      }),
      stdio: logFd === null ? ['ignore', 'inherit', 'inherit'] : ['ignore', logFd, logFd],
      shell: serverSpawn.shell,
    });
    if (logFd !== null) {
      try { fs.closeSync(logFd); } catch { /* child owns its duplicate */ }
    }
    serverProc.on('error', (err) => {
      nativeDiagnostics.record(err, 'startup', {
        process: 'host',
        stage: 'spawn',
        host_instance_id: instanceId,
        app_session_id: appSessionId,
      });
      console.warn(`[electron] server spawn failed: ${err.message}`);
      if (err.code === 'ENOENT') {
        console.warn(`[electron]   couldn't find ${serverBin}. `
          + 'Run `pnpm install` to populate node_modules/.bin.');
      }
    });
    const child = serverProc;
    child.on('exit', (code, signal) => {
      const expectedPortRetry = !readyServerProc && allowPortFallback && code === SERVER_PORT_BIND_EXIT_CODE;
      if (serverProc === child) authNetworkBridge?.cancelPending();
      if (!expectedPortRetry) {
        const unexpected = lifecycleGate.isUnexpectedServerExit();
        nativeDiagnostics.record(
          {
            message: unexpected ? 'Host process exited unexpectedly' : 'Host process exited',
            exitCode: code,
            signal,
            ...(unexpected ? { stderr: readServerLogTail(getServerLogPath()) } : {}),
          },
          'host-lifecycle',
          {
            process: 'host',
            stage: 'exit',
            reason: unexpected ? 'unexpected_exit' : 'app_shutdown',
            host_instance_id: instanceId,
            app_session_id: appSessionId,
            ...(child.pid ? { pid: child.pid } : {}),
          },
          unexpected ? 'error' : 'info',
        );
      }
      if (readyServerProc === child) {
        readyServerProc = null;
        serverStartPromise = null;
      }
      if (code != null && code !== 0) {
        console.warn(`[electron] server exited with code ${code}`);
      }
    });
    return serverProc;
  }

  async function startOrReuseServer() {
    let spawnedChild = null;
    const attempt = serverStartTelemetry.begin(appSessionId);
    try {
      if (!authNetworkBridge) {
        const { createAuthNetworkBridge } = require('../dist/electron/account/auth-network.cjs');
        // An isolated in-memory session follows OS proxy/PAC changes without
        // sharing renderer cookies, request hooks, or authentication storage.
        const authSession = session.fromPartition('stashbase-account-network', { cache: false });
        await authSession.setProxy({ mode: 'system' });
        // Give each OAuth exchange a fresh connection without closing the
        // session serving credit reads, email sign-in, or telemetry.
        const oauthFetch = async (url, init) => {
          const oauthSession = session.fromPartition('stashbase-oauth-exchange-network', { cache: false });
          await oauthSession.setProxy({ mode: 'system' });
          init.signal.throwIfAborted();
          await oauthSession.closeAllConnections();
          init.signal.throwIfAborted();
          return oauthSession.fetch(url, init);
        };
        authNetworkBridge = await createAuthNetworkBridge({ fetch: (url, init) => authSession.fetch(url, init), oauthFetch, onClockSkew, syncNative });
      }
      const child = await startServer({
        packaged: app.isPackaged,
        port: explicitPort ?? defaultPort,
        reserveFallbackPort: allowPortFallback ? reserveAvailablePort : undefined,
        onPortSelected: (selectedPort, fallbackUsed) => {
          const changed = currentPort !== selectedPort;
          currentPort = selectedPort;
          if (fallbackUsed) {
            console.log(`[electron] port ${defaultPort} is unavailable; starting server on ${serverUrl()}`);
          }
          if (changed) onPortChanged?.(selectedPort);
        },
        onStage: (stage, context) => attempt.stage(stage, context),
        probe: (instanceId, timeoutMs = 300, targetPort = currentPort, signal) => (
          probeServer(targetPort, timeoutMs, instanceId, signal)
        ),
        onReady: (health, _selectedPort, startupContext) => {
          hostInstanceId = health.instanceId;
          attempt.stage('ready', {
            ...startupContext,
            ...(health.instanceId ? { host_instance_id: health.instanceId } : {}),
            ...(health.startupHost ? { startup_host: health.startupHost } : {}),
          });
          preparationStorageWarning = health.preparationStorageWarning ?? null;
        },
        spawn: (instanceId, targetPort = currentPort) => {
          spawnedChild = spawnServer(instanceId, targetPort);
          return spawnedChild;
        },
      });
      if (child && child.exitCode == null && child.signalCode == null) {
        readyServerProc = child;
      } else if (child) {
        serverStartPromise = null;
      }
      attempt.success(!child);
      if (!child) {
        console.log(`[electron] reusing existing server at ${serverUrl()}`);
        if (!app.isPackaged && authNetworkBridge) {
          if (writeDevelopmentSyncNativeBridge({
            port: authNetworkBridge.port,
            token: authNetworkBridge.token,
            appRoot: projectRoot,
          })) {
            devSyncBridgeToken = authNetworkBridge.token;
          }
          const devToken = readDevelopmentExternalFileToken();
          if (devToken) {
            void requestJson(currentPort, '/api/internal/dev-sync-native', 1000, {
              method: 'POST',
              headers: { 'x-stashbase-external-file-token': devToken },
            }).catch(() => {});
          }
        }
      }
    } catch (err) {
      attempt.failed(err, err?.startupContext);
      stopSpawnedServer(spawnedChild);
      await serverStartTelemetry.settle();
      throw Object.assign(
        new Error(appendServerLogHint(err?.message ?? String(err)), { cause: err }),
        { startupContext: err?.startupContext },
      );
    }
  }

  /** Coalesce every window onto one server readiness promise. */
  async function ensureServer() {
    if (!serverStartPromise) serverStartPromise = startOrReuseServer();
    const pending = serverStartPromise;
    try {
      await pending;
    } catch (err) {
      if (serverStartPromise === pending) serverStartPromise = null;
      throw err;
    }
  }

  /** Coordinate clean server teardown on Electron `will-quit`. */
  function handleWillQuit(event, { shutdownReason, shouldRelaunch }) {
    coordinateWillQuit({
      event,
      app,
      lifecycleGate,
      serverProc,
      closeAuthNetwork: () => {
        if (devSyncBridgeToken) {
          removeDevelopmentSyncNativeBridge(devSyncBridgeToken);
          devSyncBridgeToken = null;
        }
        authNetworkBridge?.close();
        authNetworkBridge = null;
      },
      requestShutdown: (reason) => requestJson(currentPort, '/api/internal/shutdown', 1500, {
        method: 'POST',
        headers: {
          'x-stashbase-shutdown-token': shutdownToken,
          'x-stashbase-shutdown-reason': reason,
        },
      }),
      shutdownReason,
      shouldRelaunch,
    });
  }

  function notifyPowerLifecycle(stage) {
    if (stage !== 'suspend' && stage !== 'resume') return Promise.resolve({ reachable: false });
    const body = JSON.stringify({ stage });
    return requestJson(currentPort, '/api/internal/power-lifecycle', 1000, {
      method: 'POST',
      headers: {
        'content-length': Buffer.byteLength(body),
        'content-type': 'application/json',
        'x-stashbase-shutdown-token': shutdownToken,
      },
      body,
    }).catch(() => ({ reachable: false }));
  }

  return {
    ensureServer,
    getServerLogPath,
    handleWillQuit,
    notifyPowerLifecycle,
    serverUrl,
    getPort: () => currentPort,
    getHostInstanceId: () => hostInstanceId,
    consumePreparationStorageWarning: () => {
      const detail = preparationStorageWarning;
      preparationStorageWarning = null;
      return detail;
    },
  };
}

module.exports = { coordinateWillQuit, createServerHost };
