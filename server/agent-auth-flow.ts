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
import { AgentAuthenticationRequiredError, loginOutputDetail } from './agent-setup-diagnostic.ts';
import { classifyAgentTurnFailure } from './agent-turn-failure.ts';
import { agentCliEnv, commandDir } from './agent-cli.ts';
import { NATIVE_AGENTS } from './native-agents.ts';
import { antigravityIsAuthenticated, loginToAntigravity } from './antigravity-setup.ts';
import { terminateExtractorTree as terminateInstallerTree, waitForExtractorTree } from './extractor-process.ts';
import type { AgentLoginOptions } from './agent-bootstrap-coordinator.ts';

const AGENT_LOGIN_TIMEOUT_MS = 10 * 60_000;
const AGENT_LOGIN_POLL_MS = 3_000;

function agentLabel(id: NativeAgentId): string {
  return NATIVE_AGENTS[id].label;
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
  });
  const output = `${result.stdout}\n${result.stderr}`.replace(/\s+/g, ' ').trim();
  if (result.status === 0) return true;
  const signedOutMarker = id === 'claude' ? /"loggedIn"\s*:\s*false/g : /not logged in/gi;
  const signedOut = result.status === 1 && signedOutMarker.test(output);
  const termination = result.status !== null
    ? `exit ${result.status}`
    : result.signal
      ? `signal ${result.signal}`
      : 'exit unknown';
  const detail = `using ${executable} (${termination}${output ? `: ${output.slice(-800)}` : ''}).`;
  // Read only completed probe output, never a launch/timeout error or the
  // executable path. The ordinary signed-out marker is not a refusal, but
  // cannot hide an explicit rejected credential elsewhere in the output.
  if (classifyAgentTurnFailure(signedOut ? output.replace(signedOutMarker, '') : output) === 'auth-expired') {
    throw new AgentAuthenticationRequiredError(`${agentLabel(id)} sign-in was rejected. Sign in again.\nStatus ${detail}`);
  }
  if (signedOut) return false;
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
        terminateInstallerTree(child);
        return;
      }
    }
  };
  try {
    const [code] = await Promise.all([completion, poll().catch(() => {})]);
    if (signal.aborted) throw new Error(`${label} sign-in was cancelled.`);
    if (confirmed || code === 0) return;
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
