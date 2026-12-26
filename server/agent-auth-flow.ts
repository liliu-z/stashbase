/**
 * Native CLI authentication probing and browser OAuth sign-in flow.
 *
 * Delegates credential storage entirely to each provider's own CLI; no tokens
 * ever pass through StashBase.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { NativeAgentId } from './agent-runtime-paths.ts';
import { probeAgentCommand } from './agent-probe.ts';
import { agentCliLaunch } from './agent-cli-launch.ts';
import {
  AgentAuthenticationRequiredError,
  AgentSignInTimeoutError,
  loginOutputDetail,
  redactLoginOutput,
} from './agent-setup-diagnostic.ts';
import { classifyAgentTurnFailure } from './agent-turn-failure.ts';
import { agentCliEnv, commandDir, environmentValue } from './agent-cli.ts';
import { writeFileAtomic } from './atomic-write.ts';
import { NATIVE_AGENTS } from './native-agents.ts';
import { antigravityIsAuthenticated, loginToAntigravity } from './antigravity-setup.ts';
import { terminateExtractorTree as terminateInstallerTree, waitForExtractorTree } from './extractor-process.ts';
import type { AgentLoginOptions } from './agent-bootstrap-coordinator.ts';
import type { AgentSignInSummary } from '../shared/protocols/http/telemetry.ts';

const AGENT_LOGIN_TIMEOUT_MS = 10 * 60_000;
const AGENT_LOGIN_POLL_MS = 3_000;
const SIGN_IN_URL_POLL_MS = 150;
/** Keep large JSON auth status payloads intact instead of truncating opening braces. */
const AUTH_PROBE_MAX_OUTPUT_CHARS = 64 * 1024;
/** Brief graceful exit window once status confirms sign-in so the CLI can flush
 * credentials and finish its browser response before forced termination. */
const AUTH_EXIT_GRACE_MS = 1_500;

const ANSI_ESCAPE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const CODEX_SIGNED_OUT = /\b(?:not (?:logged|signed) in|not authenticated|unauthenticated)\b/i;
const CODEX_SIGNED_IN_LINE =
  /^\s*(?:[✓✔•*>-]\s*)?(?:(?:logged|signed) in|authenticated|api key configured)(?:\b|$)/im;
const CODEX_MASKED_API_KEY = /\bapi key configured\s*[-:]\s*\S+/gi;
const LOGIN_ABORTED_OR_FAILED =
  /\b(?:(?:sign[- ]?in|login|authentication|oauth)\s+(?:was\s+)?(?:cancelled|canceled|aborted|failed|denied|rejected|error)|authentication_error|access_denied)\b/i;
const ALREADY_SIGNED_IN = /\balready (?:logged|signed) in\b/i;

export type NativeAgentAuthState =
  | { state: 'signed-in' }
  | { state: 'signed-out' }
  | { state: 'auth-expired' }
  | { state: 'unknown' };

type AuthProbeResult = { status: number | null; stdout: string; stderr: string };

function agentLabel(id: NativeAgentId): string {
  return NATIVE_AGENTS[id].label;
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE, '');
}

function parsePlainJsonObject(candidate: string): Record<string, unknown> | null {
  if (!candidate.startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(candidate);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Not a complete JSON object.
  }
  return null;
}

/** Extract the last JSON object from CLI output (single-line or pretty-printed),
 * returning both the parsed object and any surrounding non-JSON diagnostic text. */
function extractJsonObject(text: string): { object: Record<string, unknown>; rest: string } | null {
  const trimmed = text.trim();
  const whole = parsePlainJsonObject(trimmed);
  if (whole) return { object: whole, rest: '' };

  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    const parsed = parsePlainJsonObject(line);
    if (parsed) {
      const rest = [...lines.slice(0, i), ...lines.slice(i + 1)].join('\n');
      return { object: parsed, rest };
    }
  }

  let end = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmedLine = lines[i]!.trim();
    if (end === -1 && trimmedLine.endsWith('}')) end = i;
    if (end !== -1 && trimmedLine.startsWith('{')) {
      const block = lines.slice(i, end + 1).join('\n').trim();
      const parsed = parsePlainJsonObject(block);
      if (parsed) {
        const rest = [...lines.slice(0, i), ...lines.slice(end + 1)].join('\n');
        return { object: parsed, rest };
      }
    }
  }
  return null;
}

