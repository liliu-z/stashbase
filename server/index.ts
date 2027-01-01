import { ensureMcpLauncher } from './agent-mcp.ts';
import { closeAgentProcesses } from './agent-process.ts';
import { mountFileOperationReceipts } from './routes/file-mutations.ts';
/**
 * Express server entry point.
 *
 * Owns process lifecycle (boot middleware, mount route modules, listen,
 * graceful shutdown) but no business logic — that lives in the route
 * modules under `server/routes/` and the shared helpers in
 * `server/state.ts` and `server/http.ts`.
 *
 * Boot order matters:
 *   1. JSON body parser
 *   2. Security middleware (CSP + Origin check)
 *   3. Static web bundle for non-data routes (no-op in DEV_VITE)
 *   4. `requireFolder` mounted on data-route prefixes
 *   5. Route modules in the order they should resolve
 *   6. Vite dev-only proxy (last — it swallows /everything/)
 *   7. `listen` + WebSocket upgrade handler
 */
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { WebSocketServer } from 'ws';
import { createWebSocketUpgradeHandler, type WebSocketUpgrade } from './websocket-upgrade.ts';
import { reattachAgentSocket } from './agent-socket-continuity.ts';
import { agentReattachSchema } from '../shared/protocols/websocket/agent-session.ts';
import {
  isAgentAccessMode,
  parseAgentEffort,
  resolveAgentSessionScope,
  type AgentAccessMode,
  type AgentConnectionOptions,
} from './agent-contract.ts';
import {
  attachAgentRuntime,
  registerAgentAdapter,
  stopAgentRuntime,
} from './agent-registry.ts';
import { onClose, ensureFolderHome, registeredFolderRoots, getActiveFolders } from './folder.ts';
import { reclaimStaleServerPort } from './stale-lock.ts';
import { startParentWatchdog } from './parent-watchdog.ts';
import { logger } from './log.ts';
import { cancelAllConversions } from './conversion.ts';
import { flushDerivedManifestSync } from './derived-store.ts';
import { appDataRoot, fileSyncDirectory } from './local-data.ts';
import { readAppConfigStrict } from './app-config.ts';
import { FileSyncService } from './file-sync/service.ts';
import { mountFileSyncRoutes } from './routes/file-sync.ts';
import { localShareLinksEnabled, localSyncEnabled, wakeLocalSync } from './file-sync/events.ts';
import { onCloudAccountChanged } from './cloud-upload/account-events.ts';
import { LocalMockPublishTransport } from './publish/local-mock-transport.ts';
import { ProjectPublishService, publishMode, localPublishPreviewEnabled } from './publish/service.ts';
import { HostedPublishTransport } from './publish/transport.ts';
import { mountPublishRoutes } from './routes/publish.ts';
import { checkPreparationStorage, closeStateDb } from './state-db.ts';
import { requireFolder, withWindowContext } from './http.ts';
import { mount as mountWindowContextRoutes } from './routes/window-context.ts';
import { mount as mountExternalFileRoutes } from './routes/external-files.ts';
import { mountDocumentExportRoutes } from './routes/export.ts';
import { EXTERNAL_FILE_REGISTRATION_TOKEN_HEADER } from '../shared/protocols/http/external-files.ts';
import { externalFileRegistrationToken } from './external-files.ts';
import { isDevelopmentRuntime } from './development-runtime.ts';
import { processPrivateTokenMatches } from './process-private-token.ts';
import { mountInternalShutdownRoute } from './routes/internal-shutdown.ts';
import { mountInternalPowerLifecycleRoute } from './routes/internal-power-lifecycle.ts';
import { powerLifecycle, startPowerWakeMonitor } from './power-lifecycle.ts';
import { mount as mountProjectRoutes } from './routes/project.ts';
import { mount as mountTemplatesRoutes } from './routes/templates.ts';
import { mount as mountTelemetryRoutes } from './routes/telemetry.ts';
import { flushAllPreparationWavesOnShutdown } from './preparation-diagnostics.ts';
import { telemetry } from './telemetry.ts';
import { installationAttribution } from './installation-attribution.ts';
import { httpErrorReporting, installHostErrorReporting, unhandledHttpError } from './error-reporting.ts';
import { mount as mountPreferenceRoutes } from './routes/preferences.ts';
import { resumeExtractorDownload, closeExtractorRuntime } from './python-host.ts';
import { mount as mountFilesRoutes } from './routes/files.ts';
import { mount as mountFoldersRoutes } from './routes/folders.ts';
import { mount as mountUploadRoutes } from './routes/upload.ts';
import { mount as mountAttachRoutes } from './routes/attach.ts';
import { mount as mountIndexingRoutes } from './routes/indexing.ts';
import { mount as mountMediaTranscriptRoutes } from './routes/media-transcript.ts';
import { mount as mountProjectFileRoutes } from './routes/project-files.ts';
import { mount as mountTerminalRoutes } from './routes/terminal.ts';
import { mount as mountMcpRoutes } from './routes/mcp.ts';
import { createMcpHttpService } from './mcp-http-service.ts';
import { runShutdownCleanup } from './shutdown-cleanup.ts';
import { mount as mountAgentSessionsRoutes } from './routes/agent-sessions.ts';
import { mount as mountAgentPreferencesRoutes } from './routes/agent-preferences.ts';
import { mount as mountShortcuts } from './routes/prompt-shortcuts.ts';
import { mount as mountScheduledTaskRoutes } from './routes/scheduled-tasks.ts';
import { createRendererOriginPolicy } from './middleware/renderer-origin.ts';
import { mount as mountAccountRoutes } from './routes/account.ts';
import { BUILT_IN_AGENT_ADAPTERS } from './agent-adapters.ts';
import {
  cancelAgentRuntimeInstalls,
  connectInstalledAgentMcpOnStartup,
} from './agent-runtime-installer.ts';
import { createClientErrorHandler } from './client-error.ts';
import { stopPiRuntime } from './pi-agent.ts';
import { mount as mountSpeechRoutes } from './routes/speech.ts';
import { closeSpeech, speechService, startSpeechPreparation } from './speech/index.ts';
import { parsePortArg, SERVER_PORT_BIND_EXIT_CODE } from '../shared/port-arg.ts';
import type { DiagnosticContext } from '../shared/protocols/http/telemetry.ts';

