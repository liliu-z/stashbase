const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

/** Exit code emitted by `server/index.ts` on unrecoverable `EADDRINUSE` /
 * `EACCES` bind failures. Must match `SERVER_PORT_BIND_EXIT_CODE` in
 * `shared/port-arg.ts`. */
const SERVER_PORT_BIND_EXIT_CODE = 48;

/** Ask the OS for an unused IPv4 loopback port (also avoiding Windows
 * excluded port ranges that reject fixed ports with EACCES). */
function reserveAvailablePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, host, () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else if (!port) reject(new Error('Could not reserve an available local port.'));
        else resolve(port);
      });
    });
  });
}

/** Capture only the tail of Electron's own host log after a startup/crash
 * failure, including failures that happened before the host collector loaded. */
function readServerLogTail(filePath) {
  if (!filePath) return undefined;
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const size = fs.fstatSync(fd).size;
    const bytes = Buffer.alloc(Math.min(size, 8000));
    const read = fs.readSync(fd, bytes, 0, bytes.length, Math.max(0, size - bytes.length));
    return bytes.subarray(0, read).toString('utf8');
  } catch { return undefined; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* no impact on launch */ } }
}


function serverHealthMismatch(body, expected) {
  const wanted = { app: 'stashbase', ok: true, ...expected };
  for (const key of ['app', 'ok', 'protocolVersion', 'appRoot', 'resourcesPath', 'instanceId']) {
    if (key === 'instanceId' && expected.instanceId === undefined) continue;
    if (!body || typeof body !== 'object' || body[key] !== wanted[key]) return key;
  }
  return undefined;
}

function isCompatibleServerHealth(body, expected) {
  return serverHealthMismatch(body, expected) === undefined;
}

/** One bounded request; keep transport evidence instead of folding every
 * failure into unreachable. Never retain the health body in diagnostics. */
function requestJson(port, requestPath, timeoutMs, options = {}) {
  return new Promise((resolve) => {
    const started = performance.now();
    let connected = false;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve({ ...result, connected, durationMs: Math.round(performance.now() - started) });
    };
    const failed = (result) => finish({ reachable: false, statusCode: 0, body: null, result });
    const req = http.request({ host: '127.0.0.1', port, path: requestPath, agent: false,
      method: options.method || 'GET', headers: options.headers, signal: options.signal }, (res) => {
      let body = '';
      let oversized = false;
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        oversized ||= body.length + chunk.length > 4096;
        body = (body + chunk).slice(0, 4096);
      });
      res.on('error', () => failed(options.signal?.aborted ? 'cancelled' : 'transport_error'));
      res.on('end', () => {
        try {
          const parsed = oversized ? null : JSON.parse(body);
          finish({ reachable: true, statusCode: res.statusCode ?? 0, body: parsed,
            result: oversized ? 'invalid_json' : 'response' });
        } catch {
          finish({ reachable: true, statusCode: res.statusCode ?? 0, body: null, result: 'invalid_json' });
        }
      });
    });
    const deadline = setTimeout(() => {
      failed(connected ? 'response_timeout' : 'connect_timeout');
      req.destroy();
    }, timeoutMs);
    req.on('socket', (socket) => {
      if (!socket.connecting) connected = true;
      else socket.once('connect', () => { connected = true; });
    });
    req.on('error', (error) => failed(options.signal?.aborted ? 'cancelled'
      : error.code === 'ECONNREFUSED' ? 'connection_refused' : 'transport_error'));
    req.end(options.body);
  });
}