/** Classify one `claude auth status` or `codex login status` probe.
 * Only explicit positive evidence with exit 0 counts as `signed-in`; empty,
 * help, or non-CLI launcher exit-0 output stays `unknown` so setup never
 * reports a false ready state. */
export function nativeAgentAuthState(
  id: Exclude<NativeAgentId, 'antigravity'>,
  result: AuthProbeResult,
): NativeAgentAuthState {
  const stdoutClean = stripAnsi(result.stdout);
  const stderrClean = stripAnsi(result.stderr);
  if (id === 'claude') {
    const stdoutExtracted = extractJsonObject(stdoutClean);
    const stderrExtracted = stdoutExtracted ? null : extractJsonObject(stderrClean);
    const extracted = stdoutExtracted ?? stderrExtracted;
    const envelope = extracted?.object;
    const envelopeStatus = typeof envelope?.status === 'string' ? envelope.status.toLowerCase() : '';
    const loggedIn = typeof envelope?.loggedIn === 'boolean'
      ? envelope.loggedIn
      : typeof envelope?.authenticated === 'boolean'
        ? envelope.authenticated
        : typeof envelope?.signedIn === 'boolean'
          ? envelope.signedIn
          : (envelopeStatus === 'logged_in' || envelopeStatus === 'authenticated' || envelopeStatus === 'signed_in')
            ? true
            : (envelopeStatus === 'logged_out' || envelopeStatus === 'unauthenticated' || envelopeStatus === 'signed_out')
              ? false
              : undefined;
    // Keep JSON metadata fields (such as file paths or account IDs) out of
    // error-pattern matching so digits like `401` in a path never fake 401.
    const errorField = typeof envelope?.error === 'string' ? envelope.error : '';
    const diagnosticText = extracted
      ? [
          stdoutExtracted ? stdoutExtracted.rest : stdoutClean,
          stderrExtracted ? stderrExtracted.rest : stderrClean,
          errorField,
        ].join('\n').replace(/\s+/g, ' ').trim()
      : `${stdoutClean}\n${stderrClean}`.replace(/\s+/g, ' ').trim();
    if (classifyAgentTurnFailure(diagnosticText) === 'auth-expired') return { state: 'auth-expired' };
    if (result.status === 0 && loggedIn === true) return { state: 'signed-in' };
    if (loggedIn === false) return { state: 'signed-out' };
    if (!extracted) {
      if (CODEX_SIGNED_OUT.test(diagnosticText)) return { state: 'signed-out' };
      if (result.status === 0 && CODEX_SIGNED_IN_LINE.test(`${stdoutClean}\n${stderrClean}`)) return { state: 'signed-in' };
    }
    return { state: 'unknown' };
  }

  const rawClean = `${stdoutClean}\n${stderrClean}`;
  const normalized = rawClean.replace(/\s+/g, ' ').trim();
  const signedOut = CODEX_SIGNED_OUT.test(normalized);
  // Strip any masked API key token (e.g. `sk-***401`) so key fragments never
  // trip auth-error patterns like `\b401\b`.
  const authCheckText = (signedOut
    ? normalized.replace(/\b(?:not (?:logged|signed) in|not authenticated|unauthenticated)\b/gi, '')
    : normalized
  ).replace(CODEX_MASKED_API_KEY, 'API key configured');
  if (classifyAgentTurnFailure(authCheckText) === 'auth-expired') return { state: 'auth-expired' };
  if (signedOut) return { state: 'signed-out' };
  if (result.status === 0 && CODEX_SIGNED_IN_LINE.test(rawClean)) return { state: 'signed-in' };
  return { state: 'unknown' };
}