const log = logger('server');
installHostErrorReporting();

// Keep the sampler and its diagnostic payload bounded to startup. Process
// uptime includes module loading before the HTTP listener was created.
const startupHost: NonNullable<DiagnosticContext['startup_host']> = {};
const startupLoopDelay = monitorEventLoopDelay({ resolution: 20 });
startupLoopDelay.enable();
function stopStartupSampling() {
  if (startupLoopDelay.max > 0) startupHost.event_loop_delay_ms = Math.round(startupLoopDelay.max / 1e6);
  startupLoopDelay.disable();
}
const startupSamplingDeadline = setTimeout(() => {
  stopStartupSampling();
  log.info('startup observation window ended', startupHost);
}, 30_000);
startupSamplingDeadline.unref();

// Compatibility adapters preserve the established Claude SDK and Codex
// app-server behaviour behind one panel contract.  Their native protocols
// stay in their bridge modules; new renderer code should use the contract.
for (const adapter of BUILT_IN_AGENT_ADAPTERS) registerAgentAdapter(adapter);

const PORT = parsePortArg(process.argv.slice(2), 8090);
const SERVER_PROTOCOL_VERSION = 1;
const VITE_PORT = Number(process.env.VITE_PORT ?? 5173);
// In dev mode the React app is served by Vite (HMR, fast refresh) but
// Electron still loads :8090 — so we proxy non-API requests through.
// Keeps the single-port story and avoids teaching Electron about Vite.
const DEV_VITE = process.env.STASHBASE_DEV_VITE === '1';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = process.env.STASHBASE_APP_ROOT
  ? path.resolve(process.env.STASHBASE_APP_ROOT)
  : path.resolve(__dirname, '..');
const RESOURCES_ROOT = process.env.STASHBASE_RESOURCES_PATH
  ? path.resolve(process.env.STASHBASE_RESOURCES_PATH)
  : APP_ROOT;
const WEB_BUILD_DIR = path.resolve(APP_ROOT, 'dist', 'renderer');
const PDFJS_ASSETS_DIR = fs.existsSync(path.join(WEB_BUILD_DIR, 'pdfjs-assets', 'cmaps'))
  ? path.join(WEB_BUILD_DIR, 'pdfjs-assets')
  : path.resolve(APP_ROOT, 'renderer', 'node_modules', 'pdfjs-dist');

// Establish the default folder home without adding projects or source files.
// Unavailable folders retain their durable project registration.
ensureFolderHome();
const localSync = new FileSyncService({
  enabled: localSyncEnabled(),
  sharingEnabled: localSyncEnabled(),
  shareLinksEnabled: localShareLinksEnabled(),
  directory: fileSyncDirectory(),
  openRoots: () => getActiveFolders().map((folder) => folder.path),
  configuredRoots: () => (readAppConfigStrict().recentFolders ?? []).map((folder) => folder.path),
});