async function probeServerHealth(port, timeoutMs, expected, signal) {
  const health = await requestJson(port, '/api/health', timeoutMs, { signal });
  const evidence = { probe_duration_ms: health.durationMs };
  if (!health.reachable) return { compatible: false, occupied: health.connected,
    transient: health.connected,
    ...evidence, probe_result: health.result };
  evidence.probe_http_status = health.statusCode;
  const stashbase = health.statusCode === 200
    && health.result !== 'invalid_json'
    && Boolean(health.body && typeof health.body === 'object' && health.body.app === 'stashbase');
  const mismatch = serverHealthMismatch(health.body, expected);
  if (health.statusCode === 200 && health.result !== 'invalid_json' && !mismatch) {
    const startupHost = {};
    for (const key of ['listen_ms', 'first_health_ms', 'event_loop_delay_ms']) {
      const value = health.body.startup?.[key];
      if (Number.isSafeInteger(value) && value >= 0) startupHost[key] = value;
    }
    return { compatible: true, occupied: true, transient: false, stashbase: true,
      ...evidence, probe_result: 'ready',
      ...(Object.keys(startupHost).length ? { startupHost } : {}),
      ...(typeof health.body.instanceId === 'string'
        && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(health.body.instanceId)
        ? { instanceId: health.body.instanceId } : {}),
      ...(health.body.preparationStorage?.ok === false
        && ['PREPARATION_NATIVE_UNAVAILABLE', 'PREPARATION_STORAGE_UNAVAILABLE'].includes(health.body.preparationStorage.code)
        && typeof health.body.preparationStorage.message === 'string'
        && health.body.preparationStorage.message.length <= 1_000
        ? { preparationStorageWarning: health.body.preparationStorage.message } : {}) };
  }
  const result = health.statusCode !== 200 ? 'http_error'
    : health.result === 'invalid_json' ? 'invalid_json'
      : mismatch === 'ok' ? 'not_ready' : 'identity_mismatch';
  return { compatible: false, occupied: true, transient: false, stashbase,
    ...evidence, probe_result: result, ...(mismatch && ['identity_mismatch', 'not_ready'].includes(result)
      ? { probe_mismatch: mismatch } : {}) };
}

/** Build the environment for the Electron-owned server process. Source
 * launches need development runtime behavior even when they serve the built
 * renderer. `STASHBASE_DEV_VITE` is narrower: preserve it only when the caller
 * explicitly knows a Vite renderer is running. Packaged launches inherit
 * neither development mode. */
function createServerChildEnvironment({
  baseEnv,
  packaged,
  packagedEnv,
  shutdownToken,
  oauthReturnToken,
  externalFileToken,
  instanceId,
  authNetwork,
}) {
  const environment = {
    ...baseEnv,
    ...packagedEnv,
    STASHBASE_SHUTDOWN_TOKEN: shutdownToken,
    STASHBASE_OAUTH_RETURN_TOKEN: oauthReturnToken,
    STASHBASE_EXTERNAL_FILE_TOKEN: externalFileToken,
    STASHBASE_SERVER_INSTANCE_ID: instanceId,
  };
  delete environment.STASHBASE_AUTH_NETWORK_PORT;
  delete environment.STASHBASE_AUTH_NETWORK_TOKEN;
  if (authNetwork) {
    environment.STASHBASE_AUTH_NETWORK_PORT = String(authNetwork.port);
    environment.STASHBASE_AUTH_NETWORK_TOKEN = authNetwork.token;
  }
  if (packaged) {
    delete environment.STASHBASE_DEV_RUNTIME;
    delete environment.STASHBASE_DEV_VITE;
  } else {
    environment.STASHBASE_DEV_RUNTIME = '1';
  }
  return environment;
}

function isStashBaseProbe(result) {
  return Boolean(result?.compatible || result?.stashbase);
}

/** Resolve port ownership before launch, then wait for that launch alone.
 * A watch/shell wrapper may have a different PID from its listener, so the
 * health response carries a non-secret instance ID inherited by the server.
 * When `reserveFallbackPort` is supplied (no explicit `--port`), a foreign
 * listener or bind failure on the preferred port falls back to an available
 * loopback port instead of blocking startup. A live StashBase listener never
 * triggers a competing fallback bind. */