/** Ask the selected CLI before declaring readiness; this never starts login. */
export async function agentIsAuthenticated(
  id: NativeAgentId, executable: string, signal?: AbortSignal,
): Promise<boolean> {
  if (id === 'antigravity') return antigravityIsAuthenticated(executable, signal);
  const result = await probeAgentCommand(executable, id === 'claude' ? ['auth', 'status'] : ['login', 'status'], {
    timeoutMs: 20_000,
    signal,
    env: agentCliEnv({}, [commandDir(executable)]),
    maxOutputChars: AUTH_PROBE_MAX_OUTPUT_CHARS,
  });
  const auth = nativeAgentAuthState(id, result);
  if (auth.state === 'signed-in') return true;
  if (auth.state === 'signed-out') return false;
  const output = loginOutputDetail(`${result.stdout}\n${result.stderr}`);
  const termination = result.status !== null
    ? `exit ${result.status}`
    : result.signal
      ? `signal ${result.signal}`
      : 'exit unknown';
  const detail = `using ${executable} (${termination}${output ? `: ${output}` : ''}).`;
  // Read only completed probe output, never a launch/timeout error or the
  // executable path. The ordinary signed-out marker is not a refusal, but
  // cannot hide an explicit rejected credential elsewhere in the output.
  if (auth.state === 'auth-expired') {
    throw new AgentAuthenticationRequiredError(`${agentLabel(id)} sign-in was rejected. Sign in again.\nStatus ${detail}`);
  }
  throw new Error(`Could not check ${agentLabel(id)} sign-in ${detail}`);
}

/** The provider page a CLI prints for a browser that did not open, once the
 * whole address has arrived. Only a page that finishes sign-in by itself is
 * offered: one whose OAuth redirect stays on this machine, as Codex's does.
 * Claude prints a page that redirects to its provider and ends by showing a
 * code to paste into the CLI, and the login runs here without input, so that
 * page could never finish. Newer versions print it as a short link that names
 * no redirect, so a page that does not say where it returns is not offered. */