function parsePublishDevFixture(): { origin: string; subject: string; token: string } | null {
  const raw = process.env.STASHBASE_PUBLISH_DEV_FIXTURE?.trim();
  if (!raw) return null;
  const parsed = JSON.parse(raw) as Partial<{ origin: string; subject: string; token: string }>;
  if (
    typeof parsed.origin !== 'string' ||
    typeof parsed.subject !== 'string' ||
    typeof parsed.token !== 'string' ||
    !parsed.subject.trim() ||
    !parsed.token.trim()
  ) {
    throw new Error('Invalid STASHBASE_PUBLISH_DEV_FIXTURE JSON');
  }
  const url = new URL(parsed.origin);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {
    throw new Error('STASHBASE_PUBLISH_DEV_FIXTURE origin must use http://127.0.0.1');
  }
  return { origin: url.origin, subject: parsed.subject.trim(), token: parsed.token.trim() };
}

const publishRuntime = publishMode();
const publishDevFixture = publishRuntime === 'fixture' ? parsePublishDevFixture() : null;
const publishLocalPreview = localPublishPreviewEnabled(publishRuntime);
const publishMockTransport =
  publishRuntime === 'mock'
    ? new LocalMockPublishTransport(
        path.join(appDataRoot(), 'publish', 'mock-cloud'),
        `http://127.0.0.1:${PORT}`,
      )
    : undefined;
const publishDevTransport = publishDevFixture
  ? new HostedPublishTransport({
      origin: publishDevFixture.origin,
      subject: () => publishDevFixture.subject,
      epoch: () => 'local',
      token: async () => publishDevFixture.token,
      clientVersion: () => '2.22.23',
      allowLoopback: true,
    })
  : undefined;
const projectPublish = new ProjectPublishService({
  enabled: publishRuntime !== 'disabled',
  directory: path.join(appDataRoot(), publishRuntime === 'mock' || publishRuntime === 'fixture' ? 'publish-' + publishRuntime : 'publish'),
  configuredRoots: () => (readAppConfigStrict().recentFolders ?? []).map((folder) => folder.path),
  ...(publishLocalPreview
    ? { localPreviewOrigin: `http://127.0.0.1:${PORT}` }
    : {}),
  ...(publishDevTransport
    ? {
        transport: publishDevTransport,
        session: () => ({ userId: publishDevFixture!.subject, email: publishDevFixture!.subject }),
        accountEpoch: () => 'local',
      }
    : publishMockTransport
      ? { transport: publishMockTransport }
      : {}),
});
onCloudAccountChanged(() => projectPublish.accountChanged());

const app = express();
const mcpHttpService = createMcpHttpService({ webPort: PORT });
app.use(express.json({ limit: '10mb' }));
app.use(withWindowContext);
app.use(httpErrorReporting());

// ----- security middleware ------------------------------------------------
//
// The server binds to 127.0.0.1 so it isn't reachable from the LAN, but a
// malicious webpage opened in the user's browser could still try to fetch
// our routes via DNS rebinding or cross-origin script injection. Two
// belt-and-suspenders defenses below:
//   1. `Content-Security-Policy` — limit what the renderer can load /
//      execute. Tighter in production; dev needs unsafe-eval for React
//      Refresh and unsafe-inline for Vite's HMR shim.
//   2. Origin check — reject requests whose `Origin` header points
//      anywhere other than our own localhost URL. Missing-Origin is
//      allowed because Electron's top-level navigation, the MCP server,
//      and `curl` all omit the header — none of which are exploitable
//      from a webpage.

const ALLOWED_ORIGINS = new Set([
  'app://renderer',
  `http://127.0.0.1:${PORT}`,
  `http://localhost:${PORT}`,
]);

const CSP_PROD =
  "default-src 'self'; " +
  // 'unsafe-inline' is needed for the scroll-bootstrap script injected by
  // addScrollBootstrap and for bundler-format HTML loaders (user-uploaded
  // self-contained apps). blob: lets those loaders load their own assets
  // via <script src="blob:…"> ('self' does NOT match blob: for script-src).
  // The iframe sandbox is the primary security boundary; CSP here is
  // belt-and-suspenders for the main renderer.
  "script-src 'self' 'unsafe-inline' blob:; " +
  "style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob:; " +
  "font-src 'self' data:; " +
  // blob: needed so bundler-format HTML can fetch() their own blob: URLs
  // (text/babel scripts are inlined via fetch before Babel transforms them).
  "connect-src 'self' blob:; " +
  "frame-src 'self' blob: about:; " +
  "worker-src 'self' blob:; " +
  "object-src 'none'; " +
  "base-uri 'self'; " +
  "form-action 'none';";