async function startServer({
  packaged,
  port,
  probe,
  spawn,
  probeOptions,
  reserveFallbackPort,
  maxFallbackAttempts = 3,
  onPortSelected = () => {},
  onReady = () => {},
  onStage = () => {},
  timeoutMs = serverStartupTimeoutMs({ packaged }),
  handoffTimeoutMs = 12_000,
  now = () => performance.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  onStage('arbitration');
  let activePort = port;
  let fallbackUsed = false;
  const canFallback = typeof reserveFallbackPort === 'function';
  const probeAt = (targetPort, instanceId, probeTimeoutMs, signal) => (
    probe(instanceId, probeTimeoutMs, targetPort, signal)
  );
  let existing = await waitForStableServerProbe(() => probeAt(activePort), probeOptions);
  if (existing.compatible && !packaged) {
    onPortSelected(activePort, false);
    onReady(existing, activePort);
    return null;
  }
  if (packaged && isStashBaseProbe(existing)) {
    // A replacement launch can begin while the prior Electron instance is
    // still waiting for its owned server to finish shutdown (including across
    // version updates whose install path changes). Binding now would fail with
    // EADDRINUSE: the old server has a live parent and must not be reclaimed as
    // an orphan. Wait for the owner to release the port.
    const deadline = now() + handoffTimeoutMs;
    while (existing.occupied && now() < deadline) {
      await sleep(Math.min(150, Math.max(0, deadline - now())));
      existing = await probeAt(activePort);
    }
    if (existing.occupied && isStashBaseProbe(existing)) {
      throw new Error(
        `Port ${activePort} is still held by a previous StashBase instance. `
        + 'Quit that instance and reopen StashBase.',
      );
    }
  }
  if (existing.occupied && !existing.compatible && !existing.transient) {
    if (isStashBaseProbe(existing)) {
      throw new Error(
        `Port ${activePort} is already in use by another StashBase instance, so this StashBase build cannot start its server.\n`
        + `Quit the other StashBase using http://127.0.0.1:${activePort}, then reopen StashBase.`,
      );
    }
    if (canFallback) {
      activePort = await reserveFallbackPort();
      fallbackUsed = true;
    } else {
      throw new Error(
        `Port ${activePort} is already in use by another local service, so this StashBase build cannot start its server.\n`
        + `Quit the other StashBase/app using http://127.0.0.1:${activePort}, then reopen StashBase.`,
      );
    }
  }
  // A persistently unresponsive listener may be a wedged orphan. Let the
  // child arbitrate EADDRINUSE: it alone verifies the entry path and missing
  // parent before reclaiming, and leaves live or foreign listeners alone.
  let fallbackRetriesRemaining = canFallback ? Math.max(0, maxFallbackAttempts) : 0;
  for (;;) {
    onPortSelected(activePort, fallbackUsed);
    const instanceId = randomUUID();
    onStage('spawn', {
      process_start_id: instanceId,
      host_instance_id: instanceId,
      ...(fallbackUsed ? { reason: 'port_fallback' } : {}),
    });
    const child = spawn(instanceId, activePort);
    onStage('waiting_ready');
    let spawnError = null;
    const probeController = new AbortController();
    const onError = (error) => { spawnError = error; probeController.abort(); };
    const onExit = () => probeController.abort();
    child.on('error', onError);
    child.on('exit', onExit);
    const startedAt = now();
    const deadline = startedAt + timeoutMs;
    let probeCount = 0;
    let lastProbe = {};
    const probeResults = {};
    let ownedProbeTimeoutMs = 1000;
    let maxProbeTimeoutMs = 0;
    let firstConnectedMs;
    let firstResponseMs;
    const startupContext = () => ({
      process_start_id: instanceId,
      elapsed_ms: Math.max(0, Math.round(now() - startedAt)),
      probe_count: probeCount,
      probe_results: { ...probeResults },
      probe_max_timeout_ms: maxProbeTimeoutMs,
      ...(firstConnectedMs !== undefined ? { probe_first_connected_ms: firstConnectedMs } : {}),
      ...(firstResponseMs !== undefined ? { probe_first_response_ms: firstResponseMs } : {}),
      ...lastProbe,
    });
    let bindRetry = false;
    try {
      while (now() < deadline) {
        const probeStartedAt = now();
        // A connected child may be contended while booting. Give subsequent
        // response probes room to finish, within the same startup deadline.
        const probeTimeoutMs = Math.min(ownedProbeTimeoutMs, Math.max(1, Math.floor(deadline - now())));
        const health = await probeAt(activePort, instanceId, probeTimeoutMs, probeController.signal);
        const observedMs = Math.max(0, Math.round(now() - startedAt));
        probeCount += 1;
        maxProbeTimeoutMs = Math.max(maxProbeTimeoutMs, probeTimeoutMs);
        if (health.probe_result) {
          probeResults[health.probe_result] = (probeResults[health.probe_result] ?? 0) + 1;
        }
        if (health.occupied) firstConnectedMs ??= observedMs;
        if (health.probe_http_status) firstResponseMs ??= observedMs;
        lastProbe = {
          probe_timeout_ms: probeTimeoutMs,
          probe_duration_ms: health.probe_duration_ms ?? Math.max(0, now() - probeStartedAt),
          ...(health.probe_result ? { probe_result: health.probe_result } : {}),
          ...(health.probe_http_status ? { probe_http_status: health.probe_http_status } : {}),
          ...(health.probe_mismatch ? { probe_mismatch: health.probe_mismatch } : {}),
        };
        if (spawnError) throw new Error(`server spawn failed: ${spawnError.message}`);
        if (child.exitCode != null || child.signalCode != null) {
          if (child.exitCode === SERVER_PORT_BIND_EXIT_CODE && canFallback && fallbackRetriesRemaining > 0) {
            bindRetry = true;
            break;
          }
          const detail = child.exitCode != null
            ? `server exited with code ${child.exitCode}`
            : `server exited with signal ${child.signalCode}`;
          throw new Error(`${detail} before reporting healthy on :${activePort}`);
        }
        if (health.compatible) { onReady(health, activePort, startupContext()); return child; }
        if (health.probe_result === 'response_timeout') {
          ownedProbeTimeoutMs = Math.min(5000, ownedProbeTimeoutMs * 2);
        }
        await sleep(Math.min(150, Math.max(0, deadline - now())));
      }
      if (!bindRetry) {
        throw new Error(`server did not come up on :${activePort} within ${timeoutMs / 1000}s`);
      }
    } catch (error) {
      throw Object.assign(error, { startupContext: startupContext() });
    } finally {
      child.removeListener('error', onError);
      child.removeListener('exit', onExit);
    }
    if (!fallbackUsed) {
      const current = await probeAt(port);
      if (current?.occupied && isStashBaseProbe(current)) {
        throw new Error(
          `Port ${port} is still held by a previous StashBase instance. `
          + 'Quit that instance and reopen StashBase.',
        );
      }
    }
    fallbackRetriesRemaining -= 1;
    activePort = await reserveFallbackPort();
    fallbackUsed = true;
  }
}

/** Keep the Electron-owned process single-layered unless the caller is an
 * explicit Vite development session. A watch wrapper can outlive or orphan
 * its actual listener during Electron shutdown, while a direct source launch
 * needs one child whose exit is the server lifecycle boundary. Packaged
 * launches enable Node's OS root CA store (`--use-system-ca`) so host HTTPS
 * requests match Electron/Chromium behind corporate TLS-inspecting proxies
 * without leaking options into child processes via `NODE_OPTIONS`. */
function createServerArguments({ entry, portArgs, packaged, vite }) {
  if (packaged) return ['--use-system-ca', entry, ...portArgs];
  return vite ? ['watch', entry, ...portArgs] : [entry, ...portArgs];
}

/** Windows source launches run the `.cmd` shim from node_modules/.bin, which
 * only cmd.exe can execute. With `shell: true` Node joins the command and its
 * arguments with spaces and no quoting, so a checkout such as
 * `C:\My Projects\stashbase` would be split at the space. Quote every part;
 * Node wraps the whole line for `cmd.exe /s /c`, which keeps these quotes. */
function createServerSpawn({ command, args, platform = process.platform }) {
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(command)) {
    return { command, args, shell: false };
  }
  const quote = (value) => `"${String(value).replace(/"/g, '""')}"`;
  return { command: quote(command), args: args.map(quote), shell: true };
}