export function agentSignInUrl(output: string): string | undefined {
  for (const [page] of output.matchAll(/https:\/\/[^\s"'<>]+(?=[\s"'<>])/g)) {
    if (redirectsToThisMachine(page)) return page;
  }
  return undefined;
}

function redirectsToThisMachine(page: string): boolean {
  try {
    const { hostname, protocol } = new URL(new URL(page).searchParams.get('redirect_uri') ?? '');
    return protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
  } catch {
    return false;
  }
}

export interface CapturedSignInUrlInspection {
  status: 'empty' | 'invalid' | 'truncated' | 'opaque' | 'complete';
  url?: string;
}

/** Validate and classify a sign-in URL handed directly to our `BROWSER`
 * launcher. Unlike stdout scraping (which must ignore Claude's paste-code
 * fallback), `BROWSER` only ever receives the browser-callback authorization
 * URL itself. Any credential-free HTTPS URL stays openable so upstream short
 * links never wedge sign-in, while telemetry distinguishes complete loopback
 * OAuth URLs from truncated `&`-split or opaque links. */
export function inspectCapturedSignInUrl(raw: string): CapturedSignInUrlInspection {
  const candidate = raw.trim();
  if (!candidate) return { status: 'empty' };
  if (candidate.length > 4000 || /\s/.test(candidate)) return { status: 'invalid' };
  const url = URL.parse(candidate);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash) {
    return { status: 'invalid' };
  }
  if (redirectsToThisMachine(candidate)) return { status: 'complete', url: candidate };
  const looksLikeTruncatedOAuth =
    /oauth/i.test(url.pathname) &&
    !url.searchParams.has('redirect_uri') &&
    !url.searchParams.has('state') &&
    (url.searchParams.has('code') || url.searchParams.has('client_id') || url.searchParams.has('response_type'));
  return { status: looksLikeTruncatedOAuth ? 'truncated' : 'opaque', url: candidate };
}

export function validatedCapturedSignInUrl(raw: string): string | undefined {
  return inspectCapturedSignInUrl(raw).url;
}

/** Launcher script contents for intercepting Claude's `BROWSER` handoff.
 * On Windows, Claude's built-in opener invokes a hidden `rundll32`, so a
 * browser that is not yet running inherits `SW_HIDE` and stays invisible.
 * When the desktop shell drives sign-in (`STASHBASE_SIGN_IN_CAPTURE_ONLY=1`),
 * the launcher atomically records the URL and exits so Electron opens it from
 * the foreground window via `shell.openExternal` (avoiding Windows foreground
 * lock and hidden-child `xdg-open` issues). Outside Electron or if temp-file
 * capture fails, it validates an HTTP(S) scheme and falls back to `start ""`
 * (with `DisableDelayedExpansion` keeping `&`, `%`, `^`, and `!` literal),
 * `open`, or `xdg-open`. */
export function claudeBrowserOpenerContent(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    return [
      '@echo off',
      'setlocal DisableDelayedExpansion',
      'set "STASHBASE_URL=%~1"',
      'if not defined STASHBASE_URL exit /b 0',
      'setlocal EnableDelayedExpansion',
      'if defined STASHBASE_SIGN_IN_URL_FILE (',
      '  >"!STASHBASE_SIGN_IN_URL_FILE!.tmp" echo(!STASHBASE_URL!',
      '  if not errorlevel 1 move /y "!STASHBASE_SIGN_IN_URL_FILE!.tmp" "!STASHBASE_SIGN_IN_URL_FILE!" >nul 2>&1',
      ')',
      'if "!STASHBASE_SIGN_IN_CAPTURE_ONLY!"=="1" if exist "!STASHBASE_SIGN_IN_URL_FILE!" exit /b 0',
      'if /i not "!STASHBASE_URL:~0,8!"=="https://" if /i not "!STASHBASE_URL:~0,7!"=="http://" exit /b 1',
      'start "" "!STASHBASE_URL!"',
      '',
    ].join('\r\n');
  }
  const openCommand = platform === 'darwin' ? 'open' : 'xdg-open';
  return [
    '#!/bin/sh',
    '[ -n "${1:-}" ] || exit 0',
    'if [ -n "${STASHBASE_SIGN_IN_URL_FILE:-}" ]; then',
    '  if printf \'%s\\n\' "$1" > "${STASHBASE_SIGN_IN_URL_FILE}.tmp" 2>/dev/null; then',
    '    mv -f "${STASHBASE_SIGN_IN_URL_FILE}.tmp" "$STASHBASE_SIGN_IN_URL_FILE" 2>/dev/null || true',
    '  fi',
    'fi',
    'if [ "${STASHBASE_SIGN_IN_CAPTURE_ONLY:-}" = "1" ] && [ -s "${STASHBASE_SIGN_IN_URL_FILE:-}" ]; then',
    '  exit 0',
    'fi',
    'case "$1" in',
    '  https://*|http://*) ;;',
    '  *) exit 1 ;;',
    'esac',
    `exec ${openCommand} "$1"`,
    '',
  ].join('\n');
}

function ensureClaudeBrowserOpener(
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
): string | null {
  const isWin = platform === 'win32';
  const opener = path.join(
    homeDir,
    '.stashbase',
    'bin',
    isWin ? 'stashbase-open-browser.cmd' : 'stashbase-open-browser',
  );
  const content = claudeBrowserOpenerContent(platform);
  try {
    let existing: string | null = null;
    try {
      existing = fs.readFileSync(opener, 'utf8');
    } catch {
      existing = null;
    }
    if (existing !== content) {
      writeFileAtomic(opener, content, isWin ? {} : { mode: 0o755 });
    } else if (!isWin) {
      try {
        fs.accessSync(opener, fs.constants.X_OK);
      } catch {
        fs.chmodSync(opener, 0o755);
      }
    }
    return opener;
  } catch (error) {
    console.warn('[agent-auth] Could not prepare Claude browser launcher; falling back to default opener:', error);
    return null;
  }
}