const CSP_DEV =
  // Same as prod but allow eval for React Refresh / Vite HMR shim and
  // WebSocket connect-src for HMR. Dev bundle never ships to users.
  "default-src 'self'; " +
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; " +
  "style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob:; " +
  "font-src 'self' data:; " +
  "connect-src 'self' blob: ws: wss:; " +
  "frame-src 'self' blob: about:; " +
  "worker-src 'self' blob:; " +
  "object-src 'none'; " +
  "base-uri 'self'; " +
  "form-action 'none';";

app.use((_req, res, next) => {
  res.setHeader('Content-Security-Policy', DEV_VITE ? CSP_DEV : CSP_PROD);
  // Belt-and-suspenders defaults that don't change per request.
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

app.use(createRendererOriginPolicy(ALLOWED_ORIGINS, { allowedPort: PORT }));

// pdf.js fetches CMaps, fallback fonts, and WASM by URL at render time.
// Serve the bundled package assets from the app server so dev, packaged,
// and Electron CSP all use the same same-origin resource path.
for (const dir of ['cmaps', 'standard_fonts', 'wasm']) {
  app.use(
    `/pdfjs-assets/${dir}`,
    express.static(path.join(PDFJS_ASSETS_DIR, dir), { fallthrough: false, redirect: false }),
  );
}

let shuttingDown = false;
let agentMcpStartupScheduled = false;
let agentMcpStartupFallbackTimer: ReturnType<typeof setTimeout> | null = null;

/** Defer startup CLI/MCP discovery until after the first `/api/health`
 * response finishes (with a bounded fallback for standalone runs without
 * Electron probing) so slow PATH entries or antivirus scans never delay
 * readiness probes. */
function scheduleStartupAgentMcpConnect(): void {
  if (agentMcpStartupScheduled || shuttingDown) return;
  agentMcpStartupScheduled = true;
  if (agentMcpStartupFallbackTimer) {
    clearTimeout(agentMcpStartupFallbackTimer);
    agentMcpStartupFallbackTimer = null;
  }
  setImmediate(() => {
    if (shuttingDown) return;
    void connectInstalledAgentMcpOnStartup().then((results) => {
      for (const { id, status, expectedSignOut } of results) {
        if (status.phase === 'ready') log.info(`connected StashBase MCP for installed ${id} runtime`);
        else if (expectedSignOut) log.info(`installed ${id} needs sign-in before connecting StashBase MCP`);
        else if (status.phase === 'failed') log.warn(`could not connect StashBase MCP for ${id}: ${status.failure?.message ?? 'unknown error'}`);
      }
    }).catch((error) => log.warn(`Agent startup check failed:`, error));
  });
}

// Cheap identity probe for Electron's startup arbiter. A random process
// can be listening on :8090 and even answer `/api/folder`; the main
// process should only reuse a server that explicitly identifies itself
// as StashBase.
// This is a startup snapshot; component failure does not change server identity
// or prevent independent editing. Restart rechecks the repaired environment.
const preparationStorage = checkPreparationStorage();
app.get('/api/health', (_req, res) => {
  if (startupHost.first_health_ms === undefined) {
    startupHost.first_health_ms = Math.round(process.uptime() * 1000);
    clearTimeout(startupSamplingDeadline);
    stopStartupSampling();
    log.info('startup first health request', startupHost);
    res.once('finish', () => {
      log.info('startup first health response finished', { elapsed_ms: Math.round(process.uptime() * 1000) });
      scheduleStartupAgentMcpConnect();
    });
  }
  res.json({
    app: 'stashbase',
    ok: true,
    protocolVersion: SERVER_PROTOCOL_VERSION,
    appRoot: APP_ROOT,
    resourcesPath: RESOURCES_ROOT,
    pid: process.pid,
    instanceId: process.env.STASHBASE_SERVER_INSTANCE_ID,
    preparationStorage,
    startup: startupHost,
  });
});

mountInternalShutdownRoute(app, {
  token: process.env.STASHBASE_SHUTDOWN_TOKEN ?? '',
  shutdown: (reason) => { void shutdown(reason); },
});
mountInternalPowerLifecycleRoute(app, {
  token: process.env.STASHBASE_SHUTDOWN_TOKEN ?? '',
  record: (stage) => { powerLifecycle.record(stage); if (stage === 'resume') wakeLocalSync(); },
});

// Static layer is mounted before the API routes for renderer bundle
// requests, but data routes must bypass it entirely. In packaged asar
// builds, serve-static can still issue directory-normalisation redirects
// before "falling through"; API and asset paths must reach their route handlers as-is.
if (!DEV_VITE) {
  if (fs.existsSync(path.join(WEB_BUILD_DIR, 'index.html'))) {
    const webStatic = express.static(WEB_BUILD_DIR, { redirect: false });
    app.use((req, res, next) => {
      if (
        req.path === '/api' ||
        req.path.startsWith('/api/') ||
        req.path === '/asset' ||
        req.path.startsWith('/asset/') ||
        req.path === '/mcp'
      ) {
        return next();
      }
      return webStatic(req, res, next);
    });
  } else {
    throw new Error(
      `dist/renderer/index.html not found. Run \`pnpm build:web\` first.`,
    );
  }
}

// Folder/project routes include Welcome-screen operations that must work
// before a window has an open folder, so mount them before the gate.
mountWindowContextRoutes(app, (window) => speechService.releaseWindow(window));
mountProjectRoutes(app);
// External files are read by grant token, never by a project path, so the
// project gate below (whose `/asset` prefix they share) does not apply.
const internalMainToken = externalFileRegistrationToken();
mountExternalFileRoutes(app, { registrationToken: internalMainToken });
mountDocumentExportRoutes(app, { internalToken: internalMainToken });
if (isDevelopmentRuntime()) {
  app.post('/api/internal/dev-sync-native', (req, res) => {
    if (!processPrivateTokenMatches(req.header(EXTERNAL_FILE_REGISTRATION_TOKEN_HEADER), internalMainToken)) {
      return res.status(403).json({ error: 'forbidden' });
    }
    wakeLocalSync();
    res.status(204).end();
  });
}
// Templates browsing works before any folder is open too.
mountTemplatesRoutes(app);
// Onboarding completion/skip preferences also run before any folder is open.

// Route-prefix gate: every API path under these roots needs an open
// folder. Centralises the NO_FOLDER 412 response so individual handlers
// don't have to call `requireCurrentFolder()`.
app.use([
  '/api/files',
  '/api/file-operations',
  '/api/file-preview',
  '/api/folders',
  '/api/interactive-notes',
  '/api/reveal',
  '/asset',
], requireFolder);

// ----- mount routes -------------------------------------------------------
mountFileSyncRoutes(app, localSync);
const loadRendererIndexHtml =
  publishMockTransport || publishLocalPreview
    ? async (): Promise<string | null> => {
      if (DEV_VITE) {
        try {
          const response = await fetch(`http://localhost:${VITE_PORT}/`, {
            signal: AbortSignal.timeout(5_000),
          });
          if (response.ok) return await response.text();
        } catch {
          /* Fall through to built dist/renderer/index.html if Vite is unreachable. */
        }
      }
      const builtIndex = path.join(WEB_BUILD_DIR, 'index.html');
      return fs.existsSync(builtIndex) ? fs.readFileSync(builtIndex, 'utf8') : null;
    }
  : undefined;
mountPublishRoutes(app, projectPublish, publishMockTransport, loadRendererIndexHtml);
mountPreferenceRoutes(app);
mountSpeechRoutes(app);
mountTelemetryRoutes(app);
mountAccountRoutes(app, {
  appReturnToken: process.env.STASHBASE_OAUTH_RETURN_TOKEN ?? '',
});
// Register exact `/api/files/prepare`, `/api/files/reprocess`, and
// `/api/files/transcript(s)` endpoints before the generic file-content wildcard routes.
mountIndexingRoutes(app);
mountMediaTranscriptRoutes(app);
mountFileOperationReceipts(app);
mountFilesRoutes(app);
mountFoldersRoutes(app);
mountUploadRoutes(app);
mountAttachRoutes(app);
mountProjectFileRoutes(app);
mountTerminalRoutes(app);
mountMcpRoutes(app, mcpHttpService);
mcpHttpService.mountLoopback(app); // local POST /mcp; Docker listener is opt-in and MCP-only
mountAgentSessionsRoutes(app); // shared contract history, turn changes, and Antigravity approval hook
mountAgentPreferencesRoutes(app); // global + explicit member-folder Chat guidance
mountShortcuts(app);
mountScheduledTaskRoutes(app); // project task files, their switches and last runs

// Renderer error sink. The root `ErrorBoundary` POSTs render-time
// exceptions here so they appear in the same server log developers
// already monitor (next to fs / sync warnings) — no need to open
// devtools to see why the user's session blanked.
const clientErrLog = logger('renderer');
app.post('/api/log/client-error', createClientErrorHandler(clientErrLog));

// Dev-only fallthrough: any request that didn't match an `/api/*` or
// `/asset/*` route gets proxied to Vite. Must be the LAST middleware
// or it'll swallow API routes registered after it. WebSocket upgrade
// (for HMR) is wired below at `server.on('upgrade', ...)`.
const viteProxy = DEV_VITE
  ? createProxyMiddleware({
      target: `http://localhost:${VITE_PORT}`,
      changeOrigin: true,
      // Socket upgrades are dispatched explicitly below; do not let the
      // proxy attach a second, unfiltered upgrade listener after an HTTP read.
      logger: undefined,
    })
  : null;
if (viteProxy) app.use(viteProxy);
app.use(unhandledHttpError);

const server = app.listen(PORT, '127.0.0.1', () => {
  startupHost.listen_ms = Math.round(process.uptime() * 1000);
  log.info('startup listener bound', { listen_ms: startupHost.listen_ms });
  try { ensureMcpLauncher(); }
  catch (err: unknown) { log.warn(`MCP launcher refresh failed:`, err); }
  log.info(`listening on http://127.0.0.1:${PORT}`);
  void startSpeechPreparation().catch(() => log.warn('Voice typing preparation is unavailable. Check Settings.'));
  void resumeExtractorDownload().catch((error) => log.warn(`component recovery failed:`, error));
  void mcpHttpService.start().catch((err: unknown) => {
    log.warn(`MCP HTTP startup failed:`, err);
  });
  if (!agentMcpStartupScheduled && !shuttingDown) {
    agentMcpStartupFallbackTimer = setTimeout(() => {
      agentMcpStartupFallbackTimer = null;
      scheduleStartupAgentMcpConnect();
    }, 2_000);
    agentMcpStartupFallbackTimer.unref();
  }
  if (DEV_VITE) log.info(`dev-proxy → vite at http://localhost:${VITE_PORT}`);
  // Boot reconciles nothing: a folder reconciles when a window opens it, so a
  // long recent-folder list never queues every registered folder ahead of the
  // one the user is in.
  log.info('waiting for the user to pick a folder');
  void installationAttribution.claim();
});

// Surface common bind failures (port collision, permission denied) with
// a clean message + exit code 1 instead of an unhandled `Error: listen
// EADDRINUSE` stack trace, which Electron presents as "server quit
// unexpectedly" with no useful context.
//
// Before giving up on EADDRINUSE, try once to reclaim the port from an
// orphaned sibling server — the leftover of an Electron owner that died
// without completing its kill ladder. A wedged orphan never answers
// `/api/health` and ignores SIGTERM, so without this the app cannot launch
// at all until the user hand-kills the process. Only a verified sibling
// (same entry file, parent gone) is reclaimed; anything else falls through
// to the existing guidance.
let portReclaimAttempted = false;
server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE' && !portReclaimAttempted) {
    portReclaimAttempted = true;
    let reclaimed = 0;
    try {
      reclaimed = reclaimStaleServerPort(PORT, fileURLToPath(import.meta.url));
    } catch (reclaimErr: unknown) {
      log.warn(`stale server reclaim failed:`, reclaimErr);
    }
    if (reclaimed > 0) {
      log.info(`reclaimed port ${PORT} from ${reclaimed} orphaned server(s) — retrying bind`);
      // SIGKILL frees a LISTEN socket immediately; the delay just gives the
      // kernel a beat. The original `app.listen` callback is still pending
      // on 'listening', so a successful rebind boots normally.
      setTimeout(() => server.listen(PORT, '127.0.0.1'), 400);
      return;
    }
  }
  if (err.code === 'EADDRINUSE') {
    log.error(`port ${PORT} is already in use — is another StashBase running? Quit it (or pass --port=N to use a different port).`, err);
    process.exit(SERVER_PORT_BIND_EXIT_CODE);
  } else if (err.code === 'EACCES') {
    log.error(`permission denied binding to port ${PORT} — pick a port above 1024.`, err);
    process.exit(SERVER_PORT_BIND_EXIT_CODE);
  } else {
    log.error(`server error:`, err);
    process.exit(1);
  }
});

