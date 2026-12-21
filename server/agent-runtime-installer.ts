/**
 * Composition root and public facade for native Agent runtime setup.
 *
 * Responsibilities are separated across three cohesive modules:
 *   - `server/agent-bootstrap-coordinator.ts`: single-flight state machine,
 *     409 conflict rules (explicit check vs passive startup), retry/stop/cancel.
 *   - `server/agent-auth-flow.ts`: CLI authentication status probing and
 *     browser OAuth sign-in polling.
 *   - `server/agent-install-scripts.ts`: official installer scripts, shell
 *     selection, Windows PATH repair, executable verification, and updates.
 */
import { consumeAgentSetupFailure, type NativeAgentId } from './agent-runtime-paths.ts';
import { ensureAgentMcp } from './agent-mcp.ts';
import {
  agentCliEnv,
  agentCliVersion,
  commandDir,
  resolveAgentCli,
  resolveAgentCliWithLoginShell,
} from './agent-cli.ts';
import { agentReleases } from './agent-runtime-releases.ts';
import { NATIVE_AGENT_IDS, NATIVE_AGENTS, nativeAgentCliSpec } from './native-agents.ts';
import {
  AgentBootstrapCoordinator,
  agentSupportsInAppUpdate,
  resolveNativeExecutable,
  type AgentBootstrapStatus,
} from './agent-bootstrap-coordinator.ts';
import {
  agentIsAuthenticated,
  loginToAgent,
} from './agent-auth-flow.ts';
import {
  installNativeRuntime,
  verifyAgentExecutable,
} from './agent-install-scripts.ts';

function agentLabel(id: NativeAgentId): string {
  return NATIVE_AGENTS[id].label;
}

function resolveInstalledExecutable(id: NativeAgentId): string | null {
  return resolveAgentCli(nativeAgentCliSpec(id));
}

export const agentBootstrapCoordinator = new AgentBootstrapCoordinator({
  resolveExecutable: (id, options) => options?.probeLoginShell
    ? resolveAgentCliWithLoginShell(nativeAgentCliSpec(id), undefined, options.signal)
    : resolveInstalledExecutable(id),
  resolveNativeExecutable,
  installRuntime: installNativeRuntime,
  verifyExecutable: (id, executable, signal) =>
    verifyAgentExecutable(executable, agentLabel(id), agentCliEnv({}, [commandDir(executable)]), 20_000, signal),
  onInstalled: async (id, executable) => {
    const version = await agentCliVersion(executable);
    if (version) agentReleases.noteInstalled(id, version);
  },
  isAuthenticated: agentIsAuthenticated,
  login: (id, executable, signal, options) => loginToAgent(id, executable, signal, options),
  configureMcp: (id) => { ensureAgentMcp(id); },
  consumeFailure: consumeAgentSetupFailure,
});

export function agentBootstrapStatus(id: NativeAgentId): AgentBootstrapStatus {
  return agentBootstrapCoordinator.status(id);
}

export function beginAgentBootstrap(id: NativeAgentId): AgentBootstrapStatus {
  return agentBootstrapCoordinator.begin(id);
}

export function loginAgentBootstrap(
  id: NativeAgentId,
  options?: true | { enterprise?: true; resetProvider?: true; browserHandoff?: 'client' },
): AgentBootstrapStatus {
  return agentBootstrapCoordinator.login(id, options);
}

/** Stop waiting on a preparation the reader started, such as a browser
 * sign-in. Authorization already given in the browser is not revoked. */
export function stopAgentBootstrap(id: NativeAgentId, signInAttemptId?: string): Promise<AgentBootstrapStatus> {
  return agentBootstrapCoordinator.stop(id, signInAttemptId);
}

/** Explicit user recovery when the installed runtime is too old for what a
 * chat asked of it: install and select the provider's native copy. */
export function updateAgentBootstrap(id: NativeAgentId): AgentBootstrapStatus {
  if (!agentSupportsInAppUpdate(id)) throw new Error(`Remove the ${agentLabel(id)} executable override before updating its native installation.`);
  return agentBootstrapCoordinator.update(id);
}

/** Explicit user recovery after fixing an installation outside StashBase.
 * Re-run discovery (including the login-shell probe) and MCP preparation for
 * an executable that now exists, but never authorize another download. */
export function recheckAgentBootstrap(id: NativeAgentId): AgentBootstrapStatus {
  return agentBootstrapCoordinator.connectIfInstalled(id, { probeLoginShell: true });
}

/** One asynchronous startup pass includes login-shell discovery. */
export async function connectInstalledAgentMcpOnStartup(): Promise<Array<{ id: NativeAgentId; status: AgentBootstrapStatus; expectedSignOut: boolean }>> {
  return Promise.all(NATIVE_AGENT_IDS.map(async (id) => {
    agentBootstrapCoordinator.connectIfInstalled(id, { probeLoginShell: true, source: 'startup' });
    const status = await agentBootstrapCoordinator.wait(id);
    return { id, status, expectedSignOut: agentBootstrapCoordinator.isExpectedSignOut(id, status) };
  }));
}

export function cancelAgentRuntimeInstalls(): Promise<NativeAgentId[]> {
  return agentBootstrapCoordinator.cancelAll();
}