interface ClaudeBrowserCapture {
  env: NodeJS.ProcessEnv;
  urlFile?: string;
  browserMode: AgentSignInSummary['browser_mode'];
  clientOpensBrowser: boolean;
  launcherError?: boolean;
  cleanup: () => void;
}

/** Provide a `BROWSER` launcher for Claude sign-in unless the reader set their
 * own non-empty `BROWSER`, plus a per-attempt temp file that captures the real
 * browser-callback URL for desktop `shell.openExternal` handoff and UI
 * recovery (`Open in browser` / `Copy link`). */
function prepareClaudeBrowserCapture(
  clientOpensBrowserRequested = false,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
): ClaudeBrowserCapture {
  if (environmentValue(process.env, 'BROWSER').trim()) {
    return { env: {}, browserMode: 'user_browser_env', clientOpensBrowser: false, cleanup: () => {} };
  }
  const opener = ensureClaudeBrowserOpener(platform, homeDir);
  if (!opener) {
    return { env: {}, browserMode: 'cli_default', clientOpensBrowser: false, launcherError: true, cleanup: () => {} };
  }
  const env: NodeJS.ProcessEnv = {};
  for (const key of Object.keys(process.env)) {
    if (key.toLowerCase() === 'browser' && key !== 'BROWSER') env[key] = undefined;
  }
  env.BROWSER = opener;
  env.STASHBASE_SIGN_IN_CAPTURE_ONLY = undefined;
  let tempDir: string | undefined;
  try {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-sign-in-'));
  } catch (error) {
    console.warn('[agent-auth] Could not create sign-in URL capture directory:', error);
    return { env, browserMode: 'launcher_script', clientOpensBrowser: false, launcherError: true, cleanup: () => {} };
  }
  const urlFile = path.join(tempDir, 'url.txt');
  env.STASHBASE_SIGN_IN_URL_FILE = urlFile;
  if (clientOpensBrowserRequested) {
    env.STASHBASE_SIGN_IN_CAPTURE_ONLY = '1';
  }
  return {
    env,
    urlFile,
    browserMode: clientOpensBrowserRequested ? 'client_handoff' : 'launcher_script',
    clientOpensBrowser: clientOpensBrowserRequested,
    cleanup: () => {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* best-effort */ }
    },
  };
}

export interface AgentLoginLimits {
  isAuthenticated: (id: NativeAgentId, executable: string, signal: AbortSignal) => Promise<boolean>;
  pollMs: number;
  timeoutMs: number;
  exitGraceMs: number;
}

/** Reject an exit-0 login run whose own output explicitly reports cancellation,
 * rejection, or (during reauthentication) skipping login due to stale credentials. */
function loginExitZeroRefusal(output: string, reauthenticate: boolean): string | null {
  const clean = redactLoginOutput(output).replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  if (reauthenticate && ALREADY_SIGNED_IN.test(clean)) {
    return 'sign-in kept the previously rejected credentials instead of starting a new sign-in.';
  }
  if (LOGIN_ABORTED_OR_FAILED.test(clean)) {
    return 'sign-in did not complete.';
  }
  return null;
}

/** Run the Agent's own browser-based login. The selected CLI opens the provider
 * page and writes credentials to its normal home; no token passes through
 * StashBase. */