// WebSocket bridges for the structured chat panel. `noServer: true`
// because we share the existing http.Server with Vite's HMR proxy.
const agentWss = new WebSocketServer({ noServer: true });
agentWss.on('connection', (ws, req) => {
  // Reject missing or unregistered projects before starting a runtime.
  const query = new URL(req.url ?? '', 'http://localhost').searchParams;
  const reattaching = query.has('ticket') || query.has('after') || query.has('retire');
  const resolved = resolveAgentSessionScope(rawScopeOf(req), rawFolderOf(req), registeredFolderRoots());
  if (!resolved.ok) {
    ws.send(JSON.stringify(reattaching ? { t: 'reconnect-expired' } : { t: 'error', message: 'That folder is not a registered project.' }));
    ws.close();
    return;
  }
  const { path: folder } = resolved.scope;
  const agent = agentIdOf(req);
  const options = connectionOptionsOf(req);
  if (reattaching) {
    const after = query.get('after');
    const retire = query.get('retire');
    const recovery = agentReattachSchema.safeParse({
      ticket: query.get('ticket'),
      after: after && /^\d+$/.test(after) ? Number(after) : undefined,
      retire: retire === null ? undefined : retire === '1',
    });
    if (recovery.success) reattachAgentSocket(ws, { agent, folder, windowId: options.windowId }, recovery.data, options.telemetryConnectionId);
    else {
      ws.send(JSON.stringify({ t: 'reconnect-expired' }));
      ws.close();
    }
    return;
  }
  attachAgentRuntime(agent, ws, { ...options, folder }, query.get('continuity') === '1');
});

