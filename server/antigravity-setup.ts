/**
 * Antigravity sign-in for Settings → Agents.
 *
 * The read-only usage command checks the cached sign-in without a turn.
 * The CLI owns the browser OAuth request, loopback callback and credential
 * storage. Modern Antigravity CLIs expose `agy login` for direct Google OAuth
 * without a terminal; older CLIs and enterprise flows fall back to ACP.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import readline from 'node:readline';
import os from 'node:os';
import path from 'node:path';
import { probeAgentCommand } from './agent-probe.ts';
import { agentCliEnv, commandDir } from './agent-cli.ts';
import { agentCliLaunch } from './agent-cli-launch.ts';
import type { AgentLoginOptions } from './agent-bootstrap-coordinator.ts';
import { terminateExtractorTree, waitForExtractorTree } from './extractor-process.ts';
import {
  AgentAccountRefusedError,
  AgentBrowserSignInUnsupportedError,
  AgentConfigurationError,
  AgentSignInTimeoutError,
  loginOutputDetail,
  redactLoginOutput,
} from './agent-setup-diagnostic.ts';

type ProbeResult = { status: number | null; stdout: string; stderr: string };

const SIGNED_OUT = /authentication required|not (?:signed|logged) in|sign[- ]?in (?:is )?required|unauthenticated|no saved (?:session|credentials)|please (?:sign|log) in/i;
/** Google answering a signed-in account with an eligibility rule, such as an
 * unsupported region, rather than a sign-in problem. */
const REFUSED = /PERMISSION_DENIED|not eligible|ineligible|not (?:currently )?available in your (?:location|country|region)/i;
const API_KEY_PROVIDER_CONFLICT =
  /\bmodelProvider\b[^\n]*\benvironment variable is not set\b|remove "modelProvider" from settings\.json/i;
/** Active non-OAuth credentials (Gemini API key, Enterprise LLM Gateway, etc.)
 * that cannot report account quota via `agy usage` but work normally over ACP. */
const USAGE_UNAVAILABLE_FOR_ACTIVE_AUTH = /\busage is not available with\b/i;

function antigravitySettingsPath(): string {
  return path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json');
}

/** Remove only top-level `"modelProvider"` from Antigravity's native settings
 * when the user explicitly chooses to switch back to Google sign-in. Preserves
 * every other key, BOM, and file permissions; never touches malformed JSON. */