export async function loginToAgent(
  id: NativeAgentId,
  executable: string,
  signal: AbortSignal,
  options: AgentLoginOptions = {},
  overrides: Partial<AgentLoginLimits> = {},
): Promise<void | 'verified'> {
  signal.throwIfAborted();
  const isAuthenticated = overrides.isAuthenticated ?? agentIsAuthenticated;
  if (id === 'antigravity') {
    return loginToAntigravity(executable, signal, options, {
      timeoutMs: overrides.timeoutMs ?? AGENT_LOGIN_TIMEOUT_MS,
      ...(overrides.pollMs !== undefined ? { pollMs: overrides.pollMs } : {}),
      ...(overrides.exitGraceMs !== undefined ? { exitGraceMs: overrides.exitGraceMs } : {}),
      isAuthenticated: (command, attempt) => isAuthenticated(id, command, attempt),
    });
  }
  const label = agentLabel(id);
  const signedIn = async () => {
    try {
      return await isAuthenticated(id, executable, signal);
    } catch {
      signal.throwIfAborted();
      return false;
    }
  };
  const watch = !options.reauthenticate;
  if (watch && await signedIn()) return;
  signal.throwIfAborted();
  const launch = agentCliLaunch(executable, id === 'claude' ? ['auth', 'login'] : ['login']);
  const browserCapture: ClaudeBrowserCapture = id === 'claude'
    ? prepareClaudeBrowserCapture(options.browserHandoff === 'client')
    : { env: {}, browserMode: 'cli_default', clientOpensBrowser: false, cleanup: () => {} };
  const loginStartedAt = Date.now();
  let signInTelemetry: AgentSignInSummary = {
    browser_mode: browserCapture.browserMode,
    url_capture: 'none',
    ...(browserCapture.launcherError ? { launcher_error: true } : {}),
  };
  const reportSignInTelemetry = (patch?: Partial<AgentSignInSummary>) => {
    if (patch) signInTelemetry = { ...signInTelemetry, ...patch };
    options.onSignInTelemetry?.({ ...signInTelemetry });
  };
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(launch.command, launch.args, {
      env: agentCliEnv(browserCapture.env, [commandDir(executable)]),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
    });
  } catch (error) {
    browserCapture.cleanup();
    throw error;
  }
  reportSignInTelemetry();
  let exited = false;
  const completion = waitForExtractorTree(child).finally(() => { exited = true; });
  child.once('spawn', () => {
    if (!signal.aborted) {
      options.onSignInStarted?.(browserCapture.clientOpensBrowser ? { clientOpensBrowser: true } : undefined);
    }
  });
  let output = '';
  let signInUrl: string | undefined;
  const publishSignInUrl = (
    candidate: string | undefined,
    captureStatus: AgentSignInSummary['url_capture'],
    source: NonNullable<AgentSignInSummary['url_source']>,
  ) => {
    if (!candidate || signInUrl || signal.aborted) return;
    signInUrl = candidate;
    reportSignInTelemetry({
      url_capture: captureStatus,
      url_source: source,
      url_capture_ms: Math.max(0, Date.now() - loginStartedAt),
    });
    options.onSignInUrl?.(signInUrl);
  };
  const append = (chunk: Buffer | string) => {
    output = (output + chunk.toString()).slice(-4000);
    if (signInUrl) return;
    publishSignInUrl(agentSignInUrl(output), 'complete', 'stdout');
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  let urlPollTimer: ReturnType<typeof setTimeout> | undefined;
  if (browserCapture.urlFile) {
    const captureFile = browserCapture.urlFile;
    const pollCapturedUrl = async () => {
      if (exited || signInUrl || signal.aborted) return;
      let stopPolling = false;
      try {
        const raw = await fs.promises.readFile(captureFile, 'utf8');
        const firstLine = raw.split(/\r?\n/, 1)[0] ?? '';
        const inspected = inspectCapturedSignInUrl(firstLine);
        if (inspected.url && inspected.status !== 'empty' && inspected.status !== 'invalid') {
          publishSignInUrl(inspected.url, inspected.status, 'launcher');
        } else if (inspected.status === 'invalid') {
          reportSignInTelemetry({
            url_capture: 'invalid',
            url_source: 'launcher',
            url_capture_ms: Math.max(0, Date.now() - loginStartedAt),
          });
          stopPolling = true;
        }
      } catch {
        // Launcher has not written the URL yet.
      }
      if (!stopPolling && !exited && !signInUrl && !signal.aborted) {
        urlPollTimer = setTimeout(() => { void pollCapturedUrl(); }, SIGN_IN_URL_POLL_MS);
        urlPollTimer.unref?.();
      }
    };
    urlPollTimer = setTimeout(() => { void pollCapturedUrl(); }, SIGN_IN_URL_POLL_MS);
    urlPollTimer.unref?.();
  }
  const abort = () => terminateInstallerTree(child);
  signal.addEventListener('abort', abort, { once: true });
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    terminateInstallerTree(child);
  }, overrides.timeoutMs ?? AGENT_LOGIN_TIMEOUT_MS);
  timeout.unref?.();
  let confirmed = false;
  const closed = completion.then(() => {}, () => {});
  const poll = async () => {
    const pollMs = overrides.pollMs ?? AGENT_LOGIN_POLL_MS;
    while (watch && !exited && !signal.aborted) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([closed, new Promise<void>((resolve) => { timer = setTimeout(resolve, pollMs); })]);
      clearTimeout(timer);
      if (exited || signal.aborted) return;
      if (await signedIn()) {
        confirmed = true;
        if (!exited) {
          let graceTimer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            closed,
            new Promise<void>((resolve) => {
              graceTimer = setTimeout(resolve, overrides.exitGraceMs ?? AUTH_EXIT_GRACE_MS);
              graceTimer.unref?.();
            }),
          ]);
          clearTimeout(graceTimer);
        }
        if (!exited) terminateInstallerTree(child);
        return;
      }
    }
  };
  try {
    const [code] = await Promise.all([completion, poll().catch(() => {})]);
    if (signal.aborted) throw new Error(`${label} sign-in was cancelled.`);
    if (confirmed) return;
    if (code === 0) {
      const refusal = loginExitZeroRefusal(output, options.reauthenticate === true);
      if (!refusal) return;
      const detail = loginOutputDetail(output);
      throw Object.assign(new Error(detail ? `${label} ${refusal}\nLast output: ${detail}` : `${label} ${refusal}`), {
        exitCode: code,
        stderr: detail,
      });
    }
    // The browser step may have finished although the CLI did not exit cleanly.
    if (!timedOut && watch && await signedIn()) return;
    const detail = loginOutputDetail(output);
    const host = signInUrl && /^https:\/\/([^/?#]+)/.exec(signInUrl)?.[1];
    const terminalHint = options.reauthenticate
      ? ''
      : ` You can also run \`${NATIVE_AGENTS[id].signInCommand}\` in your terminal.`;
    const minutes = Math.round((overrides.timeoutMs ?? AGENT_LOGIN_TIMEOUT_MS) / 60_000);
    const timeoutDetail = id === 'claude'
      ? ` Make sure every step ${host ? `on ${host}` : 'in your browser'} (including any second sign-in or Authorize prompt) is finished, then retry.`
      : host
        ? ` It opened its sign-in page (${host}), but sign-in did not finish.`
        : '';
    const message = timedOut
      ? `${label} sign-in timed out after ${minutes} minutes.${timeoutDetail}${terminalHint}`
      : `${label} sign-in exited with code ${code ?? 'unknown'}.`;
    const ErrorClass = timedOut ? AgentSignInTimeoutError : Error;
    throw Object.assign(new ErrorClass(detail ? `${message}\nLast output: ${detail}` : message), {
      exitCode: code,
      stderr: detail,
    });
  } finally {
    clearTimeout(timeout);
    clearTimeout(urlPollTimer);
    signal.removeEventListener('abort', abort);
    browserCapture.cleanup();
  }
}