function agentIdOf(req: import('node:http').IncomingMessage): string {
  try {
    const u = new URL(req.url ?? '', `http://${req.headers.host ?? '127.0.0.1'}`);
    return u.searchParams.get('agent') || 'claude';
  } catch {
    return 'claude';
  }
}

function connectionOptionsOf(req: import('node:http').IncomingMessage): AgentConnectionOptions {
  const query = new URL(req.url ?? '', 'http://localhost').searchParams;
  const connectionId = query.get('telemetryConnectionId');
  return { ...(connectionId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(connectionId) ? { telemetryConnectionId: connectionId } : {}), windowId: windowIdOf(req), effort: effortOf(req), resume: resumeOf(req), access: accessOf(req), model: modelOf(req) };
}

/** Model ids are opaque native identifiers. Keep only a small URL safety bound;
 * each adapter validates membership in its freshly discovered catalog. */
function modelOf(req: import('node:http').IncomingMessage): string | undefined {
  try {
    const value = new URL(req.url ?? '', `http://${req.headers.host ?? '127.0.0.1'}`).searchParams.get('model')?.trim();
    return value && value.length <= 200 ? value : undefined;
  } catch { return undefined; }
}

/** Raw explicit-folder request off the WS URL. Membership validation happens
 *  in the connection handler via `resolveAgentSessionScope`. */