export async function clearAntigravityModelProvider(settingsPath = antigravitySettingsPath()): Promise<boolean> {
  let raw: string;
  let mode: number | undefined;
  try {
    const [content, stat] = await Promise.all([
      fs.readFile(settingsPath, 'utf8'),
      fs.stat(settingsPath).catch(() => undefined),
    ]);
    raw = content;
    mode = stat ? (stat.mode & 0o777) : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw new AgentConfigurationError(`Could not read ${settingsPath} to switch Antigravity to Google sign-in.`);
  }
  const hasBom = raw.startsWith('\uFEFF');
  const body = hasBom ? raw.slice(1) : raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new AgentConfigurationError(`Could not parse ${settingsPath}. Remove "modelProvider" manually, then retry.`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AgentConfigurationError(`Unexpected format in ${settingsPath}. Remove "modelProvider" manually, then retry.`);
  }
  const record = parsed as Record<string, unknown>;
  if (!Object.hasOwn(record, 'modelProvider')) return false;
  delete record.modelProvider;
  const serialized = `${hasBom ? '\uFEFF' : ''}${JSON.stringify(record, null, 2)}\n`;
  const tempPath = `${settingsPath}.stashbase-tmp-${process.pid}-${randomUUID()}`;
  try {
    await fs.writeFile(tempPath, serialized, { encoding: 'utf8', ...(mode !== undefined ? { mode } : {}) });
    await fs.rename(tempPath, settingsPath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw new AgentConfigurationError(`Could not update ${settingsPath} to remove "modelProvider": ${error instanceof Error ? error.message : String(error)}`);
  }
  return true;
}

export type AntigravityAuthState =
  | { state: 'signed-in' }
  | { state: 'signed-out' }
  | { state: 'refused'; reason: string }
  | { state: 'configuration-error'; reason: string }
  | { state: 'unknown' };

/** Allow cold-start security scans (e.g. Windows Defender on a fresh binary)
 * without spuriously falling back to blocking legacy probes. */
const HELP_PROBE_TIMEOUT_MS = 15_000;
/** Keep large JSON usage/help payloads intact instead of truncating opening braces. */
const PROBE_MAX_OUTPUT_CHARS = 64 * 1024;
/** Brief graceful exit window after ACP `authenticate` succeeds so the CLI can
 * flush saved credentials before forced termination (`taskkill /F` on Windows). */
const AUTH_EXIT_GRACE_MS = 1_500;
const AGY_LOGIN_POLL_MS = 3_000;
const AGY_LOGIN_STATUS_SIGNED_IN = /\bsigned in\b/i;

/** Classify one `agy usage --output-format json` (or legacy `-p /usage`) run.
 * Positive evidence is either an explicit JSON `status: "SUCCESS"` with exit 0
 * or an explicit active-provider response where quota reporting is unsupported
 * (such as a configured Gemini API key or Enterprise LLM Gateway). Empty or
 * non-JSON exit-0 output (such as an IDE launcher shim) stays `unknown` so
 * setup never reports a false ready state. */
export function antigravityAuthState(result: ProbeResult): AntigravityAuthState {
  const output = `${result.stdout}\n${result.stderr}`;
  const envelope = lastJsonObject(result.stdout);
  const error = typeof envelope?.error === 'string' ? envelope.error : '';
  const status = typeof envelope?.status === 'string' ? envelope.status.toUpperCase() : '';
  const combined = `${error}\n${output}`;
  if ((result.status !== 0 || status === 'ERROR') && API_KEY_PROVIDER_CONFLICT.test(combined)) {
    const settings = antigravitySettingsPath();
    return {
      state: 'configuration-error',
      reason: `Antigravity is configured for an API key provider whose key is not set. Remove "modelProvider" from ${settings}, then retry to sign in with Google using the default backend, or set the required API key.`,
    };
  }
  if (result.status === 0 && status === 'SUCCESS') return { state: 'signed-in' };
  if (REFUSED.test(output)) return { state: 'refused', reason: providerSentence(error || output) };
  if (SIGNED_OUT.test(output)) return { state: 'signed-out' };
  if ((result.status !== 0 || status === 'ERROR') && USAGE_UNAVAILABLE_FOR_ACTIVE_AUTH.test(combined)) {
    return { state: 'signed-in' };
  }
  return { state: 'unknown' };
}

export async function antigravityIsAuthenticated(executable: string, signal?: AbortSignal): Promise<boolean> {
  const env = agentCliEnv({}, [commandDir(executable)]);
  const help = await probeAgentCommand(executable, ['--help'], {
    env, signal, timeoutMs: HELP_PROBE_TIMEOUT_MS, maxOutputChars: PROBE_MAX_OUTPUT_CHARS,
  }).catch(() => {
    signal?.throwIfAborted();
    return undefined;
  });
  const helpOutput = `${help?.stdout ?? ''}\n${help?.stderr ?? ''}`;
  const hasUsage = /^\s+usage\s+\S/m.test(helpOutput);
  const hasAcp = /^\s+acp\s+\S/m.test(helpOutput);
  // The standalone usage subcommand reports signed out without starting OAuth.
  // Older CLIs only have the read-only slash command in print mode.
  const usage = hasUsage
    ? ['usage', '--output-format', 'json']
    : ['--output-format', 'json', '-p', '/usage'];
  const result = await probeAgentCommand(executable, usage, {
    env, signal, timeoutMs: 60_000, maxOutputChars: PROBE_MAX_OUTPUT_CHARS,
  }).catch((error: unknown) => {
    signal?.throwIfAborted();
    if (error instanceof Error) {
      const stdout = 'stdout' in error && typeof error.stdout === 'string' ? error.stdout : '';
      const stderr = 'stderr' in error && typeof error.stderr === 'string' ? error.stderr : '';
      // A legacy probe can time out after explicitly requesting sign-in.
      if (antigravityAuthState({ status: null, stdout, stderr }).state === 'signed-out') return { status: null, stdout, stderr };
      if ('stdout' in error) error.stdout = redactLoginOutput(stdout);
      if ('stderr' in error) error.stderr = redactLoginOutput(stderr);
    }
    throw error;
  });
  const auth = antigravityAuthState(result);
  if (auth.state === 'signed-in') return true;
  if (auth.state === 'signed-out') return false;
  if (auth.state === 'refused') {
    throw new AgentAccountRefusedError(`Antigravity is signed in, but Google refused this account: ${loginOutputDetail(auth.reason)}`);
  }
  if (auth.state === 'configuration-error') {
    throw Object.assign(new AgentConfigurationError(auth.reason), {
      exitCode: result.status, stdout: redactLoginOutput(result.stdout), stderr: redactLoginOutput(result.stderr),
    });
  }
  // A non-CLI launcher (such as an IDE `agy.cmd` shim on Windows) can exit 0
  // without advertising `usage`/`acp` or returning a JSON status envelope.
  if (result.status === 0 && !lastJsonObject(result.stdout) && help?.status === 0 && !hasUsage && !hasAcp) {
    throw new AgentBrowserSignInUnsupportedError(BROWSER_SIGN_IN_UNSUPPORTED);
  }
  const output = loginOutputDetail(`${result.stdout}\n${result.stderr}`);
  throw new Error(`Could not check Antigravity sign-in using ${executable} (exit ${result.status ?? 'unknown'}${output ? `: ${output}` : ''}).`);
}

/** The provider's own sentence, without the CLI's call chain
 * (`/usage failed: retrieving quota summary: … PERMISSION_DENIED (code 403): `). */
function providerSentence(text: string): string {
  const line = text.split(/\r?\n/).map((entry) => entry.trim()).find((entry) => REFUSED.test(entry)) ?? text.trim();
  const sentence = line.replace(/^.*\(code \d+\):\s*/, '').replace(/^error:\s*/i, '').trim();
  return (sentence || line).slice(0, 600);
}

const AUTHORIZATION_PREFIX = 'Open the following link to authenticate the ACP server: ';
const LOG_BROWSER_PREFIX = 'Opening browser for Google sign-in: ';
const ALREADY_SIGNED_IN = /\balready (?:logged|signed) in\b/i;
const BROWSER_SIGN_IN_UNSUPPORTED = 'Update Antigravity to use browser sign-in from StashBase.';

async function antigravityCapabilities(
  executable: string,
  signal: AbortSignal,
): Promise<{ hasLogin: boolean; hasLogout: boolean; hasAcp: boolean }> {
  const env = agentCliEnv({}, [commandDir(executable)]);
  const { status, stdout, stderr } = await probeAgentCommand(executable, ['--help'], {
    env, signal, timeoutMs: HELP_PROBE_TIMEOUT_MS, maxOutputChars: PROBE_MAX_OUTPUT_CHARS,
  });
  if (status !== 0) return { hasLogin: false, hasLogout: false, hasAcp: false };
  const output = `${stdout}\n${stderr}`;
  return {
    hasLogin: /^\s+login\s+\S/m.test(output),
    hasLogout: /^\s+logout\s+\S/m.test(output),
    hasAcp: /^\s+acp\s+\S/m.test(output),
  };
}

export async function antigravityHasAcp(executable: string, signal: AbortSignal): Promise<boolean> {
  const caps = await antigravityCapabilities(executable, signal);
  return caps.hasLogin || caps.hasAcp;
}

async function antigravitySupportsAcpLogFile(executable: string, signal: AbortSignal): Promise<boolean> {
  const env = agentCliEnv({}, [commandDir(executable)]);
  const help = await probeAgentCommand(executable, ['acp', '--help'], {
    env, signal, timeoutMs: HELP_PROBE_TIMEOUT_MS, maxOutputChars: PROBE_MAX_OUTPUT_CHARS,
  }).catch(() => {
    signal.throwIfAborted();
    return undefined;
  });
  return help?.status === 0 && /^\s+--log-file\b/m.test(`${help.stdout}\n${help.stderr}`);
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function validatedGoogleOAuthUrl(address: string): string | undefined {
  if (address.length > 4000 || /\s/.test(address)) return undefined;
  const url = URL.parse(address);
  if (!url || url.origin !== 'https://accounts.google.com' || url.username || url.password || url.hash) return undefined;
  if (url.pathname !== '/o/oauth2/v2/auth' && url.pathname !== '/o/oauth2/auth') return undefined;
  const callback = URL.parse(url.searchParams.get('redirect_uri') ?? '');
  if (!callback || callback.protocol !== 'http:' || !callback.port ||
      !isLoopbackHost(callback.hostname) || callback.username || callback.password) return undefined;
  if (url.searchParams.get('response_type') !== 'code' || !url.searchParams.get('state') ||
      url.searchParams.getAll('redirect_uri').length !== 1) return undefined;
  return address;
}

function validatedLoopbackOnboardingUrl(address: string): string | undefined {
  if (address.length > 4000 || /\s/.test(address)) return undefined;
  const url = URL.parse(address);
  if (!url || url.protocol !== 'http:' || !url.port || !isLoopbackHost(url.hostname)) return undefined;
  if (url.username || url.password || url.hash) return undefined;
  if (url.pathname !== '/onboarding') return undefined;
  // agy 1.5.32's local HTTP ACP onboarding server omits /connect-websocket,
  // while its bundled web UI defaults to WebSocket with no HTTP fallback on http:.
  if (url.searchParams.get('acpOnboarding') === '1' && !url.searchParams.has('useWebSocket')) {
    url.searchParams.set('useWebSocket', 'false');
    return url.toString();
  }
  return address;
}

/** The CLI can print a direct Google OAuth URL (`agy login` or older `agy acp`)
 * or log its local onboarding page to the ACP log file (agy 1.5.30+). */
export function authorizationPage(line: string): string | undefined {
  if (line.startsWith(AUTHORIZATION_PREFIX)) {
    return validatedGoogleOAuthUrl(line.slice(AUTHORIZATION_PREFIX.length).trim());
  }
  const logIndex = line.indexOf(LOG_BROWSER_PREFIX);
  if (logIndex !== -1) {
    const address = line.slice(logIndex + LOG_BROWSER_PREFIX.length).trim();
    return validatedGoogleOAuthUrl(address) ?? validatedLoopbackOnboardingUrl(address);
  }
  const trimmed = line.trim();
  if (trimmed.startsWith('https://accounts.google.com/')) {
    return validatedGoogleOAuthUrl(trimmed);
  }
  return undefined;
}

/** Reuse the provider's selected enterprise identity when it is configured. */
async function oauthMethod(settingsPath = antigravitySettingsPath()): Promise<'oauth-personal' | 'oauth-business'> {
  try {
    const settings = await fs.readFile(settingsPath, 'utf8');
    return JSON.parse(settings.replace(/^\uFEFF/, '')).auth?.type === 'oauth-business' ? 'oauth-business' : 'oauth-personal';
  } catch {
    return 'oauth-personal';
  }
}

async function antigravitySupportsLoginStatus(executable: string, signal: AbortSignal): Promise<boolean> {
  const env = agentCliEnv({}, [commandDir(executable)]);
  const help = await probeAgentCommand(executable, ['login', '--help'], {
    env, signal, timeoutMs: HELP_PROBE_TIMEOUT_MS, maxOutputChars: PROBE_MAX_OUTPUT_CHARS,
  }).catch(() => {
    signal.throwIfAborted();
    return undefined;
  });
  return help?.status === 0 && /^\s+--status\b/m.test(`${help.stdout}\n${help.stderr}`);
}

async function antigravityLoginStatusSignedIn(executable: string, signal: AbortSignal): Promise<boolean> {
  try {
    const result = await probeAgentCommand(executable, ['login', '--status'], {
      env: agentCliEnv({}, [commandDir(executable)]),
      signal,
      timeoutMs: 10_000,
      maxOutputChars: PROBE_MAX_OUTPUT_CHARS,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    return result.status === 0 && AGY_LOGIN_STATUS_SIGNED_IN.test(output) && !SIGNED_OUT.test(output);
  } catch {
    signal.throwIfAborted();
    return false;
  }
}

async function runAgyLoginSubcommand(
  executable: string,
  bounded: AbortSignal,
  signal: AbortSignal,
  deadline: AbortSignal,
  options: AgentLoginOptions,
  watchExternalSignIn: boolean,
  pollMs: number,
  exitGraceMs: number,
): Promise<{ page?: string; detail: string; confirmed?: boolean }> {
  const env = agentCliEnv({}, [commandDir(executable)]);
  const launch = agentCliLaunch(executable, ['login']);
  const child = spawn(launch.command, launch.args, {
    cwd: os.tmpdir(), env, detached: process.platform !== 'win32', windowsHide: true,
    windowsVerbatimArguments: launch.windowsVerbatimArguments, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdout = readline.createInterface({ input: child.stdout });
  const stderr = readline.createInterface({ input: child.stderr });
  let exited = false;
  let detail = '';
  let page: string | undefined;
  const loginStartedAt = Date.now();
  options.onSignInTelemetry?.({ browser_mode: 'cli_default', url_capture: 'none' });
  const capture = (line: string) => {
    if (!page && !bounded.aborted) {
      page = authorizationPage(line);
      if (page) {
        options.onSignInTelemetry?.({
          browser_mode: 'cli_default',
          url_capture: 'complete',
          url_source: 'stdout',
          url_capture_ms: Math.max(0, Date.now() - loginStartedAt),
        });
        options.onSignInUrl?.(page);
      }
    }
    detail = loginOutputDetail(`${detail} ${line}`);
  };
  stdout.on('line', capture);
  stderr.on('line', capture);
  options.onSignInStarted?.();

  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(bounded.reason);
    if (bounded.aborted) onAbort();
    else bounded.addEventListener('abort', onAbort, { once: true });
  });
  const completion = waitForExtractorTree(child).finally(() => { exited = true; });
  const closed = completion.then(() => {}, () => {});
  let confirmed = false;
  const poll = async () => {
    while (watchExternalSignIn && !exited && !bounded.aborted) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        closed,
        aborted.catch(() => {}),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, pollMs);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
      if (exited || bounded.aborted) return;
      if (await antigravityLoginStatusSignedIn(executable, bounded)) {
        confirmed = true;
        if (!exited) {
          let graceTimer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            closed,
            new Promise<void>((resolve) => {
              graceTimer = setTimeout(resolve, exitGraceMs);
              graceTimer.unref?.();
            }),
          ]);
          clearTimeout(graceTimer);
        }
        if (!exited) terminateExtractorTree(child);
        return;
      }
    }
  };

  try {
    const [code] = await Promise.all([Promise.race([completion, aborted]), poll().catch(() => {})]);
    bounded.throwIfAborted();
    if (confirmed) return { ...(page ? { page } : {}), detail, confirmed: true };
    if (code !== 0) {
      const reason = `Antigravity browser sign-in failed (exit ${code ?? 'unknown'}).`;
      throw new Error(detail ? `${reason}\n${detail}` : reason);
    }
    return { ...(page ? { page } : {}), detail };
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    if (deadline.aborted) {
      throw new AgentSignInTimeoutError(
        watchExternalSignIn
          ? 'Antigravity sign-in timed out. Retry to open a new browser authorization, or run `agy login` in your terminal.'
          : 'Antigravity sign-in timed out. Retry to open a new browser authorization.',
      );
    }
    const cause = loginOutputDetail(error instanceof Error ? error.message : String(error));
    throw new Error(detail && !cause.includes(detail) ? `${cause}\n${detail}` : cause);
  } finally {
    if (onAbort) bounded.removeEventListener('abort', onAbort);
    if (!exited) terminateExtractorTree(child);
    await completion.catch(() => {});
    stdout.close();
    stderr.close();
  }
}