/** Bounded readiness budget for an owned, still-running server. A crash fails
 * immediately through the child exit check, so this only bounds a live child
 * that has not answered yet. Packaged Windows cold starts can exceed ten
 * seconds while antivirus scans freshly installed native modules and the
 * bundled entry, so packaged and source launches share the same budget. */
function serverStartupTimeoutMs() {
  return 30_000;
}

/** A listener that accepted the TCP connection but did not finish the health
 * response may be a StashBase server restarting or briefly contended. Do not
 * race a second server onto its port after one short health timeout. Re-probe
 * for a bounded interval; responsive incompatible services still fail fast. */
async function waitForStableServerProbe(probe, options = {}) {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const retryMs = options.retryMs ?? 150;
  const now = options.now ?? (() => performance.now());
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + timeoutMs;

  let result = await probe();
  while (result?.transient === true && now() < deadline) {
    await sleep(Math.min(retryMs, deadline - now()));
    result = await probe();
  }
  return result;
}

/** The registration token a development server that Electron did not start
 * leaves for main (`server/external-files.ts`), or null. Only a source launch
 * reuses such a server, so a packaged app never reads it. */
function readDevelopmentExternalFileToken(homeDir = os.homedir()) {
  try {
    const token = fs.readFileSync(path.join(homeDir, '.stashbase', 'dev-external-file-token'), 'utf8').trim();
    return /^[0-9a-f]{64}$/u.test(token) ? token : null;
  } catch {
    return null;
  }
}