function rawFolderOf(req: import('node:http').IncomingMessage): string | undefined {
  try {
    const u = new URL(req.url ?? '', `http://${req.headers.host ?? '127.0.0.1'}`);
    return u.searchParams.get('folder') ?? undefined;
  } catch {
    return undefined;
  }
}

/** Reject retired or unsupported scope selectors at the connection boundary. */
function rawScopeOf(req: import('node:http').IncomingMessage): string | undefined {
  try {
    const u = new URL(req.url ?? '', `http://${req.headers.host ?? '127.0.0.1'}`);
    return u.searchParams.get('scope') ?? undefined;
  } catch {
    return undefined;
  }
}

function windowIdOf(req: import('node:http').IncomingMessage): string {
  const value = req.headers['x-stashbase-window-id'];
  const candidate = Array.isArray(value) ? value[0] : value;
  return typeof candidate === 'string' && candidate.trim()
    ? candidate.trim().slice(0, 128)
    : 'default';
}

/** Read the agent session's thinking effort off the WS URL. Effort is
 *  fixed per session (no live SDK setter), so the renderer encodes it in
 *  the connect URL and reconnects to change it. */
function effortOf(req: import('node:http').IncomingMessage): string | undefined {
  try {
    const u = new URL(req.url ?? '', `http://${req.headers.host ?? '127.0.0.1'}`);
    return parseAgentEffort(u.searchParams.get('effort'));
  } catch {
    return undefined;
  }
}

/** Read the Agent access mode off the WS URL. Claude applies it live after
 *  connect; Codex consumes it when the app-server thread starts. */
function accessOf(req: import('node:http').IncomingMessage): AgentAccessMode | undefined {
  try {
    const u = new URL(req.url ?? '', `http://${req.headers.host ?? '127.0.0.1'}`);
    const access = u.searchParams.get('access');
    return isAgentAccessMode(access) ? access : undefined;
  } catch {
    return undefined;
  }
}

/** Read a session id to resume off the WS URL. Set by the history
 *  dropdown when the user opens a past session; the SDK then appends to
 *  that session rather than starting a fresh one. */
