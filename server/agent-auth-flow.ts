/**
 * Native CLI authentication probing and browser OAuth sign-in flow.
 *
 * Delegates credential storage entirely to each provider's own CLI; no tokens
 * ever pass through StashBase.
 */
import { spawn } from 'node:child_process';
import type { NativeAgentId } from './agent-runtime-paths.ts';
import { probeAgentCommand } from './agent-probe.ts';
import { agentCliLaunch } from './agent-cli-launch.ts';
import { AgentAuthenticationRequiredError, loginOutputDetail, redactLoginOutput } from './agent-setup-diagnostic.ts';
import { classifyAgentTurnFailure } from './agent-turn-failure.ts';
import { agentCliEnv, commandDir } from './agent-cli.ts';
import { NATIVE_AGENTS } from './native-agents.ts';
import { antigravityIsAuthenticated, loginToAntigravity } from './antigravity-setup.ts';
import { terminateExtractorTree as terminateInstallerTree, waitForExtractorTree } from './extractor-process.ts';
import type { AgentLoginOptions } from './agent-bootstrap-coordinator.ts';

const AGENT_LOGIN_TIMEOUT_MS = 10 * 60_000;
const AGENT_LOGIN_POLL_MS = 3_000;
/** Keep large JSON auth status payloads intact instead of truncating opening braces. */
const AUTH_PROBE_MAX_OUTPUT_CHARS = 64 * 1024;
/** Brief graceful exit window once status confirms sign-in so the CLI can flush
 * credentials and finish its browser response before forced termination. */
const AUTH_EXIT_GRACE_MS = 1_500;

const ANSI_ESCAPE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const CODEX_SIGNED_OUT = /\b(?:not (?:logged|signed) in|not authenticated|unauthenticated)\b/i;
const CODEX_SIGNED_IN_LINE = /^\s*(?:[✓✔•*>-]\s*)?(?:(?:logged|signed) in|authenticated)(?:\b|$)/im;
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
  const authCheckText = signedOut
    ? normalized.replace(/\b(?:not (?:logged|signed) in|not authenticated|unauthenticated)\b/gi, '')
    : normalized;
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
 * page could never finish. */
export function agentSignInUrl(output: string): string | undefined {
  for (const [page] of output.matchAll(/https:\/\/[^\s"'<>]+(?=[\s"'<>])/g)) {
    if (redirectsToThisMachine(page)) return page;
  }
  return undefined;
}

function redirectsToThisMachine(page: string): boolean {
  try {
    const redirect = new URL(page).searchParams.get('redirect_uri');
    if (redirect === null) return true;
    const { hostname, protocol } = new URL(redirect);
    return protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
  } catch {
    return false;
  }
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
  const child = spawn(launch.command, launch.args, {
    env: agentCliEnv({}, [commandDir(executable)]),
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
  });
  let exited = false;
  const completion = waitForExtractorTree(child).finally(() => { exited = true; });
  child.once('spawn', () => { if (!signal.aborted) options.onSignInStarted?.(); });
  let output = '';
  let signInUrl: string | undefined;
  const append = (chunk: Buffer | string) => {
    output = (output + chunk.toString()).slice(-4000);
    if (signInUrl) return;
    signInUrl = agentSignInUrl(output);
    if (signInUrl) options.onSignInUrl?.(signInUrl);
  };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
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
    const opened = host ? ` It printed its sign-in page (${host}), but sign-in did not finish.` : '';
    const message = timedOut
      ? `${label} sign-in timed out after ${Math.round((overrides.timeoutMs ?? AGENT_LOGIN_TIMEOUT_MS) / 60_000)} minutes.${opened}`
      : `${label} sign-in exited with code ${code ?? 'unknown'}.`;
    throw Object.assign(new Error(detail ? `${message}\nLast output: ${detail}` : message), {
      exitCode: code,
      stderr: detail,
    });
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
  }
}