/** Where a source Electron launch that reused an external development server
 * publishes its loopback `/sync-native` relay address and token for that
 * checkout (`server/hosted-auth-transport.ts` reads the same file). Packaged
 * builds never write or read it. */
function developmentSyncNativeBridgePath(homeDir = os.homedir(), env = process.env) {
  const isolatedRoot = env.STASHBASE_LOCAL_DATA_ROOT?.trim();
  return isolatedRoot
    ? path.join(path.resolve(isolatedRoot), 'dev-sync-native-bridge.json')
    : path.join(homeDir, '.stashbase', 'dev-sync-native-bridge.json');
}

function writeDevelopmentSyncNativeBridge({ port, token, appRoot }, options = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535
    || typeof token !== 'string' || !/^[0-9a-f]{64}$/u.test(token)
    || typeof appRoot !== 'string' || !appRoot.trim()) {
    return false;
  }
  const file = developmentSyncNativeBridgePath(options.homeDir, options.env);
  const directory = path.dirname(file);
  const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(directory, { mode: 0o700, recursive: true });
    fs.writeFileSync(
      temp,
      JSON.stringify({ port, token, appRoot: path.resolve(appRoot) }),
      { mode: 0o600, encoding: 'utf8' },
    );
    fs.renameSync(temp, file);
    return true;
  } catch {
    try { fs.unlinkSync(temp); } catch { /* best effort */ }
    return false;
  }
}

function removeDevelopmentSyncNativeBridge(expectedToken, options = {}) {
  if (typeof expectedToken !== 'string' || !/^[0-9a-f]{64}$/u.test(expectedToken)) return;
  const file = developmentSyncNativeBridgePath(options.homeDir, options.env);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed?.token === expectedToken) fs.unlinkSync(file);
  } catch {
    // Missing or replaced by a newer dev Electron launch.
  }
}

module.exports = {
  SERVER_PORT_BIND_EXIT_CODE,
  developmentSyncNativeBridgePath,
  probeServerHealth,
  readDevelopmentExternalFileToken,
  removeDevelopmentSyncNativeBridge,
  requestJson,
  readServerLogTail,
  reserveAvailablePort,
  createServerArguments,
  createServerSpawn,
  createServerChildEnvironment,
  isCompatibleServerHealth,
  serverStartupTimeoutMs,
  startServer,
  waitForStableServerProbe,
  writeDevelopmentSyncNativeBridge,
};