export async function loginToAntigravity(
  executable: string,
  signal: AbortSignal,
  options: AgentLoginOptions,
  limits: {
    isAuthenticated?: (executable: string, signal: AbortSignal) => Promise<boolean>;
    timeoutMs?: number;
    pollMs?: number;
    exitGraceMs?: number;
    settingsPath?: string;
  } = {},
): Promise<void | 'verified'> {
  const deadline = AbortSignal.timeout(limits.timeoutMs ?? 10 * 60_000);
  const bounded = AbortSignal.any([signal, deadline]);
  bounded.throwIfAborted();
  if (options.resetProvider) {
    await clearAntigravityModelProvider(limits.settingsPath);
    bounded.throwIfAborted();
  }
  try {
    const signedIn = await (limits.isAuthenticated ?? antigravityIsAuthenticated)(executable, bounded);
    bounded.throwIfAborted();
    if (signedIn && !options.reauthenticate && !options.enterprise) return 'verified';
  } catch (error) {
    bounded.throwIfAborted();
    if (error instanceof AgentConfigurationError ||
        error instanceof AgentBrowserSignInUnsupportedError ||
        (error instanceof AgentAccountRefusedError && !options.enterprise)) throw error;
  }

  const caps = await antigravityCapabilities(executable, bounded);
  if (!caps.hasLogin && !caps.hasAcp) {
    throw new AgentBrowserSignInUnsupportedError(BROWSER_SIGN_IN_UNSUPPORTED);
  }
  const method = options.enterprise ? 'oauth-business' : await oauthMethod(limits.settingsPath);
  bounded.throwIfAborted();

  // Prefer the direct `agy login` browser OAuth flow for personal Google
  // sign-in: it opens accounts.google.com directly with a loopback callback
  // and avoids the ACP embedded onboarding webview SPA.
  if (caps.hasLogin && method === 'oauth-personal') {
    const supportsStatus = !options.reauthenticate && await antigravitySupportsLoginStatus(executable, bounded);
    bounded.throwIfAborted();
    const pollMs = limits.pollMs ?? AGY_LOGIN_POLL_MS;
    const exitGraceMs = limits.exitGraceMs ?? AUTH_EXIT_GRACE_MS;
    const first = await runAgyLoginSubcommand(
      executable, bounded, signal, deadline, options, supportsStatus, pollMs, exitGraceMs,
    );
    if (options.reauthenticate && !first.page && ALREADY_SIGNED_IN.test(first.detail) && caps.hasLogout) {
      const env = agentCliEnv({}, [commandDir(executable)]);
      await probeAgentCommand(executable, ['logout'], { env, signal: bounded, timeoutMs: HELP_PROBE_TIMEOUT_MS }).catch(() => {
        bounded.throwIfAborted();
      });
      await runAgyLoginSubcommand(executable, bounded, signal, deadline, options, false, pollMs, exitGraceMs);
    }
    return;
  }

  if (!caps.hasAcp) {
    throw new AgentBrowserSignInUnsupportedError(BROWSER_SIGN_IN_UNSUPPORTED);
  }
  const supportsLogFile = await antigravitySupportsAcpLogFile(executable, bounded);
  bounded.throwIfAborted();
  const logDir = supportsLogFile ? await fs.mkdtemp(path.join(os.tmpdir(), 'stashbase-agy-login-')) : undefined;
  const logFile = logDir ? path.join(logDir, 'acp.log') : undefined;
  const env = agentCliEnv({}, [commandDir(executable)]);
  const launch = agentCliLaunch(executable, logFile ? ['acp', '--log-file', logFile] : ['acp']);
  const child = spawn(launch.command, launch.args, {
    cwd: os.tmpdir(), env, detached: process.platform !== 'win32', windowsHide: true,
    windowsVerbatimArguments: launch.windowsVerbatimArguments, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const stdout = readline.createInterface({ input: child.stdout });
  const stderr = readline.createInterface({ input: child.stderr });
  let exited = false;
  let detail = '';
  let page: string | undefined;
  let requesting = false;
  let logPollTimer: ReturnType<typeof setTimeout> | undefined;
  const completion = waitForExtractorTree(child)
    .then((code) => new Error(`Antigravity closed before browser sign-in finished (exit ${code ?? 'unknown'}).`),
      (error: Error) => error)
    .finally(() => { exited = true; });

  const acpLoginStartedAt = Date.now();
  const recordPage = (line: string, source: 'stdout' | 'log') => {
    if (requesting && !page && !bounded.aborted) {
      page = authorizationPage(line);
      if (page) {
        options.onSignInTelemetry?.({
          browser_mode: 'cli_default',
          url_capture: 'complete',
          url_source: source,
          url_capture_ms: Math.max(0, Date.now() - acpLoginStartedAt),
        });
        options.onSignInUrl?.(page);
      }
    }
  };
  const capture = (line: string) => {
    recordPage(line, 'stdout');
    detail = loginOutputDetail(`${detail} ${line}`);
  };
  const startLogPoll = () => {
    if (!logFile) return;
    let scannedLines = 0;
    const poll = async () => {
      if (exited || page || bounded.aborted) return;
      try {
        const content = await fs.readFile(logFile, 'utf8');
        const lines = content.split(/\r?\n/);
        for (let i = scannedLines; i < lines.length; i++) {
          recordPage(lines[i]!, 'log');
          if (page) return;
        }
        scannedLines = Math.max(0, lines.length - 1);
      } catch {
        // Log file may not be created yet.
      }
      if (!exited && !page && !bounded.aborted) {
        logPollTimer = setTimeout(() => { void poll(); }, 150);
        logPollTimer.unref?.();
      }
    };
    logPollTimer = setTimeout(() => { void poll(); }, 150);
    logPollTimer.unref?.();
  };
  stderr.on('line', capture);
  const request = (id: number, method: string, params: unknown) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  };
  let handshake: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const response = new Promise<void>((resolve, reject) => {
    onAbort = () => reject(bounded.reason);
    bounded.addEventListener('abort', onAbort, { once: true });
    child.stdin.on('error', reject);
    const failedHandshake = () => reject(new Error('Antigravity did not start browser sign-in. Check that the CLI is up to date.'));
    handshake = setTimeout(failedHandshake, 15_000);
    stdout.on('line', (line) => {
      if (bounded.aborted) return;
      const message = lastJsonObject(line);
      if (!message || message.id !== (requesting ? 2 : 1)) { capture(line); return; }
      if (message.error && typeof message.error === 'object') {
        const error = message.error as { message?: unknown };
        reject(new Error(typeof error.message === 'string' ? redactLoginOutput(error.message) : 'Antigravity refused browser sign-in.'));
        return;
      }
      if (!message.result || typeof message.result !== 'object' || Array.isArray(message.result)) return;
      if (requesting) { resolve(); return; }
      const initialized = message.result as { protocolVersion?: unknown; authMethods?: Array<{ id?: string }> };
      if (typeof initialized.protocolVersion !== 'number' || initialized.protocolVersion < 1) {
        reject(new Error('This version of Antigravity uses a different ACP protocol version. Install the latest official Antigravity CLI, then retry.'));
        return;
      }
      if (!Array.isArray(initialized.authMethods) || !initialized.authMethods.some((choice) => choice?.id === method)) {
        const account = method === 'oauth-business' ? 'Gemini Enterprise' : 'Google';
        reject(new Error(`This version of Antigravity does not offer ${account} browser sign-in. Install a version that supports this sign-in and retry.`));
        return;
      }
      clearTimeout(handshake);
      requesting = true;
      options.onSignInTelemetry?.({ browser_mode: 'cli_default', url_capture: 'none' });
      options.onSignInStarted?.(method === 'oauth-business' ? true : undefined);
      startLogPoll();
      request(2, 'authenticate', { methodId: method });
    });
    if (bounded.aborted) onAbort();
    else request(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
  });
  let authenticated = false;
  try {
    await Promise.race([response, completion.then((error) => { throw error; })]);
    bounded.throwIfAborted();
    authenticated = true;
    // ACP confirms authorization. The coordinator checks provider readiness
    // before it writes MCP configuration or releases a pending send.
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    if (deadline.aborted) {
      throw new AgentSignInTimeoutError('Antigravity sign-in timed out. Retry to open a new browser authorization.');
    }
    const cause = loginOutputDetail(error instanceof Error ? error.message : String(error));
    throw new Error(detail && !cause.includes(detail) ? `${cause}\n${detail}` : cause);
  } finally {
    clearTimeout(handshake);
    clearTimeout(logPollTimer);
    if (onAbort) bounded.removeEventListener('abort', onAbort);
    if (authenticated && !exited) {
      try { child.stdin.end(); } catch { /* stdin already closed */ }
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        completion,
        new Promise<void>((resolve) => {
          graceTimer = setTimeout(resolve, AUTH_EXIT_GRACE_MS);
          graceTimer.unref?.();
        }),
      ]);
      clearTimeout(graceTimer);
    }
    if (!exited) terminateExtractorTree(child);
    await completion;
    stdout.close();
    stderr.close();
    if (logDir) await fs.rm(logDir, { recursive: true, force: true }).catch(() => {});
  }
}

function lastJsonObject(text: string): Record<string, unknown> | null {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const candidate of [text.trim(), ...lines.reverse()]) {
    if (!candidate.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // Not a whole JSON object; try the next line.
    }
  }
  return null;
}