function resumeOf(req: import('node:http').IncomingMessage): string | undefined {
  try {
    const u = new URL(req.url ?? '', `http://${req.headers.host ?? '127.0.0.1'}`);
    const id = u.searchParams.get('resume');
    return id && id.trim() ? id.trim() : undefined;
  } catch {
    return undefined;
  }
}

// Sessions stay with their project across navigation. Close, project removal,
// and shutdown retire them through their owning runtime.
onClose((_oldRoot, windowId) => {
  stopAgentRuntime('claude', windowId);
  stopAgentRuntime('codex', windowId);
  stopAgentRuntime('antigravity', windowId);
  stopAgentRuntime('stashbase', windowId);
});
server.on('upgrade', createWebSocketUpgradeHandler({
  allowedOrigins: ALLOWED_ORIGINS,
  allowedPort: PORT,
  agentUpgrade: (request, socket, head) => {
    agentWss.handleUpgrade(request, socket, head, (ws) => {
      agentWss.emit('connection', ws, request);
    });
  },
  // Node exposes the upgrade socket as Duplex; the proxy types its runtime
  // Socket subclass more narrowly. Both handlers receive the same socket.
  ...(viteProxy ? { viteUpgrade: viteProxy.upgrade as unknown as WebSocketUpgrade } : {}),
}));

// ----- graceful shutdown --------------------------------------------------
//
// Without this, SIGTERM (Electron `will-quit`) leaves extractor processes
// running. Active extractors are cancelled before state.db closes so transient
// conversion exits can clear in-flight state. Run the close ladder once, with a
// hard ceiling so a stuck close can't keep us pinned.

const stopPowerWakeMonitor = startPowerWakeMonitor(powerLifecycle, { onWake: wakeLocalSync });
async function shutdown(reason: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  if (agentMcpStartupFallbackTimer) {
    clearTimeout(agentMcpStartupFallbackTimer);
    agentMcpStartupFallbackTimer = null;
  }
  stopPowerWakeMonitor();
  flushAllPreparationWavesOnShutdown();
  telemetry.close(reason === 'app_update' ? 'app_update' : reason === 'app_shutdown' ? 'app_shutdown' : 'host_shutdown');
  log.info(`shutdown: ${reason}`);
  // Stop accepting new connections immediately; in-flight ones drain.
  try { server.close(); } catch { /* already gone */ }
  try { stopAgentRuntime('claude'); } catch { /* swallow */ }
  try { stopAgentRuntime('codex'); } catch { /* swallow */ }
  try { stopAgentRuntime('antigravity'); } catch { /* swallow */ }
  try { stopAgentRuntime('stashbase'); } catch { /* swallow */ }
  // Hard ceiling: conversion cancellation may spend up to 2.5 s waiting for
  // extractor process groups to exit. Exit anyway if a step wedges.
  const exitTimer = setTimeout(() => process.exit(0), 6500);
  try {
    await runShutdownCleanup({
      closeSpeech,
      closeLocalSync: async () => { await localSync.close(); },
      closePublish: () => { projectPublish.close(); },
      closeMcp: () => mcpHttpService.close(),
      cancelAgentInstalls: cancelAgentRuntimeInstalls,
      closeBundledAgent: async () => { await Promise.all([stopPiRuntime(), closeAgentProcesses()]); },
      cancelConversions: async () => {
        const cancelled = await cancelAllConversions();
        await closeExtractorRuntime();
        return cancelled;
      },
      closeStateDb: () => {
        flushDerivedManifestSync();
        closeStateDb();
      },
      onCancelled: (cancelled) => {
        if (cancelled.length) log.info(`shutdown: cancelled ${cancelled.length} conversion(s)`);
      },
      onAgentInstallsCancelled: (cancelled) => {
        if (cancelled.length) log.info(`shutdown: cancelled ${cancelled.length} Agent install(s)`);
      },
      onError: (step, err) => {
        log.warn(`shutdown: ${step} cleanup failed:`, err);
      },
    });
  } finally {
    clearTimeout(exitTimer);
    process.exit(0);
  }
}
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('SIGINT', () => { void shutdown('SIGINT'); });
process.on('SIGHUP', () => { void shutdown('SIGHUP'); });

// An Electron-owned server must not outlive its owner. The `will-quit` kill
// ladder lives in the parent, so it protects nothing when Electron itself
// dies uncleanly — the orphan then keeps its child processes and the port. The shutdown token env is the "Electron owns me" marker; a
// standalone `node server` run stays exempt.
if (process.env.STASHBASE_SHUTDOWN_TOKEN) {
  startParentWatchdog({
    onOrphaned: () => {
      log.info('parent process is gone — shutting down orphaned server');
      void shutdown('parent exited');
    },
  });
}
